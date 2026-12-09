use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV6};
#[cfg(unix)]
use std::os::unix::io::{AsRawFd, RawFd};
use std::sync::Arc;
use std::time::{Duration, Instant};

use rand::Rng;
use socket2::{Domain, Protocol, SockAddr, Socket, Type};
use tokio::net::UdpSocket;
use tokio::sync::mpsc;
use tracing::{debug, info, warn};

use crate::tun_device::TunTransport;
use tunnel::{IpPool, TunnelResult, WgConfig, WgTunnel};

#[cfg(not(unix))]
type RawFd = i32;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/// Default WireGuard listen port.
const DEFAULT_PORT: u16 = 51820;

/// Buffer size for packet read/write operations (bytes).
const BUF_SIZE: usize = 2048;

/// Server IP inside the VPN subnet (10.13.37.1).
const SERVER_IP: Ipv4Addr = Ipv4Addr::new(10, 13, 37, 1);

/// VPN subnet in CIDR notation.
const SUBNET: &str = "10.13.37.0/24";

/// Default MTU advertised to clients.
const MTU: u16 = 1420;

/// Timer tick interval for WireGuard keepalives / handshake retries.
const TIMER_TICK: Duration = Duration::from_millis(250);
const DIRECT_PROBE_INTERVAL: Duration = Duration::from_secs(1);
const DIRECT_PROBE_WINDOW: Duration = Duration::from_secs(30);
/// Reuse the same WireGuard Handshake Initiation packet within WireGuard's
/// 5-second REKEY_TIMEOUT so 1s NAT-punch retries never overwrite the pending
/// ephemeral key / sender_index while a response is in flight.
const HANDSHAKE_REGEN_INTERVAL: Duration = Duration::from_secs(5);
/// Maximum number of predicted symmetric-NAT ports probed per 1s tick.
const SYMMETRIC_PROBE_BATCH_SIZE: usize = 8;
/// Consider an established direct handshake live for this window when a
/// signaling refresh arrives so we do not overwrite a roamed peer.addr.
const LIVE_HANDSHAKE_PROTECT_SECS: u64 = 180;
const NETCHECK_RETRY: Duration = Duration::from_secs(2);
const NETCHECK_MAX_ATTEMPTS: u8 = 3;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/// Information returned to a client after a successful peer addition.
pub struct VpnAssignment {
    pub client_ip: String,
    pub server_ip: String,
    pub subnet: String,
    pub dns: Vec<String>,
    pub mtu: u16,
}

/// Public UDP mapping learned from a Wormhole `netcheck_response`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NetcheckObservation {
    pub addr: String,
    pub port: u16,
    pub alt_addr: Option<String>,
    pub alt_port: Option<u16>,
    pub nat_mapping_behavior: Option<String>,
    pub port_delta: Option<i32>,
}

struct InFlightNetcheck {
    nonce: String,
    dest: SocketAddr,
    alt_nonce: Option<String>,
    alt_dest: Option<SocketAddr>,
    primary_result: Option<(String, u16)>,
    alt_result: Option<(String, u16)>,
    attempts: u8,
    next_retry_at: Instant,
}

/// A single connected WireGuard peer.
pub struct WgPeer {
    pub tunnel: WgTunnel,
    pub public_key: String,
    pub addr: SocketAddr,
    pub candidate_endpoints: Vec<SocketAddr>,
    pub symmetric_probe_endpoints: Vec<SocketAddr>,
    pub symmetric_probe_cursor: usize,
    pub device_key: Option<String>,
    pub client_ip: Ipv4Addr,
    pub direct_probe_until: Option<Instant>,
    pub next_direct_probe_at: Instant,
    pub cached_probe_initiation: Option<(Vec<u8>, Instant)>,
}

/// WireGuard server that manages peers, the UDP transport, and TUN I/O.
///
/// This struct is self-contained and does **not** reference `AppState` directly.
/// The daemon wires it into the broader application by calling [`WgServer::new`]
/// and [`WgServer::run`] from an appropriate task.
pub struct WgServer {
    private_key: String,
    /// Primary peer storage, keyed by WireGuard public key.
    peers: HashMap<String, WgPeer>,
    /// Reverse lookup: socket address → public key (for UDP dispatch).
    addr_to_pubkey: HashMap<SocketAddr, String>,
    ip_pool: IpPool,
    udp: Arc<UdpSocket>,
    is_dual_stack_v6: bool,
    tun_fd: RawFd,
    tun_transport: TunTransport,
    server_ip: Ipv4Addr,
    in_flight_netcheck: Option<InFlightNetcheck>,
    last_netcheck_mapping: Option<(String, u16, Option<String>)>,
    netcheck_observer: Option<mpsc::UnboundedSender<NetcheckObservation>>,
}

/// Normalize IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`) back to IPv4.
pub fn normalize_socket_addr(addr: SocketAddr) -> SocketAddr {
    match addr {
        SocketAddr::V6(v6) => match v6.ip().to_ipv4_mapped() {
            Some(v4) => SocketAddr::new(IpAddr::V4(v4), v6.port()),
            None => SocketAddr::V6(v6),
        },
        SocketAddr::V4(v4) => SocketAddr::V4(v4),
    }
}

/// Generate a bounded set of predicted external UDP ports around a symmetric NAT
/// observation so Horizon can open its own Cone NAT firewall toward the peer's
/// newly allocated port.
pub fn expand_symmetric_nat_endpoints(base: SocketAddr, port_delta: Option<i32>) -> Vec<SocketAddr> {
    let base_port = i32::from(base.port());
    if base_port <= 0 {
        return Vec::new();
    }
    let ip = normalize_socket_addr(base).ip();
    let mut ports = Vec::new();
    let mut push_port = |candidate: i32| {
        if !(1024..=65535).contains(&candidate) || candidate == base_port {
            return;
        }
        let port = candidate as u16;
        if !ports.contains(&port) {
            ports.push(port);
        }
    };

    if let Some(delta) = port_delta.filter(|d| *d != 0 && d.abs() <= 256) {
        for step in 1..=12 {
            push_port(base_port + step * delta);
        }
    }
    for offset in 1..=12 {
        push_port(base_port + offset);
    }
    for offset in 1..=4 {
        push_port(base_port - offset);
    }

    ports
        .into_iter()
        .take(24)
        .map(|port| SocketAddr::new(ip, port))
        .collect()
}

enum InboundPacket {
    KnownPeer {
        public_key: String,
        result: TunnelResult,
    },
    Unknown,
}

impl Drop for WgServer {
    fn drop(&mut self) {
        #[cfg(unix)]
        if self.tun_fd >= 0 {
            unsafe {
                libc::close(self.tun_fd);
            }
            self.tun_fd = -1;
        }
    }
}

// ---------------------------------------------------------------------------
// Async TUN helpers (unix only)
// ---------------------------------------------------------------------------

/// Wrapper around a raw TUN file descriptor that implements async read/write
/// via `tokio::io::unix::AsyncFd`.
#[cfg(unix)]
struct AsyncTun {
    inner: tokio::io::unix::AsyncFd<TunRawFd>,
    transport: TunTransport,
}

/// Newtype so we can implement `AsRawFd` without orphan-rule issues.
#[cfg(unix)]
struct TunRawFd(RawFd);

#[cfg(unix)]
impl std::os::unix::io::AsRawFd for TunRawFd {
    fn as_raw_fd(&self) -> RawFd {
        self.0
    }
}

#[cfg(unix)]
impl AsyncTun {
    fn new(fd: RawFd, transport: TunTransport) -> Result<Self, String> {
        let async_fd = tokio::io::unix::AsyncFd::new(TunRawFd(fd))
            .map_err(|e| format!("failed to register TUN fd with tokio: {e}"))?;
        Ok(Self {
            inner: async_fd,
            transport,
        })
    }

