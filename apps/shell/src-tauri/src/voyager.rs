use serde_json::{json, Value};
use std::{fs, path::Path};
use tauri::{AppHandle, Manager, Url};

#[derive(Default)]
pub struct Voyager(std::sync::Mutex<()>);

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
    session: Option<String>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || load_relay_credentials(app, &relay, session.as_deref()))
        .await
        .map_err(|error| error.to_string())?
}

fn load_relay_credentials(app: AppHandle, relay: &str, session: Option<&str>) -> Result<Value, String> {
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
    let origin = &data[&origin];
    let saved = match session {
        Some(session) => &origin["sessions"][session],
        None => origin,
    };
    Ok(json!({
        "deviceKey": saved.as_str().or_else(|| saved["deviceKey"].as_str()),
        "token": saved["token"].as_str(),
        "relayCredential": saved["relayCredential"].as_str(),
        "publicKey": saved["publicKey"].as_str(),
    }))
}

#[tauri::command]
pub fn voyager_save_relay_credentials(
    app: AppHandle,
    relay: &str,
    device_key: Option<&str>,
    token: Option<&str>,
    session: Option<&str>,
    relay_credential: Option<&str>,
) -> Result<(), String> {
    guard(&app)?;
    let origin = relay_origin(relay)?;
    if device_key.is_some_and(|key| !valid_device_key(key))
        || token.is_some_and(|token| !valid_token(token))
        || relay_credential.is_some_and(|token| !valid_token(token))
        || session.is_some_and(|session| !valid_device_key(session))
    {
        return Err("Invalid relay credentials".into());
    }
    update_relay_credentials(&app, &origin, device_key, token, session, relay_credential)
}

fn valid_device_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 512 && !key.chars().any(char::is_control)
}

fn valid_token(token: &str) -> bool {
    token.len() <= 4096 && !token.chars().any(char::is_control)
}

fn update_relay_credentials(
    app: &AppHandle,
    origin: &str,
    device_key: Option<&str>,
    token: Option<&str>,
    session: Option<&str>,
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
    let mut current = map.remove(origin).unwrap_or(Value::Null);
    if session.is_some() && !current.is_object() {
        current = json!({"deviceKey": current.as_str()});
    }
    let saved = match session {
        Some(session) => &mut current["sessions"][session],
        None => &mut current,
    };
    let saved_key = saved.as_str().or_else(|| saved["deviceKey"].as_str());
    let saved_token = saved["token"].as_str();
    let mut credentials = json!({
        "deviceKey": device_key.or(saved_key),
        "token": token.or(saved_token),
        "publicKey": saved["publicKey"].as_str(),
    });
    if let Some(credential) = relay_credential.or_else(|| saved["relayCredential"].as_str()) {
        credentials["relayCredential"] = credential.into();
    }
    if session.is_none() && !saved["sessions"].is_null() {
        credentials["sessions"] = saved["sessions"].clone();
    }
    if &credentials == saved {
        return Ok(());
    }
    *saved = credentials;
    map.insert(origin.to_owned(), current);
    let file = tempfile::NamedTempFile::new_in(&dir).map_err(|error| error.to_string())?;
    serde_json::to_writer(file.as_file(), &data).map_err(|error| error.to_string())?;
    file.as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    file.persist(path).map_err(|error| error.to_string())?;
    Ok(())
}
