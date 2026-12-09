import {Frame, frame, readFrame} from './protocol.js';

export const DEFAULT_RELAY = 'wss://wormhole.blackhole-ai.com/ws';
const MANAGED_RELAY_PROTOCOL = 'blackhole-relay-v1';
const HEARTBEAT_INTERVAL = 5000;
const HEARTBEAT_TIMEOUT = 20000;
const HANDSHAKE_TIMEOUT = 12000;
const PAIRING_TIMEOUT = 45000;

export function connectionUrl(profile) {
  const url = new URL(profile.address);
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Enter a WebSocket address beginning with ws:// or wss://');
  }
  if (url.search || url.hash) throw new Error('Use the address fields for connection credentials');
  if (url.pathname === '/') url.pathname = '/ws';
  if (profile.mode === 'relay') {
    if (!profile.code) throw new Error('Enter the Horizon session code');
    if (!profile.code.startsWith('BH-')) throw new Error('Enter the current Session ID from Horizon');
    url.searchParams.set('role', 'voyager');
    url.searchParams.set('session', profile.code);
    url.searchParams.set('device_name', profile.deviceName || 'Voyager');
    url.searchParams.set('device_type', profile.deviceType);
    url.searchParams.set('transport_id', 'wormhole-default');
    url.searchParams.set('path_id', 'wormhole_relay:default');
    if (profile.publicKey) url.searchParams.set('public_key', profile.publicKey);
  }
  return url;
}

export class TerminalConnection {
  #socket;
  #dataCandidate;
  #dataSocket;
  #lastDataMessage;
  #lastMessage;
  #profile;
  #retry;
  #heartbeat;
  #deadline;
  #delay = 500;
  #authorized = false;

  constructor({receive, status, disconnected, paired, authorized = () => {}, transportChanged = () => {}}) {
    Object.assign(this, {receive, status, disconnected, paired, authorized, transportChanged});
  }

  get connected() {
    return this.#authorized && this.#socket?.readyState === WebSocket.OPEN;
  }

  get throughWireGuard() {
    return this.#dataSocket?.readyState === WebSocket.OPEN;
  }

  connect(profile) {
    connectionUrl(profile);
    this.disconnect();
    this.#profile = profile;
    this.#delay = 500;
    this.#open();
  }