    /// Read a packet from the TUN device into `buf`.
    /// Returns the number of IP packet bytes read, or an error.
    ///
    /// On macOS, utun prepends a 4-byte protocol header (AF_INET / AF_INET6).
    /// We strip this header so the caller receives a raw IP packet.
    async fn read(&self, buf: &mut [u8]) -> Result<usize, String> {
        loop {
            let mut guard = self
                .inner
                .readable()
                .await
                .map_err(|e| format!("tun readable wait: {e}"))?;

            match guard.try_io(|inner| {
                let n = unsafe {
                    libc::read(
                        inner.as_raw_fd(),
                        buf.as_mut_ptr() as *mut libc::c_void,
                        buf.len(),
                    )
                };
                if n < 0 {
                    Err(std::io::Error::last_os_error())
                } else {
                    Ok(n as usize)
                }
            }) {
                Ok(result) => {
                    let n = result.map_err(|e| format!("tun read: {e}"))?;
                    #[cfg(target_os = "macos")]
                    if self.transport == TunTransport::NativeTun {
                        // Strip the 4-byte AF header that macOS utun prepends.
                        if n <= 4 {
                            return Ok(0);
                        }
                        buf.copy_within(4..n, 0);
                        return Ok(n - 4);
                    }
                    return Ok(n);
                }
                Err(_would_block) => continue,
            }
        }
    }

    /// Write a packet to the TUN device from `buf`.
    /// Returns the number of bytes written, or an error.
    ///
    /// On macOS, utun expects a 4-byte AF header before the IP packet.
    /// We prepend AF_INET (2) or AF_INET6 (30) based on the IP version.
    async fn write(&self, buf: &[u8]) -> Result<usize, String> {
        if buf.is_empty() {
            return Ok(0);
        }

        #[cfg(target_os = "macos")]
        let prefixed_write_buf = if self.transport == TunTransport::NativeTun {
            // Determine AF from IP version nibble
            let af: u32 = if (buf[0] >> 4) == 6 {
                libc::AF_INET6 as u32
            } else {
                libc::AF_INET as u32
            };
            let mut prefixed = Vec::with_capacity(4 + buf.len());
            prefixed.extend_from_slice(&af.to_be_bytes());
            prefixed.extend_from_slice(buf);
            Some(prefixed)
        } else {
            None
        };

        loop {
            let mut guard = self
                .inner
                .writable()
                .await
                .map_err(|e| format!("tun writable wait: {e}"))?;

            #[cfg(target_os = "macos")]
            let data = prefixed_write_buf.as_deref().unwrap_or(buf);
            #[cfg(not(target_os = "macos"))]
            let data = buf;

            match guard.try_io(|inner| {
                let n = unsafe {
                    libc::write(
                        inner.as_raw_fd(),
                        data.as_ptr() as *const libc::c_void,
                        data.len(),
                    )
                };
                if n < 0 {
                    Err(std::io::Error::last_os_error())
                } else {
                    Ok(n as usize)
                }
            }) {
                Ok(result) => return result.map_err(|e| format!("tun write: {e}")),
                Err(_would_block) => continue,
            }
        }
    }
}

// ---------------------------------------------------------------------------
// WgServer implementation
// ---------------------------------------------------------------------------

impl WgServer {
    fn is_direct_probe_window_active(peer: &WgPeer, now: Instant) -> bool {
        peer.direct_probe_until
            .is_some_and(|deadline| now <= deadline)
    }

    fn preferred_endpoint(
        endpoint: Option<SocketAddr>,
        candidate_endpoints: &[SocketAddr],
    ) -> Option<SocketAddr> {
        endpoint.or_else(|| candidate_endpoints.first().copied())
    }

    fn remove_peer_internal(&mut self, peer_public_key: &str, release_ip: bool) {
        if let Some(peer) = self.peers.remove(peer_public_key) {
            self.addr_to_pubkey.remove(&peer.addr);
            if release_ip {
                if let Some(dk) = &peer.device_key {
                    self.ip_pool.release(dk);
                } else {
                    self.ip_pool.release(peer_public_key);
                }
            }
            info!(
                peer_public_key = peer_public_key,
                client_ip = %peer.client_ip,
                release_ip = release_ip,
                "removed WireGuard peer"
            );
        }
    }

    /// Create a new WireGuard server.
    ///
    /// * `private_key` - Base64-encoded X25519 private key for this server.
    /// * `listen_port` - UDP port to listen on. Pass `0` to use [`DEFAULT_PORT`].
    /// * `tun_fd`      - Raw file descriptor of an already-opened TUN device or helper-backed packet socket.
    pub async fn new(
        private_key: String,
        listen_port: u16,
        tun_fd: RawFd,
        tun_transport: TunTransport,
    ) -> Result<Self, String> {
        let port = if listen_port == 0 {
            DEFAULT_PORT
        } else {
            listen_port
        };

        let (udp, is_dual_stack_v6) = bind_wg_udp_socket(port)
            .map_err(|e| format!("failed to bind UDP socket on port {port}: {e}"))?;

        info!(
            port = port,
            dual_stack_v6 = is_dual_stack_v6,
            "WireGuard server listening on UDP"
        );

        Ok(Self {
            private_key,
            peers: HashMap::new(),
            addr_to_pubkey: HashMap::new(),
            ip_pool: IpPool::new(),
            udp: Arc::new(udp),
            is_dual_stack_v6,
            tun_fd,
            tun_transport,
            server_ip: SERVER_IP,
            in_flight_netcheck: None,
            last_netcheck_mapping: None,
            netcheck_observer: None,
        })
    }

    pub fn set_netcheck_observer(&mut self, tx: mpsc::UnboundedSender<NetcheckObservation>) {
        self.netcheck_observer = Some(tx);
    }

    fn to_wire_dest(&self, dest: SocketAddr) -> Option<SocketAddr> {
        let normalized = normalize_socket_addr(dest);
        match (self.is_dual_stack_v6, normalized) {
            (true, SocketAddr::V4(v4)) => Some(SocketAddr::V6(SocketAddrV6::new(
                v4.ip().to_ipv6_mapped(),
                v4.port(),
                0,
                0,
            ))),
            (true, SocketAddr::V6(v6)) => Some(SocketAddr::V6(v6)),
            (false, SocketAddr::V4(v4)) => Some(SocketAddr::V4(v4)),
            (false, SocketAddr::V6(_)) => None,
        }
    }

    pub async fn send_raw(&self, buf: &[u8], dest: SocketAddr) -> std::io::Result<usize> {
        let Some(wire_dest) = self.to_wire_dest(dest) else {
            return Ok(0);
        };
        self.udp.send_to(buf, wire_dest).await
    }

    pub async fn begin_netcheck(&mut self, dest: SocketAddr) -> std::io::Result<()> {
        self.begin_netcheck_with_alt(dest, None).await
    }

    pub async fn begin_netcheck_with_alt(
        &mut self,
        dest: SocketAddr,
        alt_dest: Option<SocketAddr>,
    ) -> std::io::Result<()> {
        if dest.port() == 0 || dest.port() == 443 {
            return Ok(());
        }
        let alt_dest = alt_dest
            .filter(|alt| alt.port() != 0 && alt.port() != 443 && *alt != dest);
        let nonce = random_netcheck_nonce();
        let alt_nonce = alt_dest.map(|_| random_netcheck_nonce());
        let payload = serde_json::json!({
            "v": 1,
            "type": "netcheck",
            "nonce": nonce,
        })
        .to_string();
        let alt_payload = alt_nonce.as_ref().map(|an| {
            serde_json::json!({
                "v": 1,
                "type": "netcheck",
                "nonce": an,
            })
            .to_string()
        });
        self.in_flight_netcheck = Some(InFlightNetcheck {
            nonce,
            dest,
            alt_nonce,
            alt_dest,
            primary_result: None,
            alt_result: None,
            attempts: 1,
            next_retry_at: Instant::now() + NETCHECK_RETRY,
        });
        self.send_raw(payload.as_bytes(), dest).await?;
        if let (Some(ad), Some(ap)) = (alt_dest, alt_payload) {
            let _ = self.send_raw(ap.as_bytes(), ad).await;
        }
        Ok(())
    }

    /// Return the actual local UDP address the server is bound to.
    pub fn local_addr(&self) -> Result<SocketAddr, String> {
        self.udp
            .local_addr()
            .map_err(|e| format!("failed to get local addr: {e}"))
    }

    /// Return the server's IP inside the VPN subnet.
    pub fn server_ip(&self) -> Ipv4Addr {
        self.server_ip
    }

