use crate::voyager::is_voyager;
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

#[cfg(target_os = "macos")]
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};

#[derive(Default)]
pub struct Vpn {
    #[cfg(target_os = "macos")]
    bridge: Mutex<Option<Bridge>>,
}

#[cfg(target_os = "macos")]
type Replies = Arc<Mutex<HashMap<u64, mpsc::SyncSender<Result<Value, String>>>>>;

#[cfg(target_os = "macos")]
struct Bridge {
    child: Child,
    input: ChildStdin,
    next_id: u64,
    replies: Replies,
}

#[cfg(target_os = "macos")]
impl Bridge {
    fn spawn() -> Result<Self, String> {
        let mut path = std::env::current_exe().map_err(|error| error.to_string())?;
        path.set_file_name("voyager-vpn-bridge");
        let mut child = Command::new(path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|error| format!("Unable to start the Voyager VPN runtime ({error})"))?;
        let input = child.stdin.take().ok_or("Missing VPN runtime input")?;
        let output = child.stdout.take().ok_or("Missing VPN runtime output")?;
        let replies = Replies::default();
        let reader_replies = replies.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                let Ok(reply) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                let Some(id) = reply["id"].as_u64() else {
                    continue;
                };
                let Ok(mut replies) = reader_replies.lock() else {
                    return;
                };
                let Some(sender) = replies.remove(&id) else {
                    continue;
                };
                let result = match reply["error"].as_str() {
                    Some(error) => Err(error.to_owned()),
                    None => Ok(reply["result"].clone()),
                };
                let _ = sender.send(result);
            }
            if let Ok(mut replies) = reader_replies.lock() {
                replies.clear();
            }
        });
        Ok(Self {
            child,
            input,
            next_id: 0,
            replies,
        })
    }

    fn send(
        &mut self,
        method: &'static str,
        arguments: &Value,
    ) -> Result<(u64, mpsc::Receiver<Result<Value, String>>), String> {
        self.next_id += 1;
        let id = self.next_id;
        let (sender, receiver) = mpsc::sync_channel(1);
        self.replies
            .lock()
            .map_err(|error| error.to_string())?
            .insert(id, sender);
        let request = json!({"id": id, "method": method, "arguments": arguments});
        if let Err(error) = writeln!(self.input, "{request}") {
            self.replies
                .lock()
                .map_err(|error| error.to_string())?
                .remove(&id);
            return Err(error.to_string());
        }
        Ok((id, receiver))
    }
}

#[cfg(target_os = "macos")]
impl Drop for Bridge {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Vpn {
    pub fn stop_on_exit(&self) {
        #[cfg(target_os = "macos")]
        if let Ok(mut bridge) = self.bridge.lock() {
            *bridge = None;
        }
    }