  disconnect() {
    clearTimeout(this.#retry);
    clearTimeout(this.#deadline);
    clearInterval(this.#heartbeat);
    const socket = this.#socket;
    this.#socket = undefined;
    this.#authorized = false;
    this.closeWireGuard(false);
    this.#profile = undefined;
    if (socket) socket.close();
    this.disconnected({temporary: false});
  }

  resume() {
    if (!this.#profile) return;
    if (!this.#socket) {
      clearTimeout(this.#retry);
      this.#open(true);
    } else if (this.connected && Date.now() - this.#lastMessage >= HEARTBEAT_TIMEOUT) {
      this.#retryConnection(this.#socket);
    }
  }

  command(type, fields = {}) {
    if (!this.connected) return;
    const route = type === 'sync' ? this.#dataSocket : undefined;
    (route ?? this.#socket).send(JSON.stringify({v: 1, type, ...fields}));
  }

  send(data) {
    if (this.connected) (this.#dataSocket ?? this.#socket).send(data);
  }

  closeWireGuard(fallback = true) {
    const socket = this.#dataSocket ?? this.#dataCandidate;
    const active = this.#dataSocket !== undefined;
    this.#dataSocket = undefined;
    this.#dataCandidate = undefined;
    if (socket?.readyState === WebSocket.OPEN && active) {
      socket.send(JSON.stringify({v: 1, type: 'data_plane', active: false, deviceKey: this.#profile?.deviceKey}));
    }
    socket?.close();
    if (active && fallback && this.connected) {
      this.#reportConnected();
      this.transportChanged(false);
    }
  }

  useWireGuard({serverIp, lanPort}) {
    if (!this.connected || this.#dataSocket || this.#dataCandidate) return Promise.resolve(false);
    let socket;
    try { socket = new WebSocket('ws://' + serverIp + ':' + lanPort + '/ws'); }
    catch { return Promise.resolve(false); }
    this.#dataCandidate = socket;
    socket.binaryType = 'arraybuffer';

    return new Promise(resolve => {
      const deadline = setTimeout(() => socket.close(), 3500);
      socket.onmessage = ({data}) => {
        if (this.#dataSocket === socket) {
          this.#lastDataMessage = Date.now();
          if (typeof data !== 'string') {
            const binary = readFrame(data);
            if (binary && binary.type !== Frame.pong) this.receive(binary);
          } else {
            try {
              const message = JSON.parse(data);
              if (message?.type === 'session_sync') this.receive(message);
            } catch { /* invalid data plane message */ }
          }
          return;
        }
        if (this.#dataCandidate !== socket || typeof data !== 'string') return;
        let message;
        try { message = JSON.parse(data); }
        catch { return; }
        if (message?.type !== 'host_info' || message.vpnPeer !== true || !this.connected) return;
        clearTimeout(deadline);
        this.#dataSocket = socket;
        this.#lastDataMessage = Date.now();
        this.#dataCandidate = undefined;
        socket.send(JSON.stringify({v: 1, type: 'data_plane', active: true, deviceKey: this.#profile.deviceKey}));
        this.status('Connected through WireGuard');
        this.transportChanged(true);
        resolve(true);
      };
      socket.onclose = () => {
        clearTimeout(deadline);
        if (this.#dataSocket === socket || this.#dataCandidate === socket) this.closeWireGuard();
        resolve(false);
      };
    });
  }

  #open(retrying = false) {
    const profile = this.#profile;
    if (!profile) return;
    if (!retrying) this.status('Connecting…');
    const relay = profile.mode === 'relay';
    let socket;
    try {
      socket = relay
        ? new WebSocket(connectionUrl(profile), MANAGED_RELAY_PROTOCOL)
        : new WebSocket(connectionUrl(profile));
    } catch {
      this.status('Unable to open the WebSocket');
      return;
    }
    this.#socket = socket;
    socket.binaryType = 'arraybuffer';
    this.#lastMessage = Date.now();
    let approved = false;
    let waitingForApproval = false;
    let catalog;
    let waitingForGroups = false;
    this.#setDeadline(socket, HANDSHAKE_TIMEOUT, 'Connection timed out');
    socket.onopen = () => {
      if (this.#socket !== socket) return;
      if (relay) {
        if (socket.protocol !== MANAGED_RELAY_PROTOCOL) {
          this.disconnect();
          this.status('Wormhole refused the connection');
          return;
        }
        socket.send(JSON.stringify({v: 1, type: 'relay_auth', credential: profile.relayCredential}));
        // Older relays only send the final result. Allow them time to report
        // an offline Horizon before prompting the user to wait for approval.
        setTimeout(() => {
          if (this.#socket === socket && !approved && !waitingForApproval) {
            this.status('Waiting for Horizon approval…');
          }
        }, 1500);
        this.#setDeadline(socket, PAIRING_TIMEOUT, 'Horizon approval timed out');
      } else this.#ready();
    };
    socket.onmessage = ({data}) => {
      if (this.#socket !== socket) return;
      this.#lastMessage = Date.now();
      if (typeof data !== 'string') {
        const message = readFrame(data);
        if (this.connected && !this.#dataSocket && message && message.type !== Frame.pong) this.receive(message);
        return;
      }
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (!message || (message.v !== undefined && message.v !== 1)) return;
      if (message.type === 'pairing_pending' && relay && !approved) {
        waitingForApproval = true;
        this.status('Waiting for Horizon approval…');
      } else if (message.type === 'pairing_result' && relay) {
        if (message.approved !== true) {
          if (message.reason === 'horizon_offline') {
            this.#retryConnection(socket, 'Horizon is offline');
            return;
          }
          this.disconnect();
          this.status(message.reason === 'horizon_offline' ? 'Horizon is offline'
            : message.reason === 'revoked' ? 'Pairing revoked' : 'Pairing declined');
          return;
        }
        if (approved) return;
        approved = true;
        if (typeof message.assignedKey === 'string') profile.deviceKey = message.assignedKey;
        if (typeof message.relayCredential === 'string') profile.relayCredential = message.relayCredential;
        this.paired(profile);
        this.status('Connecting · loading Horizon sessions…');
        this.#setDeadline(socket, HANDSHAKE_TIMEOUT, 'Horizon session list timed out');
        socket.send(JSON.stringify({v: 1, type: 'list'}));
      } else if (relay && message.type === 'error' && message.code === 'horizon_offline') {
        this.#retryConnection(socket, 'Horizon is offline');
      } else if (this.connected) {
        if (!this.#dataSocket || message.type !== 'session_sync') this.receive(message);
      } else if (approved && message.type === 'session_list' && Array.isArray(message.sessions)) {
        if (Array.isArray(message.groups)) {
          this.#ready(message);
        } else {
          catalog = message;
          if (!waitingForGroups) {
            waitingForGroups = true;
            socket.send(JSON.stringify({v: 1, type: 'group_list'}));
          }
        }
      } else if (catalog && message.type === 'group_sync' && Array.isArray(message.groups)) {
        this.#ready({...message, ...catalog});
      } else if (catalog && typeof message.sessionId === 'string') {
        if (message.type === 'session_created' && !catalog.sessions.includes(message.sessionId)) {
          catalog.sessions.push(message.sessionId);
        } else if (message.type === 'session_closed') {
          catalog.sessions = catalog.sessions.filter(id => id !== message.sessionId);
        }
      } else if (message.type === 'error') {
        this.disconnect();
        this.status('Wormhole refused the connection');
      }
    };
    socket.onclose = () => this.#retryConnection(socket);
    this.#heartbeat = setInterval(() => {
      const now = Date.now();
      if (this.#socket !== socket) return;
      if (this.connected && now - this.#lastMessage < HEARTBEAT_TIMEOUT) {
        socket.send(frame(Frame.ping, ''));
        if (this.#dataSocket) {
          if (now - this.#lastDataMessage >= 15000) this.closeWireGuard();
          else if (this.#dataSocket.readyState === WebSocket.OPEN) this.#dataSocket.send(frame(Frame.ping, ''));
        }
      } else if (this.connected) {
        this.#retryConnection(socket, 'Horizon stopped responding');
      }
    }, HEARTBEAT_INTERVAL);
  }

  #setDeadline(socket, timeout, reason) {
    clearTimeout(this.#deadline);
    this.#deadline = setTimeout(() => this.#retryConnection(socket, reason), timeout);
  }

  #retryConnection(socket, reason = 'Disconnected') {
    if (this.#socket !== socket) return;
    this.#socket = undefined;
    clearTimeout(this.#deadline);
    clearInterval(this.#heartbeat);
    this.#authorized = false;
    this.closeWireGuard(false);
    socket.close();
    this.disconnected({temporary: true});
    this.status(reason + ' · retrying…');
    // Spread relay retries across clients when the same host comes back online.
    const delay = this.#profile?.mode === 'relay' ? this.#delay * (0.75 + Math.random() * 0.25) : this.#delay;
    this.#retry = setTimeout(() => this.#open(true), delay);
    this.#delay = Math.min(this.#delay * 2, 8000);
  }

  #ready(catalog) {
    clearTimeout(this.#deadline);
    this.#authorized = true;
    this.#delay = 500;
    this.#reportConnected();
    if (catalog) this.receive(catalog);
    this.authorized(this.#profile);
  }

  #reportConnected() {
    this.status(this.#profile.mode === 'relay' ? 'Connected through Wormhole' : 'Connected');
  }
}