    /// Add a peer by WireGuard public key, allocate a VPN IP, and return the
    /// assignment details the client needs to configure its interface.
    ///
    /// * `peer_public_key` - Base64-encoded X25519 public key of the peer.
    /// * `device_key`      - Optional opaque identifier used for IP-pool persistence.
    /// * `endpoint`        - Optional known UDP endpoint of the peer (if behind NAT,
    ///                       this may be updated when the first packet arrives).
    pub fn add_peer(
        &mut self,
        peer_public_key: &str,
        device_key: Option<&str>,
        endpoint: Option<SocketAddr>,
        candidate_endpoints: &[SocketAddr],
    ) -> Result<VpnAssignment, String> {
        self.add_peer_with_symmetric_probes(
            peer_public_key,
            device_key,
            endpoint,
            candidate_endpoints,
            &[],
        )
    }

    pub fn add_peer_with_symmetric_probes(
        &mut self,
        peer_public_key: &str,
        device_key: Option<&str>,
        endpoint: Option<SocketAddr>,
        candidate_endpoints: &[SocketAddr],
        symmetric_probe_endpoints: &[SocketAddr],
    ) -> Result<VpnAssignment, String> {
        let endpoint = endpoint.map(normalize_socket_addr);
        let normalized_candidates: Vec<SocketAddr> = candidate_endpoints
            .iter()
            .copied()
            .map(normalize_socket_addr)
            .collect();
        let normalized_symmetric: Vec<SocketAddr> = symmetric_probe_endpoints
            .iter()
            .copied()
            .map(normalize_socket_addr)
            .collect();

        // If this public key is already registered, merge candidates and protect
        // an already-established roamed endpoint from being overwritten by a
        // signaling refresh.
        if let Some(peer) = self.peers.get_mut(peer_public_key) {
            let mut merged_candidates = peer.candidate_endpoints.clone();
            for candidate in &normalized_candidates {
                if !merged_candidates.contains(candidate) {
                    merged_candidates.push(*candidate);
                }
            }
            peer.candidate_endpoints = merged_candidates;
            for predicted in &normalized_symmetric {
                if !peer.candidate_endpoints.contains(predicted)
                    && !peer.symmetric_probe_endpoints.contains(predicted)
                {
                    peer.symmetric_probe_endpoints.push(*predicted);
                }
            }

            let is_live = peer.direct_probe_until.is_none()
                && peer
                    .tunnel
                    .stats()
                    .time_since_last_handshake_secs
                    .is_some_and(|secs| secs < LIVE_HANDSHAKE_PROTECT_SECS);
            if !is_live {
                if let Some(preferred) = endpoint.or_else(|| peer.candidate_endpoints.first().copied())
                {
                    self.addr_to_pubkey.remove(&peer.addr);
                    peer.addr = preferred;
                    self.addr_to_pubkey
                        .insert(preferred, peer.public_key.clone());
                }
                peer.direct_probe_until = Some(Instant::now() + DIRECT_PROBE_WINDOW);
                peer.next_direct_probe_at = Instant::now();
            } else {
                debug!(
                    peer_public_key = peer_public_key,
                    live_addr = %peer.addr,
                    "preserving live roamed WireGuard peer endpoint across signaling refresh"
                );
            }
            return Ok(VpnAssignment {
                client_ip: peer.client_ip.to_string(),
                server_ip: self.server_ip.to_string(),
                subnet: SUBNET.to_string(),
                dns: vec![self.server_ip.to_string()],
                mtu: MTU,
            });
        }

        // Allocate an IP from the pool.
        let pool_key = device_key.unwrap_or(peer_public_key);
        let client_ip = self
            .ip_pool
            .allocate(pool_key)
            .ok_or_else(|| "IP pool exhausted".to_string())?;

        // Replacing the WireGuard key for the same device should not leave stale
        // peers around with the same VPN IP. Those stale peers make relay/direct
        // routing ambiguous because TUN egress only keys on client_ip.
        if let Some(device_key) = device_key {
            let stale_keys: Vec<String> = self
                .peers
                .iter()
                .filter(|(pk, peer)| {
                    pk.as_str() != peer_public_key && peer.device_key.as_deref() == Some(device_key)
                })
                .map(|(pk, _)| pk.clone())
                .collect();
            if !stale_keys.is_empty() {
                info!(
                    device_key = device_key,
                    replacement_peer_public_key = peer_public_key,
                    stale_peer_count = stale_keys.len(),
                    "removing stale WireGuard peers for device before adding replacement key"
                );
            }
            for stale_key in stale_keys {
                self.remove_peer_internal(&stale_key, false);
            }
        }

        // Create the WireGuard tunnel for this peer.
        let preferred_endpoint = Self::preferred_endpoint(endpoint, &normalized_candidates);
        let config = WgConfig {
            private_key: self.private_key.clone(),
            peer_public_key: peer_public_key.to_string(),
            preshared_key: None,
            keepalive_secs: Some(25),
            endpoint: preferred_endpoint.map(|ep| ep.to_string()),
        };
        let tunnel = WgTunnel::new(&config)?;

        // Use the provided endpoint or a placeholder (updated on first packet).
        let addr = preferred_endpoint
            .unwrap_or_else(|| SocketAddr::new(std::net::IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0));

        let pk = peer_public_key.to_string();
        let peer = WgPeer {
            tunnel,
            public_key: pk.clone(),
            addr,
            candidate_endpoints: normalized_candidates,
            symmetric_probe_endpoints: normalized_symmetric,
            symmetric_probe_cursor: 0,
            device_key: device_key.map(|s| s.to_string()),
            client_ip,
            direct_probe_until: Some(Instant::now() + DIRECT_PROBE_WINDOW),
            next_direct_probe_at: Instant::now(),
            cached_probe_initiation: None,
        };

        // Update reverse lookup if endpoint is known
        if addr.port() != 0 {
            self.addr_to_pubkey.insert(addr, pk.clone());
        }
        self.peers.insert(pk, peer);

        info!(
            peer_public_key = peer_public_key,
            client_ip = %client_ip,
            "added WireGuard peer"
        );

        Ok(VpnAssignment {
            client_ip: client_ip.to_string(),
            server_ip: self.server_ip.to_string(),
            subnet: SUBNET.to_string(),
            dns: vec![self.server_ip.to_string()],
            mtu: MTU,
        })
    }

    /// Remove a peer by its WireGuard public key.
    ///
    /// Releases the allocated VPN IP back to the pool.
    pub fn remove_peer(&mut self, peer_public_key: &str) {
        self.remove_peer_internal(peer_public_key, true);
    }

    /// Main event loop. Runs until the provided `CancellationToken`-style
    /// signal or an unrecoverable error. In practice the caller cancels via
    /// `tokio::select!` or dropping the task.
    ///
    /// The loop performs three interleaved operations:
    /// 1. **UDP recv** -- decapsulate incoming WireGuard packets and write
    ///    plaintext IP packets to the TUN device.
    /// 2. **TUN read** -- read plaintext packets from the TUN, route them to
    ///    the correct peer, encapsulate, and send over UDP.
    /// 3. **Timer tick** -- call `update_timers` on every tunnel so keepalives
    ///    and handshake retries are sent on schedule.
    #[cfg(unix)]
    pub async fn run(&mut self) -> Result<(), String> {
        let tun = AsyncTun::new(self.tun_fd, self.tun_transport)?;
        let mut timer = tokio::time::interval(TIMER_TICK);
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        let mut udp_buf = [0u8; BUF_SIZE];
        let mut tun_buf = [0u8; BUF_SIZE];
        let mut dst_buf = [0u8; BUF_SIZE];

        info!("WireGuard event loop started");

        loop {
            tokio::select! {
                // ---------------------------------------------------------
                // UDP recv -> decapsulate -> write TUN
                // ---------------------------------------------------------
                result = self.udp.recv_from(&mut udp_buf) => {
                    match result {
                        Ok((n, src_addr)) => {
                            self.handle_udp_packet(&udp_buf[..n], src_addr, &mut dst_buf, &tun).await;
                        }
                        Err(e) => {
                            warn!(error = %e, "UDP recv error");
                        }
                    }
                }

                // ---------------------------------------------------------
                // TUN read -> encapsulate -> send UDP
                // ---------------------------------------------------------
                result = tun.read(&mut tun_buf) => {
                    match result {
                        Ok(n) if n > 0 => {
                            self.handle_tun_packet(&tun_buf[..n], &mut dst_buf).await;
                        }
                        Ok(_) => {
                            // Zero-length read; ignore.
                        }
                        Err(e) => {
                            warn!(error = %e, "TUN read error");
                        }
                    }
                }

                // ---------------------------------------------------------
                // Timer tick -> update timers for each peer
                // ---------------------------------------------------------
                _ = timer.tick() => {
                    self.handle_timer_tick(&mut dst_buf).await;
                }
            }
        }
    }