    #[cfg(target_os = "macos")]
    fn request(&self, method: &'static str, arguments: Value) -> Result<Value, String> {
        let (id, receiver, replies) = {
            let mut guard = self.bridge.lock().map_err(|error| error.to_string())?;
            if let Some(bridge) = guard.as_mut() {
                if bridge
                    .child
                    .try_wait()
                    .map_err(|error| error.to_string())?
                    .is_some()
                {
                    *guard = None;
                }
            }
            if guard.is_none() {
                if method == "stop" {
                    return Ok(Value::Null);
                }
                if method == "status" {
                    return Ok(json!({"status": "disconnected"}));
                }
                *guard = Some(Bridge::spawn()?);
            }
            let bridge = guard.as_mut().expect("VPN runtime was started");
            let (id, receiver) = bridge.send(method, &arguments)?;
            (id, receiver, bridge.replies.clone())
        };
        let timeout = Duration::from_secs(if method == "start" { 150 } else { 8 });
        match receiver.recv_timeout(timeout) {
            Ok(result) => result,
            Err(_) => {
                if let Ok(mut replies) = replies.lock() {
                    replies.remove(&id);
                }
                Err("Voyager VPN runtime did not respond".into())
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    local_port: u16,
    server_port: u16,
    peer_public_key: String,
    server_addr: String,
    server_ip: std::net::Ipv4Addr,
    client_ip: std::net::Ipv4Addr,
    lan_port: u16,
    direct_candidates: Vec<Candidate>,
    netcheck_host: Option<String>,
    netcheck_port: Option<u16>,
    netcheck_alt_port: Option<u16>,
    subnet: Option<String>,
    dns: Vec<std::net::IpAddr>,
    internal_routes: Vec<String>,
    mtu: Option<u16>,
}

#[derive(Deserialize, serde::Serialize)]
struct Candidate {
    addr: std::net::IpAddr,
    port: u16,
    #[serde(default)]
    scope: String,
    #[serde(default)]
    priority: i64,
    #[serde(default)]
    source: String,
}

impl Config {
    fn into_value(self) -> Result<Value, String> {
        let valid_endpoint = |addr: &str| {
            !addr.is_empty()
                && addr.len() <= 254
                && addr
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b".-:".contains(&byte))
        };
        let valid_route = |route: &str| {
            route.split_once('/').is_some_and(|(address, length)| {
                let Ok(address) = address.parse::<std::net::IpAddr>() else {
                    return false;
                };
                let bits = if address.is_ipv4() { 32 } else { 128 };
                length.parse::<u8>().is_ok_and(|length| length <= bits)
            })
        };
        if self.local_port == 0
            || self.server_port == 0
            || self.lan_port == 0
            || self.client_ip == self.server_ip
            || self.dns.len() > 8
            || self
                .subnet
                .as_deref()
                .is_some_and(|subnet| !valid_route(subnet))
            || self.internal_routes.len() > 64
            || self.internal_routes.iter().any(|route| !valid_route(route))
            || self.mtu.is_some_and(|mtu| !(576..=9000).contains(&mtu))
            || !valid_endpoint(&self.server_addr)
            || self
                .netcheck_host
                .as_ref()
                .is_some_and(|host| !valid_endpoint(host))
            || self.direct_candidates.len() > 32
            || self
                .direct_candidates
                .iter()
                .any(|candidate| candidate.port == 0)
            || self.peer_public_key.len() != 44
            || !self
                .peer_public_key
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"+/=".contains(&byte))
        {
            return Err("Invalid WireGuard configuration".into());
        }
        Ok(json!({
            "localPort": self.local_port,
            "serverPort": self.server_port,
            "peerPublicKey": self.peer_public_key,
            "serverAddr": self.server_addr,
            "serverIp": self.server_ip,
            "clientIp": self.client_ip,
            "lanPort": self.lan_port,
            "directCandidates": self.direct_candidates,
            "netcheckHost": self.netcheck_host,
            "netcheckPort": self.netcheck_port,
            "netcheckAltPort": self.netcheck_alt_port,
            "keepaliveSecs": 25,
            "subnet": self.subnet.unwrap_or_else(|| "10.13.37.0/24".into()),
            "dns": self.dns,
            "dnsMatchDomains": [],
            "internalRoutes": self.internal_routes,
            "mtu": self.mtu.unwrap_or(1280),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_config_includes_required_ios_tunnel_fields() {
        let lan = json!({
            "addr": "192.168.1.20", "port": 51820, "scope": "lan", "priority": 250,
            "source": "local_interface:en0",
        });
        let config: Config = serde_json::from_value(json!({
            "localPort": 25000, "serverPort": 51820, "peerPublicKey": "A".repeat(44),
            "serverAddr": "192.168.1.20", "serverIp": "10.13.37.1", "clientIp": "10.13.37.2",
            "lanPort": 9527, "directCandidates": [lan, {"addr": "192.168.1.21", "port": 51820}],
            "dns": ["10.13.37.1"], "internalRoutes": [],
        }))
        .unwrap();
        let native = config.into_value().unwrap();
        assert_eq!(native["dnsMatchDomains"], json!([]));
        assert_eq!(native["directCandidates"][0], lan);
        assert_eq!(native["directCandidates"][1]["priority"], 0);
    }
}

#[cfg(mobile)]
pub struct MobileVpn(tauri::plugin::PluginHandle<tauri::Wry>);

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_voyager_vpn);

#[cfg(mobile)]
pub fn register_mobile() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("voyager-vpn")
        .setup(|app, api| {
            #[cfg(target_os = "ios")]
            let plugin = api.register_ios_plugin(init_plugin_voyager_vpn)?;
            #[cfg(target_os = "android")]
            let plugin =
                api.register_android_plugin("dev.icyou.blackhole.voyager", "VoyagerVpnPlugin")?;
            app.manage(MobileVpn(plugin));
            Ok(())
        })
        .build()
}

#[cfg(mobile)]
pub async fn copy_terminal_text(app: &AppHandle, text: String) -> Result<(), String> {
    if !is_voyager(app) {
        return Err("This operation requires Voyager".into());
    }
    app.state::<MobileVpn>()
        .0
        .run_mobile_plugin_async("copyTerminalText", json!({ "text": text }))
        .await
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "android")]
pub fn sync_android_appearance(app: &AppHandle, dark: bool) -> Result<(), String> {
    app.state::<MobileVpn>()
        .0
        .run_mobile_plugin("systemAppearance", json!({ "dark": dark }))
        .map_err(|error| error.to_string())
}

async fn request(app: AppHandle, method: &'static str, arguments: Value) -> Result<Value, String> {
    if !is_voyager(&app) {
        return Err("This operation requires Voyager".into());
    }
    #[cfg(target_os = "macos")]
    {
        return tauri::async_runtime::spawn_blocking(move || {
            app.state::<Vpn>().request(method, arguments)
        })
        .await
        .map_err(|error| error.to_string())?;
    }
    #[cfg(mobile)]
    {
        return tauri::async_runtime::spawn_blocking(move || {
            app.state::<MobileVpn>()
                .0
                .run_mobile_plugin(method, arguments)
                .map_err(|error| error.to_string())
        })
        .await
        .map_err(|error| error.to_string())?;
    }
    #[cfg(not(any(target_os = "macos", mobile)))]
    {
        let _ = (method, arguments);
        Err("WireGuard integration is unavailable on this platform".into())
    }
}

#[tauri::command]
pub fn voyager_vpn_supported(app: AppHandle) -> bool {
    is_voyager(&app) && cfg!(any(target_os = "macos", mobile))
}

#[tauri::command]
pub async fn voyager_set_live_activity(app: AppHandle, connected: bool) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    request(app, "setLiveActivity", json!({"connected": connected})).await?;
    #[cfg(not(target_os = "ios"))]
    let _ = (app, connected);
    Ok(())
}

#[tauri::command]
pub async fn voyager_vpn_prepare(app: AppHandle) -> Result<Value, String> {
    request(app, "prepare", Value::Null).await
}

#[tauri::command]
pub async fn voyager_vpn_start(app: AppHandle, config: Config) -> Result<Value, String> {
    request(app, "start", config.into_value()?).await
}

#[tauri::command]
pub async fn voyager_vpn_status(app: AppHandle) -> Result<Value, String> {
    request(app, "status", Value::Null).await
}

#[tauri::command]
pub async fn voyager_vpn_stop(app: AppHandle) -> Result<Value, String> {
    request(app, "stop", Value::Null).await
}
