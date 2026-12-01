use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream, UdpSocket},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

const DEFAULT_RELAY: &str = "wss://wormhole.blackhole-ai.com/ws";
const TIMEOUT: Duration = Duration::from_millis(800);

fn is_official_relay(address: &str) -> bool {
    tauri::Url::parse(address).is_ok_and(|url| {
        url.scheme() == "wss"
            && url.host_str() == Some("wormhole.blackhole-ai.com")
            && url.port_or_known_default() == Some(443)
            && matches!(url.path(), "/" | "/ws")
    })
}

#[derive(Default)]
pub struct Host(Mutex<HostState>);

#[derive(Default)]
struct HostState {
    port: Option<u16>,
    owned_pid: Option<u32>,
}

#[derive(Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Settings {
    host_name: String,
    lan_enabled: bool,
    lan_port: u16,
    wormhole_enabled: bool,
    wormhole_base_url: String,
    #[serde(skip_serializing)]
    wormhole_token: Option<String>,
    #[serde(skip_serializing)]
    custom_session_enabled: bool,
    #[serde(skip_serializing)]
    custom_session_id: String,
    vpn_enabled: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            host_name: String::new(),
            lan_enabled: true,
            lan_port: 9527,
            wormhole_enabled: true,
            wormhole_base_url: nonempty(std::env::var("WORMHOLE_URL").ok().as_deref())
                .unwrap_or_else(|| DEFAULT_RELAY.into()),
            wormhole_token: None,
            custom_session_enabled: false,
            custom_session_id: String::new(),
            vpn_enabled: true,
        }
    }
}

fn nonempty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

pub fn is_horizon(app: &AppHandle) -> bool {
    app.config().identifier == "dev.icyou.blackhole.horizon"
        || (cfg!(target_os = "linux") && app.config().identifier == "com.example.horizon")
}

fn role(app: &AppHandle) -> Result<(), String> {
    if is_horizon(app) {
        Ok(())
    } else {
        Err("This operation requires Horizon".into())
    }
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .home_dir()
        .map(|home| home.join(".blackhole/horizon"))
        .map_err(|error| error.to_string())
}

fn document(dir: &Path) -> Result<Value, String> {
    match fs::read(dir.join("settings.json")) {
        Ok(bytes) => {
            let decoded: Value =
                serde_json::from_slice(&bytes).map_err(|_| "Horizon settings are invalid")?;
            if !decoded.is_object()
                || decoded
                    .get("settings")
                    .is_some_and(|settings| !settings.is_object())
            {
                return Err("Horizon settings are invalid".into());
            }
            Ok(decoded)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(json!({"version": 2, "devices": [], "settings": {}}))
        }
        Err(error) => Err(error.to_string()),
    }
}

fn settings_from(document: &Value) -> Result<Settings, String> {
    let mut settings: Settings = serde_json::from_value(
        document
            .get("settings")
            .cloned()
            .unwrap_or_else(|| json!({})),
    )
    .map_err(|_| "Horizon settings are invalid")?;
    if settings.lan_port == 0 {
        return Err("Horizon LAN port must be between 1 and 65535".into());
    }
    if settings.wormhole_base_url.trim().is_empty() {
        settings.wormhole_base_url = Settings::default().wormhole_base_url;
    }
    Ok(settings)
}

fn create_dir(dir: &Path) -> Result<(), String> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir).map_err(|error| error.to_string())
}

fn address(port: u16) -> SocketAddr {
    (Ipv4Addr::LOCALHOST, port).into()
}