    /// Same as [`run`] but also listens for peer add/remove commands from
    /// an `mpsc` channel. This allows the HTTP/wormhole layer to dynamically
    /// register peers while the event loop is running.
    #[cfg(unix)]
    pub async fn run_with_peer_commands(
        &mut self,
        mut peer_rx: mpsc::UnboundedReceiver<super::WgPeerCommand>,
    ) -> Result<(), String> {
        let tun = AsyncTun::new(self.tun_fd, self.tun_transport)?;
        let mut timer = tokio::time::interval(TIMER_TICK);
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        let mut udp_buf = [0u8; BUF_SIZE];
        let mut tun_buf = [0u8; BUF_SIZE];
        let mut dst_buf = [0u8; BUF_SIZE];

        info!("WireGuard event loop started (with peer commands)");

        loop {
            tokio::select! {
                result = self.udp.recv_from(&mut udp_buf) => {
                    match result {
                        Ok((n, src_addr)) => {
                            self.handle_udp_packet(&udp_buf[..n], src_addr, &mut dst_buf, &tun).await;
                        }
                        Err(e) => {
                            warn!(error = %e, "UDP recv error");
                        }
                    }
                }

                result = tun.read(&mut tun_buf) => {
                    match result {
                        Ok(n) if n > 0 => {
                            self.handle_tun_packet(&tun_buf[..n], &mut dst_buf).await;
                        }
                        Ok(_) => {}
                        Err(e) => {
                            warn!(error = %e, "TUN read error");
                        }
                    }
                }

                _ = timer.tick() => {
                    self.handle_timer_tick(&mut dst_buf).await;
                }

                cmd = peer_rx.recv() => {
                    match cmd {
                        Some(super::WgPeerCommand::AddPeer {
                            public_key,
                            device_key,
                            endpoint,
                            candidate_endpoints,
                            symmetric_probe_endpoints,
                            reply_tx,
                        }) => {
                            let result = self.add_peer_with_symmetric_probes(
                                &public_key,
                                device_key.as_deref(),
                                endpoint,
                                &candidate_endpoints,
                                &symmetric_probe_endpoints,
                            );
                            if result.is_ok()
                                && self
                                    .peers
                                    .get(&public_key)
                                    .is_some_and(|peer| peer.direct_probe_until.is_some())
                            {
                                self.kick_peer_handshake(&public_key, &mut dst_buf).await;
                            }
                            let _ = reply_tx.send(result);
                        }
                        Some(super::WgPeerCommand::BeginNetcheck { dest, alt_dest }) => {
                            if let Err(error) = self.begin_netcheck_with_alt(dest, alt_dest).await {
                                warn!(error = %error, dest = %dest, "failed to send WG netcheck");
                            }
                        }
                        None => {
                            // Channel closed — keep running (VPN stays up).
                            info!("peer command channel closed, continuing event loop");
                        }
                    }
                }
            }
        }
    }

    #[cfg(not(unix))]
    pub async fn run_with_peer_commands(
        &mut self,
        _peer_rx: mpsc::UnboundedReceiver<super::WgPeerCommand>,
    ) -> Result<(), String> {
        Err("WireGuard server is not supported on this platform".to_string())
    }

    // -----------------------------------------------------------------------
    // Internal helpers
    // -----------------------------------------------------------------------

    /// Process a WireGuard packet received from UDP.
    #[cfg(unix)]
    async fn handle_udp_packet(
        &mut self,
        packet: &[u8],
        src_addr: SocketAddr,
        dst: &mut [u8],
        tun: &AsyncTun,
    ) {
        // Netcheck replies share this socket; they are not WG packets and the responder is not a peer.
        if self.consume_netcheck_response(packet) {
            return;
        }
        let src_addr = normalize_socket_addr(src_addr);
        let inbound = if let Some(pk) = self.addr_to_pubkey.get(&src_addr).cloned() {
            let Some(peer) = self.peers.get_mut(&pk) else {
                return;
            };
            match peer.tunnel.decapsulate(packet, dst) {
                Ok(result) => InboundPacket::KnownPeer {
                    public_key: pk,
                    result,
                },
                Err(error) => {
                    warn!(error = %error, "tunnel decapsulate failed");
                    InboundPacket::Unknown
                }
            }
        } else {
            self.find_peer_for_packet(packet, src_addr, dst)
        };

        let InboundPacket::KnownPeer {
            public_key: pk,
            result,
        } = inbound
        else {
            debug!(src = %src_addr, "dropping UDP packet from unknown peer");
            return;
        };

        let Some(peer) = self.peers.get_mut(&pk) else {
            return;
        };
        let peer_addr = peer.addr;
        peer.cached_probe_initiation = None;
        if peer.direct_probe_until.take().is_some() {
            info!(
                peer_public_key = %pk,
                peer = %src_addr,
                "accepted direct WireGuard traffic; ending direct probe window"
            );
        }

        match result {
            TunnelResult::WriteToTun(n) => {
                if let Err(e) = tun.write(&dst[..n]).await {
                    warn!(error = %e, "failed to write decapsulated packet to TUN");
                }
            }
            TunnelResult::WriteToNetwork(n) => {
                let _ = peer;
                // Response packet (e.g., handshake response) — send back.
                self.send_network_packet(&dst[..n], Some(peer_addr)).await;
                // The tunnel may have more data queued (e.g., after handshake
                // completion it may immediately produce decrypted buffered data).
                self.drain_tunnel(&pk.clone(), dst, tun).await;
            }
            TunnelResult::Done => {}
            TunnelResult::Err(msg) => {
                debug!(error = %msg, src = %src_addr, "decapsulate error");
            }
        }
    }

    /// Process a WireGuard packet received from the Wormhole relay.
    /// Try every registered peer to find one that can decrypt the packet.
    /// If found, update the peer's endpoint to the new source address and
    /// return the peer's public key.
    fn find_peer_for_packet(
        &mut self,
        packet: &[u8],
        new_addr: SocketAddr,
        dst: &mut [u8],
    ) -> InboundPacket {
        // Collect keys to avoid borrow issues.
        let keys: Vec<String> = self.peers.keys().cloned().collect();

        for pk in keys {
            let Some(peer) = self.peers.get_mut(&pk) else {
                continue;
            };
            match peer.tunnel.decapsulate(packet, dst) {
                Ok(TunnelResult::Done) | Ok(TunnelResult::Err(_)) => continue,
                Ok(result) => {
                    // This peer accepted the packet. Update its endpoint.
                    let old_addr = peer.addr;
                    debug!(
                        old_addr = %old_addr,
                        new_addr = %new_addr,
                        "peer endpoint roamed"
                    );
                    // Remove old reverse mapping and insert new one.
                    self.addr_to_pubkey.remove(&old_addr);
                    peer.addr = new_addr;
                    self.addr_to_pubkey.insert(new_addr, pk.clone());
                    return InboundPacket::KnownPeer {
                        public_key: pk,
                        result,
                    };
                }
                Err(_) => continue,
            }
        }
        InboundPacket::Unknown
    }

    /// After a handshake completes the tunnel may have buffered decrypted
    /// packets. Drain them to the TUN device.
    #[cfg(unix)]
    async fn drain_tunnel(&mut self, peer_pk: &str, dst: &mut [u8], tun: &AsyncTun) {
        // Feed an empty slice to get any queued data.
        let empty: &[u8] = &[];
        loop {
            let Some(peer) = self.peers.get_mut(peer_pk) else {
                return;
            };
            let peer_addr = peer.addr;
            let result = peer.tunnel.decapsulate(empty, dst);
            let _ = peer;
            match result {
                Ok(TunnelResult::WriteToTun(n)) => {
                    if let Err(e) = tun.write(&dst[..n]).await {
                        warn!(error = %e, "drain: failed to write to TUN");
                    }
                }
                Ok(TunnelResult::WriteToNetwork(n)) => {
                    self.send_network_packet(&dst[..n], Some(peer_addr)).await;
                }
                _ => break,
            }
        }
    }

