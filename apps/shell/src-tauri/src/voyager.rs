use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fs, path::Path};
use tauri::{AppHandle, Manager, Url};

#[derive(Default)]
pub struct Voyager(std::sync::Mutex<()>);

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneConnection {
    mode: String,
    lan_address: String,
    relay_address: String,
    code: String,
    device_name: String,
    paused: bool,
}

fn phone_settings_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    guard(app)?;
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("phone-connection.json"))
}

#[tauri::command]
pub fn voyager_load_phone_connection(app: AppHandle) -> Result<Option<PhoneConnection>, String> {
    match fs::read(phone_settings_path(&app)?) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn voyager_save_phone_connection(
    app: AppHandle,
    settings: PhoneConnection,
) -> Result<(), String> {
    let path = phone_settings_path(&app)?;
    if !matches!(settings.mode.as_str(), "relay" | "lan") {
        return Err("Invalid connection mode".into());
    }
    relay_origin(&settings.relay_address)?;
    relay_origin(&settings.lan_address)?;
    let dir = path.parent().ok_or("Missing Voyager settings directory")?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let file = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    serde_json::to_writer(file.as_file(), &settings).map_err(|e| e.to_string())?;
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    file.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn is_voyager(app: &AppHandle) -> bool {
    app.config().identifier == "dev.icyou.blackhole.voyager"
        || (cfg!(target_os = "linux") && app.config().identifier == "dev.icyou.voyager")
}

fn guard(app: &AppHandle) -> Result<(), String> {
    if !is_voyager(app) {
        return Err("This operation requires Voyager".into());
    }
    Ok(())
}

fn relay_origin(relay: &str) -> Result<String, String> {
    let url = Url::parse(relay).map_err(|_| "Invalid Wormhole address")?;
    if !matches!(url.scheme(), "ws" | "wss")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Invalid Wormhole address".into());
    }
    Ok(url.origin().ascii_serialization())
}

fn identity(path: &Path) -> Result<Value, String> {
    match fs::read(path) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|_| "Voyager identity store is invalid".into())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub async fn voyager_load_relay_credentials(
    app: AppHandle,
    relay: String,
    session: String,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || load_relay_credentials(app, &relay, &session))
        .await
        .map_err(|error| error.to_string())?
}

fn load_relay_credentials(app: AppHandle, relay: &str, session: &str) -> Result<Value, String> {
    guard(&app)?;
    let origin = relay_origin(relay)?;
    let store = app.state::<Voyager>();
    let _lock = store.0.lock().map_err(|error| error.to_string())?;
    let path = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("tauri-identity.json");
    let data = identity(&path)?;
    let saved = &data[&origin]["sessions"][session];
    Ok(json!({
        "deviceKey": saved["deviceKey"].as_str(),
        "relayCredential": saved["relayCredential"].as_str(),
        "publicKey": saved["publicKey"].as_str(),
    }))
}

#[tauri::command]
pub fn voyager_save_relay_credentials(
    app: AppHandle,
    relay: &str,
    device_key: Option<&str>,
    session: &str,
    relay_credential: Option<&str>,
) -> Result<(), String> {
    guard(&app)?;
    let origin = relay_origin(relay)?;
    if device_key.is_some_and(|key| !valid_device_key(key))
        || relay_credential.is_some_and(|credential| !valid_relay_credential(credential))
        || !valid_device_key(session)
    {
        return Err("Invalid relay credentials".into());
    }
    update_relay_credentials(&app, &origin, device_key, session, relay_credential)
}

fn valid_device_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 512 && !key.chars().any(char::is_control)
}

fn valid_relay_credential(credential: &str) -> bool {
    !credential.is_empty() && credential.len() <= 4096 && !credential.chars().any(char::is_control)
}

fn update_relay_credentials(
    app: &AppHandle,
    origin: &str,
    device_key: Option<&str>,
    session: &str,
    relay_credential: Option<&str>,
) -> Result<(), String> {
    let store = app.state::<Voyager>();
    let _lock = store.0.lock().map_err(|error| error.to_string())?;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    let path = dir.join("tauri-identity.json");
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&dir).map_err(|error| error.to_string())?;
    let mut data = identity(&path)?;
    let map = data
        .as_object_mut()
        .ok_or("Voyager identity store is invalid")?;
    let current = map.entry(origin.to_owned()).or_insert(Value::Null);
    if !current.is_object() {
        *current = json!({});
    }
    let saved = &mut current["sessions"][session];
    let mut credentials = json!({
        "deviceKey": device_key.or_else(|| saved["deviceKey"].as_str()),
        "publicKey": saved["publicKey"].as_str(),
    });
    if let Some(credential) = relay_credential.or_else(|| saved["relayCredential"].as_str()) {
        credentials["relayCredential"] = credential.into();
    }
    if &credentials == saved {
        return Ok(());
    }
    *saved = credentials;
    let file = tempfile::NamedTempFile::new_in(&dir).map_err(|error| error.to_string())?;
    serde_json::to_writer(file.as_file(), &data).map_err(|error| error.to_string())?;
    file.as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    file.persist(path).map_err(|error| error.to_string())?;
    Ok(())
}