fn request(port: u16, method: &str, path: &str, body: Option<&Value>) -> Result<Value, String> {
    let mut stream = TcpStream::connect_timeout(&address(port), TIMEOUT)
        .map_err(|_| "Horizon daemon is unavailable")?;
    stream
        .set_read_timeout(Some(TIMEOUT))
        .map_err(|error| error.to_string())?;
    stream
        .set_write_timeout(Some(TIMEOUT))
        .map_err(|error| error.to_string())?;
    let body = body.map(Value::to_string).unwrap_or_default();
    write!(
        stream,
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    ).map_err(|_| "Horizon daemon is unavailable")?;

    let mut response = Vec::new();
    stream
        .take(256 * 1024)
        .read_to_end(&mut response)
        .map_err(|_| "Horizon daemon did not respond")?;
    let split = response
        .windows(4)
        .position(|bytes| bytes == b"\r\n\r\n")
        .ok_or("Invalid Horizon daemon response")?;
    let header =
        std::str::from_utf8(&response[..split]).map_err(|_| "Invalid Horizon daemon response")?;
    let code = header
        .lines()
        .next()
        .and_then(|line| line.split_ascii_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or("Invalid Horizon daemon response")?;
    if !(200..300).contains(&code) {
        return Err(format!("Horizon daemon returned HTTP {code}"));
    }
    let body = &response[split + 4..];
    if header
        .lines()
        .any(|line| line.eq_ignore_ascii_case("content-type: application/json"))
    {
        serde_json::from_slice(body).map_err(|_| "Invalid Horizon daemon data".into())
    } else {
        Ok(Value::Null)
    }
}

fn pid_file(dir: &Path) -> Option<u32> {
    fs::read_to_string(dir.join("daemon.pid"))
        .ok()?
        .trim()
        .parse()
        .ok()
}

fn daemon_status(dir: &Path, port: u16) -> Option<Value> {
    let status = request(port, "GET", "/status", None).ok()?;
    let pid = pid_file(dir)?;
    if status
        .get("pid")
        .is_some_and(|reported| reported.as_u64() != Some(u64::from(pid)))
        || status["lan"]["port"].as_u64() != Some(u64::from(port))
        || !status["hostName"].is_string()
        || !status["sessions"].is_number()
    {
        return None;
    }
    Some(status)
}

#[derive(Deserialize, Serialize)]
struct Runtime {
    pid: u32,
    port: u16,
}

fn retain_runtime(dir: &Path, runtime: &Runtime) -> Result<(), String> {
    let file = tempfile::NamedTempFile::new_in(dir).map_err(|error| error.to_string())?;
    serde_json::to_writer(file.as_file(), runtime).map_err(|error| error.to_string())?;
    file.persist(dir.join("tauri-daemon.json"))
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn recorded_runtime(dir: &Path) -> Option<Runtime> {
    let bytes = fs::read(dir.join("tauri-daemon.json")).ok()?;
    let runtime: Runtime = serde_json::from_slice(&bytes).ok()?;
    if pid_file(dir) == Some(runtime.pid) && daemon_status(dir, runtime.port).is_some() {
        Some(runtime)
    } else {
        None
    }
}

fn daemon_command(dir: &Path, settings: &Settings) -> Result<Command, String> {
    let mut binary = std::env::current_exe().map_err(|error| error.to_string())?;
    binary.set_file_name(format!("horizon-daemon{}", std::env::consts::EXE_SUFFIX));
    if !binary.is_file() {
        return Err("The bundled Horizon daemon is missing".into());
    }
    let mut command = Command::new(binary);
    let bind = if settings.lan_enabled {
        "0.0.0.0"
    } else {
        "127.0.0.1"
    };
    command.args(["--bind", bind, "--port", &settings.lan_port.to_string()]);
    if let Some(name) = nonempty(Some(&settings.host_name)) {
        command.args(["--host-name", &name]);
    }
    if settings.vpn_enabled {
        command.arg("--vpn");
    }
    let mut log = fs::OpenOptions::new();
    log.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        log.mode(0o600);
    }
    let log = log
        .open(dir.join("daemon.log"))
        .map_err(|error| error.to_string())?;
    command
        .stdin(Stdio::null())
        .stderr(log.try_clone().map_err(|error| error.to_string())?)
        .stdout(log);
    command
        .env_remove("WORMHOLE_URL")
        .env_remove("WORMHOLE_TOKEN");
    if settings.wormhole_enabled {
        command.env("WORMHOLE_URL", &settings.wormhole_base_url);
        if !is_official_relay(&settings.wormhole_base_url) {
            let token = nonempty(settings.wormhole_token.as_deref()).or_else(|| {
                if settings.wormhole_base_url == Settings::default().wormhole_base_url {
                    nonempty(std::env::var("WORMHOLE_TOKEN").ok().as_deref())
                } else {
                    None
                }
            });
            if let Some(token) = token {
                command.env("WORMHOLE_TOKEN", token);
            }
        }
        if settings.custom_session_enabled {
            if let Some(id) = nonempty(Some(&settings.custom_session_id)) {
                command.args(["--wormhole-session", &id]);
            }
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    Ok(command)
}

fn start_daemon(app: &AppHandle) -> Result<String, String> {
    let state = app.state::<Host>();
    let mut active = state.0.lock().map_err(|error| error.to_string())?;
    let dir = data_dir(app)?;
    let saved = document(&dir)?;
    if saved["settings"]["appMode"] == "client" {
        return Err("Horizon is configured as a client".into());
    }
    let settings = settings_from(&saved)?;
    create_dir(&dir)?;
    // Multiple app windows or processes can start before the daemon binds its TCP port.
    let startup = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(dir.join("tauri-startup.lock"))
        .map_err(|error| error.to_string())?;
    startup.lock().map_err(|error| error.to_string())?;
    let recorded = recorded_runtime(&dir);
    let port = active
        .port
        .filter(|port| daemon_status(&dir, *port).is_some())
        .or_else(|| recorded.as_ref().map(|runtime| runtime.port))
        .unwrap_or(settings.lan_port);
    let endpoint = format!("ws://127.0.0.1:{port}/ws");
    if daemon_status(&dir, port).is_some() {
        active.port = Some(port);
        if let Some(runtime) = recorded.filter(|runtime| runtime.port == port) {
            active.owned_pid = Some(runtime.pid);
        }
        return Ok(endpoint);
    }
    active.port = None;
    active.owned_pid = None;

    if TcpStream::connect_timeout(&address(port), Duration::from_millis(150)).is_ok() {
        return Err(format!("Port {port} is already in use"));
    }

    #[cfg(target_os = "macos")]
    if settings.vpn_enabled && !helper_is_listening(&dir) {
        let _ = unsafe { horizon_helper_register(1) };
    }

    let mut child = daemon_command(&dir, &settings)?
        .spawn()
        .map_err(|error| format!("Unable to start Horizon daemon ({error})"))?;
    let spawned_pid = child.id();
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut exit = None;
    while Instant::now() < deadline {
        if daemon_status(&dir, port).is_some() {
            active.port = Some(port);
            if pid_file(&dir) == Some(spawned_pid) {
                active.owned_pid = Some(spawned_pid);
                let _ = retain_runtime(
                    &dir,
                    &Runtime {
                        pid: spawned_pid,
                        port,
                    },
                );
            }
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            return Ok(endpoint);
        }
        exit = child.try_wait().map_err(|error| error.to_string())?;
        if exit.is_some_and(|status| !status.success()) {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }

    if let Some(status) = exit {
        return Err(format!("Horizon daemon exited ({status}). See daemon.log"));
    }
    let _ = child.kill();
    let _ = child.wait();
    Err("Horizon daemon startup timed out. See daemon.log".into())
}

#[tauri::command]
pub async fn host_endpoint(app: AppHandle) -> Result<String, String> {
    role(&app)?;
    tauri::async_runtime::spawn_blocking(move || start_daemon(&app))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn host_client_profile(app: AppHandle) -> Result<Option<Value>, String> {
    role(&app)?;
    let document = document(&data_dir(&app)?)?;
    let settings = &document["settings"];
    if settings["appMode"] != "client" {
        return Ok(None);
    }
    let remote = settings["clientConnectionType"] == "remote";
    Ok(Some(json!({
        "mode": if remote { "relay" } else { "lan" },
        "address": settings[if remote { "clientRemoteServer" } else { "clientLanUrl" }],
        "code": settings["clientRemoteSession"],
        "token": settings["clientRemoteToken"],
        "deviceName": settings["hostName"],
        "deviceType": "desktop",
    })))
}

#[tauri::command]
pub async fn host_restart(app: AppHandle) -> Result<String, String> {
    role(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let dir = data_dir(&app)?;
        {
            let state = app.state::<Host>();
            let mut active = state.0.lock().map_err(|error| error.to_string())?;
            let runtime =
                recorded_runtime(&dir).ok_or("Horizon can restart only a daemon it started")?;
            request(runtime.port, "POST", "/shutdown", None)?;
            let deadline = Instant::now() + Duration::from_secs(10);
            while pid_file(&dir) == Some(runtime.pid) {
                if Instant::now() >= deadline {
                    return Err("Horizon daemon did not stop. See daemon.log".into());
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            active.port = None;
            active.owned_pid = None;
        }
        start_daemon(&app)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn host_settings(app: AppHandle) -> Result<Value, String> {
    role(&app)?;
    let document = document(&data_dir(&app)?)?;
    serde_json::to_value(settings_from(&document)?).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn host_save_settings(app: AppHandle, settings: Value) -> Result<bool, String> {
    role(&app)?;
    let state = app.state::<Host>();
    let _lock = state.0.lock().map_err(|error| error.to_string())?;
    let dir = data_dir(&app)?;
    let mut document = document(&dir)?;
    let new = settings.as_object().ok_or("Invalid Horizon settings")?;
    if new.get("wormholeBaseUrl").is_some_and(|url| url != &document["settings"]["wormholeBaseUrl"])
        && new.get("wormholeToken").is_none_or(Value::is_null)
    {
        document["settings"]["wormholeToken"] = Value::Null;
    }
    let mut changed = false;
    for key in [
        "hostName",
        "lanEnabled",
        "lanPort",
        "wormholeEnabled",
        "wormholeBaseUrl",
        "wormholeToken",
        "vpnEnabled",
    ] {
        let Some(value) = new.get(key).filter(|value| !value.is_null()) else {
            continue;
        };
        if document["settings"][key] != *value {
            document["settings"][key] = value.clone();
            changed = true;
        }
    }
    if !changed {
        return Ok(false);
    }
    let parsed = settings_from(&document)?;
    let url =
        tauri::Url::parse(&parsed.wormhole_base_url).map_err(|_| "Invalid Wormhole address")?;
    if !matches!(url.scheme(), "ws" | "wss")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Invalid Wormhole address".into());
    }
    create_dir(&dir)?;
    let mut file = tempfile::NamedTempFile::new_in(&dir).map_err(|error| error.to_string())?;
    serde_json::to_writer_pretty(file.as_file_mut(), &document)
        .map_err(|error| error.to_string())?;
    file.as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    file.persist(dir.join("settings.json"))
        .map_err(|error| error.to_string())?;
    Ok(true)
}

async fn call(
    app: AppHandle,
    method: &'static str,
    path: &'static str,
    body: Option<Value>,
) -> Result<Value, String> {
    role(&app)?;
    let port = app
        .state::<Host>()
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .port
        .ok_or("Horizon daemon is unavailable")?;
    tauri::async_runtime::spawn_blocking(move || {
        let dir = data_dir(&app)?;
        daemon_status(&dir, port).ok_or("Horizon daemon is unavailable")?;
        request(port, method, path, body.as_ref())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn host_status(app: AppHandle) -> Result<Value, String> {
    let mut status = call(app.clone(), "GET", "/status", None).await?;
    // The daemon may have been started by an older app with credentials in its URL.
    status["wormhole"].as_object_mut().map(|value| {
        value.remove("url");
        value.remove("lastError");
    });
    if let Some(lan) = status["lan"].as_object_mut() {
        let bind = lan
            .get("bind")
            .and_then(Value::as_str)
            .and_then(|address| address.parse::<Ipv4Addr>().ok())
            .unwrap_or(Ipv4Addr::LOCALHOST);
        let address = if bind.is_unspecified() {
            local_route_address().unwrap_or(Ipv4Addr::LOCALHOST)
        } else {
            bind
        };
        if let Some(port) = lan.get("port").and_then(Value::as_u64) {
            lan.insert(
                "connectionAddress".into(),
                json!(format!("ws://{address}:{port}/ws")),
            );
        }
    }
    let owned = app
        .state::<Host>()
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .owned_pid;
    status["tauriManaged"] =
        json!(owned.is_some() && status["pid"].as_u64() == owned.map(u64::from));
    Ok(status)
}

fn local_route_address() -> Option<Ipv4Addr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    // Selecting a route for an unconnected IPv4 socket does not send traffic.
    socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    match socket.local_addr().ok()? {
        SocketAddr::V4(address) => Some(*address.ip()),
        SocketAddr::V6(_) => None,
    }
}

#[tauri::command]
pub async fn host_pending_pairing(app: AppHandle) -> Result<Value, String> {
    let pending = call(app, "GET", "/pairing/pending", None).await?["pending"].clone();
    Ok(if pending.is_null() {
        Value::Null
    } else {
        json!({"deviceName": pending["deviceName"], "requestId": pending["requestId"]})
    })
}

#[tauri::command]
pub async fn host_decide_pairing(
    app: AppHandle,
    approve: bool,
    remember: bool,
    request_id: Option<String>,
) -> Result<(), String> {
    let path = if approve {
        "/pairing/approve"
    } else {
        "/pairing/reject"
    };
    call(
        app,
        "POST",
        path,
        Some(json!({"remember": remember, "requestId": request_id})),
    )
    .await
    .map(|_| ())
}

fn device_id(key: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(key))
}

#[tauri::command]
pub async fn host_paired_devices(app: AppHandle) -> Result<Vec<Value>, String> {
    let data = call(app, "GET", "/paired-devices", None).await?;
    Ok(data["devices"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|device| {
            let key = device["deviceKey"].as_str()?;
            Some(json!({"id": device_id(key), "name": device["deviceName"]}))
        })
        .collect())
}

#[tauri::command]
pub async fn host_forget_device(app: AppHandle, id: String) -> Result<(), String> {
    let devices = call(app.clone(), "GET", "/paired-devices", None).await?;
    let key = devices["devices"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|device| device["deviceKey"].as_str())
        .find(|key| device_id(key) == id)
        .ok_or("The paired device no longer exists")?
        .to_owned();
    let state = app.state::<Host>();
    let port = state
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .port
        .ok_or("Horizon daemon is unavailable")?;
    tauri::async_runtime::spawn_blocking(move || {
        let dir = data_dir(&app)?;
        daemon_status(&dir, port).ok_or("Horizon daemon is unavailable")?;
        let mut url = tauri::Url::parse("http://localhost/paired-devices").expect("valid URL");
        url.path_segments_mut().expect("valid URL path").push(&key);
        request(port, "DELETE", url.path(), None).map(|_| ())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn horizon_helper_register(register_if_needed: std::ffi::c_int) -> std::ffi::c_int;
    fn horizon_helper_open_settings();
}

#[cfg(target_os = "macos")]
fn helper_is_listening(dir: &Path) -> bool {
    use std::os::unix::net::UnixStream;
    let socket = std::env::var_os("HORIZON_VPN_HELPER_SOCKET")
        .map(PathBuf::from)
        .unwrap_or_else(|| dir.join("vpn-helper.sock"));
    UnixStream::connect(socket).is_ok()
}

#[tauri::command]
pub fn host_vpn_helper(app: AppHandle, open_settings: bool) -> Result<&'static str, String> {
    role(&app)?;
    #[cfg(target_os = "macos")]
    {
        if helper_is_listening(&data_dir(&app)?) {
            return Ok("running");
        }
        let state = unsafe { horizon_helper_register(0) };
        if state == 2 && open_settings {
            app.run_on_main_thread(|| unsafe { horizon_helper_open_settings() })
                .map_err(|error| error.to_string())?;
        }
        Ok(match state {
            0 => "notRegistered",
            1 => "enabled",
            2 => "requiresApproval",
            -2 => "unavailable",
            _ => "unsupported",
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = open_settings;
        Ok("unsupported")
    }
}

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn horizon_align_window_buttons(window: *mut std::ffi::c_void);
    fn horizon_restore_bookmarks();
    fn horizon_choose_folder(remember: std::ffi::c_int) -> *mut std::ffi::c_char;
    fn horizon_forget_folder(path: *const std::ffi::c_char);
    fn horizon_free_string(path: *mut std::ffi::c_char);
}

#[cfg(target_os = "macos")]
pub fn align_window_buttons(window: &tauri::WebviewWindow) {
    if let Ok(handle) = window.ns_window() {
        unsafe { horizon_align_window_buttons(handle) };
    }
}

#[cfg(desktop)]
pub fn restore_bookmarks() {
    #[cfg(target_os = "macos")]
    unsafe {
        horizon_restore_bookmarks();
    }
}

#[cfg(unix)]
fn bookmarks(dir: &Path) -> Result<Value, String> {
    match fs::read(dir.join("folder_bookmarks.json")) {
        Ok(content) => {
            let value: Value =
                serde_json::from_slice(&content).map_err(|_| "Horizon bookmark file is invalid")?;
            if value["bookmarks"].is_array() {
                Ok(value)
            } else {
                Err("Horizon bookmark file is invalid".into())
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(json!({"version": 1, "bookmarks": []}))
        }
        Err(error) => Err(error.to_string()),
    }
}

#[cfg(unix)]
fn write_bookmarks(dir: &Path, data: &Value) -> Result<(), String> {
    create_dir(dir)?;
    let file = tempfile::NamedTempFile::new_in(dir).map_err(|error| error.to_string())?;
    serde_json::to_writer_pretty(file.as_file(), data).map_err(|error| error.to_string())?;
    file.persist(dir.join("folder_bookmarks.json"))
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(unix)]
fn forget_bookmark(dir: &Path, path: &str) -> Result<(), String> {
    let mut data = bookmarks(dir)?;
    let entries = data["bookmarks"]
        .as_array_mut()
        .expect("validated bookmark list");
    let count = entries.len();
    entries.retain(|entry| entry["path"] != path);
    if entries.len() != count {
        write_bookmarks(dir, &data)?;
    }
    Ok(())
}

#[cfg(all(test, unix))]
#[test]
fn forgetting_folder_removes_only_its_bookmark() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().to_str().unwrap();
    let contents = folder.path().join("keep.txt");
    fs::write(&contents, "keep").unwrap();
    let other = format!("{path}/other");
    write_bookmarks(
        data.path(),
        &json!({"version": 1, "bookmarks": [{"path": path}, {"path": other}]}),
    )
    .unwrap();

    forget_bookmark(data.path(), path).unwrap();

    assert_eq!(
        bookmarks(data.path()).unwrap()["bookmarks"],
        json!([{"path": other}]),
    );
    assert_eq!(fs::read_to_string(contents).unwrap(), "keep");
}

#[tauri::command]
pub fn host_bookmarked_folders(app: AppHandle) -> Result<Vec<String>, String> {
    role(&app)?;
    #[cfg(unix)]
    {
        let book = bookmarks(&data_dir(&app)?)?;
        Ok(book["bookmarks"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|value| value["path"].as_str().map(str::to_owned))
            .collect())
    }
    #[cfg(not(unix))]
    Ok(Vec::new())
}

#[tauri::command]
pub async fn host_choose_folder(
    app: AppHandle,
    remember: Option<bool>,
) -> Result<Option<String>, String> {
    role(&app)?;
    #[cfg(target_os = "macos")]
    {
        let remember = remember.unwrap_or(true);
        let (send, receive) = std::sync::mpsc::sync_channel(1);
        app.run_on_main_thread(move || {
            let path = unsafe { horizon_choose_folder(remember.into()) };
            let selection = if path.is_null() {
                None
            } else {
                let value = unsafe { std::ffi::CStr::from_ptr(path) }
                    .to_str()
                    .ok()
                    .map(str::to_owned);
                unsafe { horizon_free_string(path) };
                value
            };
            let _ = send.send(selection);
        })
        .map_err(|error| error.to_string())?;
        tauri::async_runtime::spawn_blocking(move || {
            let Some(path) = receive.recv().map_err(|error| error.to_string())? else {
                return Ok(None);
            };
            if !remember {
                return Ok(Some(path));
            }
            let state = app.state::<Host>();
            let _lock = state.0.lock().map_err(|error| error.to_string())?;
            let dir = data_dir(&app)?;
            let mut data = bookmarks(&dir)?;
            let entries = data["bookmarks"]
                .as_array_mut()
                .expect("validated bookmark list");
            if !entries.iter().any(|entry| entry["path"] == path) {
                entries.push(json!({"path": path}));
                write_bookmarks(&dir, &data)?;
            }
            Ok(Some(path))
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = remember;
        Err("Folder selection is available on macOS".into())
    }
}

#[tauri::command]
pub async fn host_forget_folder(app: AppHandle, path: String) -> Result<(), String> {
    role(&app)?;
    #[cfg(unix)]
    {
        tauri::async_runtime::spawn_blocking(move || {
            #[cfg(target_os = "macos")]
            let native_path =
                std::ffi::CString::new(path.as_str()).map_err(|error| error.to_string())?;
            {
                let state = app.state::<Host>();
                let _lock = state.0.lock().map_err(|error| error.to_string())?;
                forget_bookmark(&data_dir(&app)?, &path)?;
            }
            #[cfg(target_os = "macos")]
            {
                let (send, receive) = std::sync::mpsc::sync_channel(1);
                app.run_on_main_thread(move || {
                    unsafe { horizon_forget_folder(native_path.as_ptr()) };
                    let _ = send.send(());
                })
                .map_err(|error| error.to_string())?;
                receive.recv().map_err(|error| error.to_string())?;
            }
            Ok(())
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Err("Folder bookmarks are not available on this platform".into())
    }
}

#[tauri::command]
pub async fn host_open_folder_session(
    app: AppHandle,
    path: String,
    group: String,
) -> Result<(), String> {
    role(&app)?;
    #[cfg(unix)]
    {
        use std::io::BufRead;
        use std::os::unix::net::UnixStream;

        if !host_bookmarked_folders(app.clone())?.contains(&path) {
            return Err("Choose a bookmarked folder".into());
        }
        tauri::async_runtime::spawn_blocking(move || {
            let mut stream = UnixStream::connect(data_dir(&app)?.join("daemon.sock"))
                .map_err(|_| "Horizon daemon is unavailable")?;
            stream
                .set_read_timeout(Some(TIMEOUT))
                .map_err(|error| error.to_string())?;
            let request = json!({"v": 1, "type": "create_session", "cwd": path, "group_id": group});
            writeln!(stream, "{request}").map_err(|error| error.to_string())?;
            let mut response = String::new();
            std::io::BufReader::new(stream.take(65536))
                .read_line(&mut response)
                .map_err(|error| error.to_string())?;
            let data: Value =
                serde_json::from_str(&response).map_err(|_| "Invalid daemon response")?;
            if data["ok"] == true {
                Ok(())
            } else {
                Err(data["error"]
                    .as_str()
                    .unwrap_or("Unable to open terminal in the folder")
                    .to_owned())
            }
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(unix))]
    {
        let _ = (path, group);
        Err("Folder sessions are unavailable on this platform".into())
    }
}