    /// Process a plaintext IP packet read from the TUN device.
    ///
    /// Inspects the destination IPv4 address to find the matching peer,
    /// encapsulates, and sends the encrypted packet over UDP.
    async fn handle_tun_packet(&mut self, packet: &[u8], dst: &mut [u8]) {
        // IPv4: destination address is at bytes 16..20.
        if packet.len() < 20 {
            return;
        }
        let src_ip = Ipv4Addr::new(packet[12], packet[13], packet[14], packet[15]);
        let dest_ip = Ipv4Addr::new(packet[16], packet[17], packet[18], packet[19]);

        // Find the peer that owns this VPN IP.
        let peer_pk = self
            .peers
            .iter()
            .find(|(_, p)| p.client_ip == dest_ip)
            .map(|(pk, _)| pk.clone());

        let Some(pk) = peer_pk else {
            debug!(dest = %dest_ip, "no peer for TUN packet destination");
            return;
        };

        let Some(peer) = self.peers.get_mut(&pk) else {
            return;
        };
        let peer_addr = peer.addr;
        info!(
            src_ip = %src_ip,
            dest_ip = %dest_ip,
            packet_len = packet.len(),
            peer_public_key = %pk,
            client_ip = %peer.client_ip,
            transport = ?self.tun_transport,
            "processing plaintext packet read from TUN"
        );

        match peer.tunnel.encapsulate(packet, dst) {
            Ok(TunnelResult::WriteToNetwork(n)) => {
                info!(
                    src_ip = %src_ip,
                    dest_ip = %dest_ip,
                    plaintext_len = packet.len(),
                    encrypted_len = n,
                    peer_public_key = %pk,
                    client_ip = %peer.client_ip,
                    "encapsulated TUN packet for WireGuard peer"
                );
                let _ = peer;
                self.send_network_packet(&dst[..n], Some(peer_addr)).await;
            }
            Ok(TunnelResult::Done) => {}
            Ok(TunnelResult::Err(msg)) => {
                debug!(error = %msg, "encapsulate error");
            }
            Ok(TunnelResult::WriteToTun(_)) => {
                debug!("unexpected WriteToTun during encapsulate");
            }
            Err(e) => {
                warn!(error = %e, "tunnel encapsulate failed");
            }
        }
    }

    /// Tick timers on every registered tunnel. This drives keepalives and
    /// handshake retransmissions.
    async fn handle_timer_tick(&mut self, dst: &mut [u8]) {
        // Collect keys to avoid mutable borrow conflicts.
        let keys: Vec<String> = self.peers.keys().cloned().collect();
        let now = Instant::now();
        let mut peers_to_probe = Vec::new();
        let mut timer_packets = Vec::new();

        for pk in keys {
            let Some(peer) = self.peers.get_mut(&pk) else {
                continue;
            };
            let peer_addr = peer.addr;
            match peer.tunnel.update_timers(dst) {
                Ok(TunnelResult::WriteToNetwork(n)) => {
                    timer_packets.push((dst[..n].to_vec(), peer_addr));
                }
                Ok(TunnelResult::Done) => {}
                Ok(TunnelResult::Err(msg)) => {
                    debug!(error = %msg, peer = %peer.addr, "timer error");
                }
                Ok(TunnelResult::WriteToTun(_)) => {}
                Err(e) => {
                    warn!(error = %e, "update_timers failed");
                }
            }

            if Self::is_direct_probe_window_active(peer, now) && now >= peer.next_direct_probe_at {
                peer.next_direct_probe_at = now + DIRECT_PROBE_INTERVAL;
                peers_to_probe.push(pk);
            }
        }

        for (packet, peer_addr) in timer_packets {
            self.send_network_packet(&packet, Some(peer_addr)).await;
        }

        for pk in peers_to_probe {
            self.kick_peer_handshake(&pk, dst).await;
        }

        self.retry_netcheck_if_needed().await;
    }

    #[cfg(unix)]
    fn consume_netcheck_response(&mut self, packet: &[u8]) -> bool {
        let Some(value) = parse_utf8_json(packet) else {
            return false;
        };
        if value.get("type").and_then(|entry| entry.as_str()) != Some("netcheck_response") {
            return false;
        }

        let Some(pending) = self.in_flight_netcheck.as_mut() else {
            return true;
        };
        let nonce = value
            .get("nonce")
            .and_then(|entry| entry.as_str())
            .unwrap_or_default();
        let is_primary = nonce == pending.nonce;
        let is_alt = pending.alt_nonce.as_deref() == Some(nonce);
        if !is_primary && !is_alt {
            debug!("ignoring netcheck_response with unmatched nonce");
            return true;
        }

        let addr = value
            .get("observedAddr")
            .and_then(|entry| entry.as_str())
            .unwrap_or_default()
            .trim();
        let port = value
            .get("observedPort")
            .and_then(|entry| entry.as_u64())
            .unwrap_or(0) as u16;
        if addr.is_empty() || port == 0 {
            return true;
        }

        if is_primary {
            pending.primary_result = Some((addr.to_string(), port));
        } else if is_alt {
            pending.alt_result = Some((addr.to_string(), port));
        }

        let primary = pending.primary_result.clone();
        let alt = pending.alt_result.clone();
        let both_done = primary.is_some() && (pending.alt_nonce.is_none() || alt.is_some());
        if both_done {
            self.in_flight_netcheck = None;
        }

        let Some((p_addr, p_port)) = primary else {
            return true;
        };

        let (nat_mapping_behavior, port_delta) = match &alt {
            Some((a_addr, a_port)) => {
                if a_addr != &p_addr {
                    (Some("endpoint_variant".to_string()), None)
                } else if *a_port == p_port {
                    (Some("stable".to_string()), Some(0))
                } else {
                    (
                        Some("port_variant".to_string()),
                        Some(i32::from(*a_port) - i32::from(p_port)),
                    )
                }
            }
            None => (None, None),
        };

        let mapping_sig = (p_addr.clone(), p_port, nat_mapping_behavior.clone());
        let changed = self.last_netcheck_mapping.as_ref() != Some(&mapping_sig);
        if changed {
            self.last_netcheck_mapping = Some(mapping_sig);
            info!(
                addr = %p_addr,
                port = p_port,
                alt_port = ?alt.as_ref().map(|(_, p)| *p),
                nat_behavior = ?nat_mapping_behavior,
                port_delta = ?port_delta,
                scope = "public_observed",
                source = "wormhole_netcheck",
                "recorded WG netcheck mapping"
            );
        } else {
            debug!(
                addr = %p_addr,
                port = p_port,
                "WG netcheck keepalive mapping unchanged"
            );
        }

        if changed {
            let observation = NetcheckObservation {
                addr: p_addr,
                port: p_port,
                alt_addr: alt.as_ref().map(|(a, _)| a.clone()),
                alt_port: alt.as_ref().map(|(_, p)| *p),
                nat_mapping_behavior,
                port_delta,
            };
            if let Some(tx) = &self.netcheck_observer {
                let _ = tx.send(observation);
            }
        }
        true
    }

    async fn retry_netcheck_if_needed(&mut self) {
        let (primary_retry, alt_retry) = {
            let Some(pending) = self.in_flight_netcheck.as_mut() else {
                return;
            };
            if pending.attempts >= NETCHECK_MAX_ATTEMPTS || Instant::now() < pending.next_retry_at {
                return;
            }
            pending.attempts = pending.attempts.saturating_add(1);
            pending.next_retry_at = Instant::now() + NETCHECK_RETRY;
            let p = if pending.primary_result.is_none() {
                Some((pending.dest, pending.nonce.clone()))
            } else {
                None
            };
            let a = if pending.alt_result.is_none() {
                pending
                    .alt_dest
                    .zip(pending.alt_nonce.clone())
            } else {
                None
            };
            (p, a)
        };
        if let Some((dest, nonce)) = primary_retry {
            let payload = serde_json::json!({
                "v": 1,
                "type": "netcheck",
                "nonce": nonce,
            })
            .to_string();
            if let Err(error) = self.send_raw(payload.as_bytes(), dest).await {
                warn!(error = %error, dest = %dest, "failed to retry WG netcheck");
            }
        }
        if let Some((dest, nonce)) = alt_retry {
            let payload = serde_json::json!({
                "v": 1,
                "type": "netcheck",
                "nonce": nonce,
            })
            .to_string();
            let _ = self.send_raw(payload.as_bytes(), dest).await;
        }
    }

    async fn kick_peer_handshake(&mut self, peer_pk: &str, dst: &mut [u8]) {
        let (packet, direct_targets, symmetric_targets) = {
            let Some(peer) = self.peers.get_mut(peer_pk) else {
                return;
            };
            let direct_targets = if peer.candidate_endpoints.is_empty() {
                if peer.addr.port() != 0 {
                    vec![peer.addr]
                } else {
                    Vec::new()
                }
            } else {
                peer.candidate_endpoints.clone()
            };

            let mut symmetric_targets = Vec::new();
            if !peer.symmetric_probe_endpoints.is_empty() {
                let total = peer.symmetric_probe_endpoints.len();
                let batch = total.min(SYMMETRIC_PROBE_BATCH_SIZE);
                for _ in 0..batch {
                    let idx = peer.symmetric_probe_cursor % total;
                    symmetric_targets.push(peer.symmetric_probe_endpoints[idx]);
                    peer.symmetric_probe_cursor = (idx + 1) % total;
                }
            }

            let now = Instant::now();
            let reuse_cached = peer
                .cached_probe_initiation
                .as_ref()
                .filter(|(_, created_at)| now.duration_since(*created_at) < HANDSHAKE_REGEN_INTERVAL)
                .map(|(bytes, _)| bytes.clone());

            let packet = if let Some(cached) = reuse_cached {
                cached
            } else {
                match peer.tunnel.force_handshake(dst) {
                    Ok(TunnelResult::WriteToNetwork(n)) => {
                        let bytes = dst[..n].to_vec();
                        peer.cached_probe_initiation = Some((bytes.clone(), now));
                        bytes
                    }
                    Ok(TunnelResult::Done) => return,
                    Ok(TunnelResult::Err(msg)) => {
                        debug!(peer_public_key = peer_pk, error = %msg, "force_handshake returned protocol error");
                        return;
                    }
                    Ok(TunnelResult::WriteToTun(_)) => {
                        debug!(
                            peer_public_key = peer_pk,
                            "force_handshake unexpectedly produced plaintext"
                        );
                        return;
                    }
                    Err(error) => {
                        warn!(peer_public_key = peer_pk, error = %error, "failed to force handshake for peer");
                        return;
                    }
                }
            };
            (packet, direct_targets, symmetric_targets)
        };

        for addr in direct_targets {
            if let Err(error) = self.send_raw(&packet, addr).await {
                warn!(error = %error, peer = %addr, peer_public_key = peer_pk, "failed to send direct handshake probe");
            } else {
                info!(peer = %addr, peer_public_key = peer_pk, "sent direct handshake probe to candidate");
            }
        }
        for addr in symmetric_targets {
            let _ = self.send_raw(&packet, addr).await;
        }
    }

    async fn send_network_packet(&self, packet: &[u8], direct_addr: Option<SocketAddr>) {
        if let Some(addr) = direct_addr.filter(|addr| addr.port() != 0) {
            if let Err(e) = self.send_raw(packet, addr).await {
                warn!(error = %e, peer = %addr, "failed to send WireGuard packet over UDP");
            }
        } else {
            debug!("dropping WireGuard packet because no direct path is available");
        }
    }
}

fn bind_wg_udp_socket(port: u16) -> std::io::Result<(UdpSocket, bool)> {
    let try_v6 = (|| -> std::io::Result<UdpSocket> {
        let socket = Socket::new(Domain::IPV6, Type::DGRAM, Some(Protocol::UDP))?;
        let _ = socket.set_reuse_address(true);
        socket.set_only_v6(false)?;
        socket.set_nonblocking(true)?;
        let addr = SocketAddr::from((Ipv6Addr::UNSPECIFIED, port));
        socket.bind(&SockAddr::from(addr))?;
        let std_udp: std::net::UdpSocket = socket.into();
        UdpSocket::from_std(std_udp)
    })();

    match try_v6 {
        Ok(udp) => Ok((udp, true)),
        Err(v6_err) => {
            warn!(
                port = port,
                error = %v6_err,
                "dual-stack IPv6 WireGuard UDP bind unavailable; falling back to IPv4"
            );
            let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
            let _ = socket.set_reuse_address(true);
            socket.set_nonblocking(true)?;
            let addr = SocketAddr::from((Ipv4Addr::UNSPECIFIED, port));
            socket.bind(&SockAddr::from(addr))?;
            let std_udp: std::net::UdpSocket = socket.into();
            Ok((UdpSocket::from_std(std_udp)?, false))
        }
    }
}

fn random_netcheck_nonce() -> String {
    format!("{:032x}", rand::thread_rng().gen::<u128>())
}

#[cfg(unix)]
fn parse_utf8_json(packet: &[u8]) -> Option<serde_json::Value> {
    let text = std::str::from_utf8(packet).ok()?;
    serde_json::from_str(text).ok()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    use std::os::fd::{AsRawFd, IntoRawFd};
    use std::os::unix::net::UnixDatagram as StdUnixDatagram;

    use tunnel::generate_keypair;

    #[tokio::test]
    async fn empty_tun_write_does_not_send_a_datagram() {
        let (daemon, helper) = StdUnixDatagram::pair().unwrap();
        daemon.set_nonblocking(true).unwrap();
        helper.set_nonblocking(true).unwrap();
        let tun = AsyncTun::new(daemon.as_raw_fd(), TunTransport::PacketSocket).unwrap();
        assert_eq!(tun.write(&[]).await.unwrap(), 0);
        assert_eq!(
            helper.recv(&mut [0; 1]).unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }

    fn build_ipv4_packet(src: Ipv4Addr, dst: Ipv4Addr, payload: &[u8]) -> Vec<u8> {
        let total_len = 20 + payload.len();
        let mut packet = vec![0u8; total_len];
        packet[0] = 0x45; // IPv4, header len 20
        packet[2..4].copy_from_slice(&(total_len as u16).to_be_bytes());
        packet[8] = 64; // TTL
        packet[9] = 6; // TCP
        packet[12..16].copy_from_slice(&src.octets());
        packet[16..20].copy_from_slice(&dst.octets());
        packet[20..].copy_from_slice(payload);
        packet
    }

    fn packet_socket_fd() -> RawFd {
        let (server_socket, peer_socket) =
            StdUnixDatagram::pair().expect("failed to create packet socket pair");
        server_socket
            .set_nonblocking(true)
            .expect("failed to set server socket nonblocking");
        peer_socket
            .set_nonblocking(true)
            .expect("failed to set peer socket nonblocking");
        drop(peer_socket);
        server_socket.into_raw_fd()
    }

    async fn build_test_server(private_key: String) -> WgServer {
        let tun_fd = packet_socket_fd();
        let probe_socket = std::net::UdpSocket::bind("127.0.0.1:0")
            .expect("failed to allocate ephemeral UDP port for test");
        let listen_port = probe_socket
            .local_addr()
            .expect("failed to read ephemeral UDP port")
            .port();
        drop(probe_socket);

        WgServer::new(private_key, listen_port, tun_fd, TunTransport::PacketSocket)
            .await
            .expect("failed to create test WG server")
    }

    async fn recv_udp_packet(socket: &tokio::net::UdpSocket) -> Result<Vec<u8>, String> {
        let mut packet = vec![0u8; BUF_SIZE];
        let len = tokio::time::timeout(Duration::from_secs(1), socket.recv(&mut packet))
            .await
            .map_err(|_| "timed out waiting for direct UDP packet".to_string())?
            .map_err(|error| format!("direct UDP recv failed: {error}"))?;
        packet.truncate(len);
        Ok(packet)
    }

    async fn complete_direct_handshake(
        server: &mut WgServer,
        client_socket: &tokio::net::UdpSocket,
        client_addr: SocketAddr,
        client_tunnel: &mut WgTunnel,
        tun: &AsyncTun,
    ) -> Result<(), String> {
        let mut server_dst = [0u8; BUF_SIZE];
        let mut client_dst = [0u8; BUF_SIZE];
        let mut pending_packets = Vec::new();

        match client_tunnel.force_handshake(&mut client_dst)? {
            TunnelResult::WriteToNetwork(n) => pending_packets.push(client_dst[..n].to_vec()),
            other => {
                return Err(format!(
                    "expected forced direct handshake to write network packet, got {:?}",
                    other
                ));
            }
        }

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            while let Some(packet) = pending_packets.pop() {
                server
                    .handle_udp_packet(&packet, client_addr, &mut server_dst, tun)
                    .await;
            }

            if client_tunnel
                .stats()
                .time_since_last_handshake_secs
                .is_some()
            {
                return Ok(());
            }
            if tokio::time::Instant::now() >= deadline {
                return Err("timed out completing direct handshake".to_string());
            }

            let packet = recv_udp_packet(client_socket).await?;
            match client_tunnel.decapsulate(&packet, &mut client_dst)? {
                TunnelResult::WriteToNetwork(n) => {
                    pending_packets.push(client_dst[..n].to_vec());
                }
                TunnelResult::WriteToTun(_) | TunnelResult::Done => {}
                TunnelResult::Err(error) => {
                    return Err(format!(
                        "client decapsulate failed during direct handshake: {error}"
                    ));
                }
            }
        }
    }

    #[test]
    fn preferred_endpoint_uses_explicit_endpoint_or_first_candidate() {
        let candidate_a: SocketAddr = "127.0.0.1:40001".parse().unwrap();
        let candidate_b: SocketAddr = "127.0.0.1:40002".parse().unwrap();
        let explicit: SocketAddr = "127.0.0.1:49999".parse().unwrap();

        assert_eq!(
            WgServer::preferred_endpoint(None, &[candidate_a, candidate_b]),
            Some(candidate_a)
        );
        assert_eq!(
            WgServer::preferred_endpoint(Some(explicit), &[candidate_a, candidate_b]),
            Some(explicit)
        );
        assert_eq!(WgServer::preferred_endpoint(None, &[]), None);
    }

    #[tokio::test]
    async fn add_peer_refresh_renews_probe_window_and_merges_candidates() {
        let (_, server_private_key) = generate_keypair();
        let (client_public_key, _) = generate_keypair();
        let mut server = build_test_server(server_private_key).await;
        let candidate_a: SocketAddr = "127.0.0.1:40001".parse().unwrap();
        let candidate_b: SocketAddr = "127.0.0.1:40002".parse().unwrap();

        server
            .add_peer(
                &client_public_key,
                Some("voyager-device"),
                Some(candidate_a),
                &[candidate_a],
            )
            .expect("initial add_peer should succeed");
        let (first_deadline, first_next_probe_at) = {
            let peer = server
                .peers
                .get(&client_public_key)
                .expect("peer should exist after initial add");
            (
                peer.direct_probe_until
                    .expect("initial direct probe window"),
                peer.next_direct_probe_at,
            )
        };

        tokio::time::sleep(Duration::from_millis(10)).await;

        server
            .add_peer(
                &client_public_key,
                Some("voyager-device"),
                Some(candidate_b),
                &[candidate_a, candidate_b],
            )
            .expect("refresh add_peer should succeed");

        let peer = server
            .peers
            .get(&client_public_key)
            .expect("peer should remain registered");
        assert_eq!(peer.addr, candidate_b);
        assert_eq!(peer.candidate_endpoints, vec![candidate_a, candidate_b]);
        assert!(
            peer.direct_probe_until
                .expect("refreshed direct probe window")
                > first_deadline
        );
        assert!(peer.next_direct_probe_at > first_next_probe_at);
    }

    #[tokio::test]
    async fn accepted_direct_udp_packet_clears_probe_window() {
        let (server_public_key, server_private_key) = generate_keypair();
        let (client_public_key, client_private_key) = generate_keypair();
        let mut server = build_test_server(server_private_key).await;
        let client_addr: SocketAddr = "127.0.0.1:41001".parse().unwrap();

        server
            .add_peer(
                &client_public_key,
                Some("voyager-device"),
                Some(client_addr),
                &[client_addr],
            )
            .expect("add_peer should succeed");

        let mut client_tunnel = WgTunnel::new(&WgConfig {
            private_key: client_private_key,
            peer_public_key: server_public_key,
            preshared_key: None,
            keepalive_secs: Some(25),
            endpoint: Some(
                server
                    .local_addr()
                    .expect("server local addr should exist")
                    .to_string(),
            ),
        })
        .expect("failed to create client tunnel");
        let mut handshake = [0u8; BUF_SIZE];
        let handshake_len = match client_tunnel
            .force_handshake(&mut handshake)
            .expect("force_handshake should succeed")
        {
            TunnelResult::WriteToNetwork(n) => n,
            other => panic!("expected handshake packet, got {other:?}"),
        };

        let tun_fd = unsafe { libc::dup(server.tun_fd) };
        assert!(tun_fd >= 0, "failed to dup tun fd for test");
        let tun = AsyncTun::new(tun_fd, TunTransport::PacketSocket)
            .expect("failed to create async tun for test");
        let mut dst = [0u8; BUF_SIZE];
        server
            .handle_udp_packet(&handshake[..handshake_len], client_addr, &mut dst, &tun)
            .await;

        let peer = server
            .peers
            .get(&client_public_key)
            .expect("peer should still exist");
        assert!(
            peer.direct_probe_until.is_none(),
            "accepted direct UDP traffic should end the probe window"
        );
    }

    #[tokio::test]
    async fn netcheck_response_is_recorded_and_does_not_learn_responder() {
        let (_, server_private_key) = generate_keypair();
        let mut server = build_test_server(server_private_key).await;
        let (obs_tx, mut obs_rx) = mpsc::unbounded_channel();
        server.set_netcheck_observer(obs_tx);

        let responder = tokio::net::UdpSocket::bind("127.0.0.1:0")
            .await
            .expect("failed to bind netcheck responder");
        let responder_addr = responder
            .local_addr()
            .expect("responder local addr should exist");

        server
            .begin_netcheck(responder_addr)
            .await
            .expect("send_raw netcheck should succeed");

        let mut request = vec![0u8; BUF_SIZE];
        let (request_len, src) =
            tokio::time::timeout(Duration::from_secs(1), responder.recv_from(&mut request))
                .await
                .expect("timed out waiting for netcheck request")
                .expect("netcheck request recv failed");
        let request_value: serde_json::Value =
            serde_json::from_slice(&request[..request_len]).expect("netcheck request is JSON");
        assert_eq!(
            request_value.get("type").and_then(|entry| entry.as_str()),
            Some("netcheck")
        );
        let nonce = request_value
            .get("nonce")
            .and_then(|entry| entry.as_str())
            .expect("netcheck request should include nonce")
            .to_string();

        let response = serde_json::json!({
            "v": 1,
            "type": "netcheck_response",
            "nonce": nonce,
            "observedAddr": "203.0.113.50",
            "observedPort": 41234,
        })
        .to_string();
        responder
            .send_to(response.as_bytes(), src)
            .await
            .expect("failed to send netcheck_response");

        let mut packet = vec![0u8; BUF_SIZE];
        let (packet_len, from) =
            tokio::time::timeout(Duration::from_secs(1), server.udp.recv_from(&mut packet))
                .await
                .expect("timed out waiting for netcheck_response")
                .expect("netcheck_response recv failed");
        assert_eq!(normalize_socket_addr(from), responder_addr);

        let tun_fd = unsafe { libc::dup(server.tun_fd) };
        assert!(tun_fd >= 0, "failed to dup tun fd for test");
        let tun = AsyncTun::new(tun_fd, TunTransport::PacketSocket)
            .expect("failed to create async tun for test");
        let mut dst = [0u8; BUF_SIZE];
        server
            .handle_udp_packet(&packet[..packet_len], from, &mut dst, &tun)
            .await;

        let observation = tokio::time::timeout(Duration::from_secs(1), obs_rx.recv())
            .await
            .expect("timed out waiting for netcheck observation")
            .expect("netcheck observer closed");
        assert_eq!(observation.addr, "203.0.113.50");
        assert_eq!(observation.port, 41234);
        assert!(
            !server.addr_to_pubkey.contains_key(&responder_addr),
            "netcheck responder must not be learned as a WG peer"
        );
        assert!(
            server.peers.is_empty(),
            "netcheck responder must not be added as a WG peer"
        );
        assert!(server.in_flight_netcheck.is_none());
    }

    #[tokio::test]
    async fn unmatched_netcheck_nonce_is_ignored_and_not_decapsulated() {
        let (_, server_private_key) = generate_keypair();
        let mut server = build_test_server(server_private_key).await;
        let (obs_tx, mut obs_rx) = mpsc::unbounded_channel();
        server.set_netcheck_observer(obs_tx);

        let responder_addr: SocketAddr = "127.0.0.1:41235".parse().unwrap();
        server
            .begin_netcheck(responder_addr)
            .await
            .expect("begin_netcheck should succeed");

        let tun_fd = unsafe { libc::dup(server.tun_fd) };
        assert!(tun_fd >= 0, "failed to dup tun fd for test");
        let tun = AsyncTun::new(tun_fd, TunTransport::PacketSocket)
            .expect("failed to create async tun for test");
        let mut dst = [0u8; BUF_SIZE];
        let packet = serde_json::json!({
            "v": 1,
            "type": "netcheck_response",
            "nonce": "wrong-nonce",
            "observedAddr": "198.51.100.10",
            "observedPort": 51820,
        })
        .to_string();
        server
            .handle_udp_packet(packet.as_bytes(), responder_addr, &mut dst, &tun)
            .await;

        assert!(
            obs_rx.try_recv().is_err(),
            "mismatched nonce must not record public_observed"
        );
        assert!(!server.addr_to_pubkey.contains_key(&responder_addr));
        assert!(server.peers.is_empty());
        assert!(server.in_flight_netcheck.is_some());
    }

    #[tokio::test]
    async fn kick_peer_handshake_reuses_cached_initiation_within_rekey_window() {
        let (_, server_private_key) = generate_keypair();
        let (client_public_key, _) = generate_keypair();
        let mut server = build_test_server(server_private_key).await;

        let receiver = tokio::net::UdpSocket::bind("127.0.0.1:0")
            .await
            .expect("bind receiver");
        let receiver_addr = receiver.local_addr().expect("receiver addr");
        server
            .add_peer(
                &client_public_key,
                Some("voyager-device"),
                Some(receiver_addr),
                &[receiver_addr],
            )
            .expect("add_peer");

        let mut dst = [0u8; BUF_SIZE];
        server.kick_peer_handshake(&client_public_key, &mut dst).await;
        let first = recv_udp_packet(&receiver).await.expect("first probe");

        server.kick_peer_handshake(&client_public_key, &mut dst).await;
        let second = recv_udp_packet(&receiver).await.expect("second probe");

        assert_eq!(
            first, second,
            "1s retries within 5s window must reuse the same WG initiation so ephemeral keys stay valid"
        );
    }

    #[tokio::test]
    async fn add_peer_refresh_preserves_live_roamed_endpoint() {
        let (server_public_key, server_private_key) = generate_keypair();
        let (client_public_key, client_private_key) = generate_keypair();
        let mut server = build_test_server(server_private_key).await;

        let client_socket = tokio::net::UdpSocket::bind("127.0.0.1:0")
            .await
            .expect("bind client");
        let roamed_addr = client_socket.local_addr().expect("client addr");
        let lan_guess: SocketAddr = "192.168.1.99:25000".parse().unwrap();

        server
            .add_peer(
                &client_public_key,
                Some("voyager-device"),
                Some(lan_guess),
                &[lan_guess],
            )
            .expect("initial add_peer");

        let mut client_tunnel = WgTunnel::new(&WgConfig {
            private_key: client_private_key,
            peer_public_key: server_public_key,
            preshared_key: None,
            keepalive_secs: Some(25),
            endpoint: Some(format!("127.0.0.1:{}", server.local_addr().unwrap().port())),
        })
        .expect("client tunnel");

        let tun_fd = unsafe { libc::dup(server.tun_fd) };
        let tun = AsyncTun::new(tun_fd, TunTransport::PacketSocket).expect("async tun");
        complete_direct_handshake(
            &mut server,
            &client_socket,
            roamed_addr,
            &mut client_tunnel,
            &tun,
        )
        .await
        .expect("direct handshake");

        // Now simulate a signaling refresh advertising the unreachable LAN IP again.
        server
            .add_peer(
                &client_public_key,
                Some("voyager-device"),
                Some(lan_guess),
                &[lan_guess],
            )
            .expect("refresh add_peer");

        let peer = server.peers.get(&client_public_key).expect("peer");
        assert_eq!(
            peer.addr, roamed_addr,
            "live roamed endpoint must not be overwritten by signaling refresh"
        );
        assert!(peer.direct_probe_until.is_none());
    }

    #[tokio::test]
    async fn dual_port_netcheck_detects_symmetric_nat_port_delta() {
        let (_, server_private_key) = generate_keypair();
        let mut server = build_test_server(server_private_key).await;
        let (obs_tx, mut obs_rx) = mpsc::unbounded_channel();
        server.set_netcheck_observer(obs_tx);

        let primary = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let alt = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let primary_addr = primary.local_addr().unwrap();
        let alt_addr = alt.local_addr().unwrap();

        server
            .begin_netcheck_with_alt(primary_addr, Some(alt_addr))
            .await
            .expect("dual netcheck");

        let mut req1 = vec![0u8; BUF_SIZE];
        let (len1, src1) = tokio::time::timeout(Duration::from_secs(1), primary.recv_from(&mut req1))
            .await
            .unwrap()
            .unwrap();
        let v1: serde_json::Value = serde_json::from_slice(&req1[..len1]).unwrap();
        let n1 = v1["nonce"].as_str().unwrap();

        let mut req2 = vec![0u8; BUF_SIZE];
        let (len2, src2) = tokio::time::timeout(Duration::from_secs(1), alt.recv_from(&mut req2))
            .await
            .unwrap()
            .unwrap();
        let v2: serde_json::Value = serde_json::from_slice(&req2[..len2]).unwrap();
        let n2 = v2["nonce"].as_str().unwrap();

        let r1 = serde_json::json!({
            "v": 1, "type": "netcheck_response", "nonce": n1,
            "observedAddr": "203.0.113.50", "observedPort": 40000
        })
        .to_string();
        let r2 = serde_json::json!({
            "v": 1, "type": "netcheck_response", "nonce": n2,
            "observedAddr": "203.0.113.50", "observedPort": 40002
        })
        .to_string();
        primary.send_to(r1.as_bytes(), src1).await.unwrap();
        alt.send_to(r2.as_bytes(), src2).await.unwrap();

        let tun_fd = unsafe { libc::dup(server.tun_fd) };
        let tun = AsyncTun::new(tun_fd, TunTransport::PacketSocket).unwrap();
        let mut dst = [0u8; BUF_SIZE];
        for _ in 0..2 {
            let mut pkt = vec![0u8; BUF_SIZE];
            let (plen, from) = tokio::time::timeout(Duration::from_secs(1), server.udp.recv_from(&mut pkt))
                .await
                .unwrap()
                .unwrap();
            server.handle_udp_packet(&pkt[..plen], from, &mut dst, &tun).await;
        }

        let mut last_obs = None;
        while let Ok(obs) = obs_rx.try_recv() {
            last_obs = Some(obs);
        }
        let obs = last_obs.expect("expected netcheck observation");
        assert_eq!(obs.nat_mapping_behavior.as_deref(), Some("port_variant"));
        assert_eq!(obs.port_delta, Some(2));
        assert!(server.in_flight_netcheck.is_none());
    }

    #[test]
    fn expand_symmetric_nat_endpoints_includes_delta_and_nearby_ports() {
        let base: SocketAddr = "203.0.113.9:30000".parse().unwrap();
        let expanded = expand_symmetric_nat_endpoints(base, Some(2));
        assert!(expanded.contains(&"203.0.113.9:30002".parse().unwrap()));
        assert!(expanded.contains(&"203.0.113.9:30004".parse().unwrap()));
        assert!(expanded.contains(&"203.0.113.9:30001".parse().unwrap()));
        assert!(!expanded.contains(&base));
        assert!(expanded.len() <= 24);
    }
}
