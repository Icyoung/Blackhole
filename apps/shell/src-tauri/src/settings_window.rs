use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

pub(crate) const SETTINGS: &str = "settings-window";
const CHANGED: &str = "settings-window-changed";
#[cfg(desktop)]
const OPENED: &str = "settings-window-opened";

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SettingsPage {
    Network,
    Connection,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
pub struct SettingsRequest {
    page: Option<SettingsPage>,
    #[serde(default)]
    connected: bool,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SettingsChange {
    Appearance { appearance: Value },
    ThemePreview { theme: String },
    Closed,
    Saved,
    Restart,
    Connect { profile: Value },
    OpenFolder { path: String },
}

#[cfg(desktop)]
fn show(app: &AppHandle, request: SettingsRequest) -> tauri::Result<()> {
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    if let Some(window) = app.get_webview_window(SETTINGS) {
        window.show()?;
        window.emit(OPENED, request)?;
        window.set_focus()?;
        return Ok(());
    }
    let title = if crate::host::is_horizon(app) {
        "Horizon Settings"
    } else {
        "Voyager Settings"
    };
    let initial = serde_json::json!(request);
    let builder = WebviewWindowBuilder::new(app, SETTINGS, WebviewUrl::App("index.html".into()))
        .title(title)
        .inner_size(760.0, 620.0)
        .min_inner_size(510.0, 420.0)
        .center()
        .initialization_script(format!("window.__BLACKHOLE_SETTINGS_WINDOW = {initial};"));
    // A titled NSWindow clips the whole webview to the system window corners.
    #[cfg(target_os = "macos")]
    let builder = builder
        .decorations(true)
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);
    #[cfg(not(target_os = "macos"))]
    let builder = builder.decorations(false);
    let window = builder.build()?;
    #[cfg(target_os = "macos")]
    crate::host::align_window_buttons(&window);
    let handle = app.clone();
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            let _ = handle.emit_to("main", CHANGED, SettingsChange::Closed);
        }
    });
    window.set_focus()
}

#[tauri::command]
pub fn open_settings_window(
    app: AppHandle,
    request: Option<SettingsRequest>,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        let handle = app.clone();
        app.run_on_main_thread(move || {
            if let Err(error) = show(&handle, request.unwrap_or_default()) {
                eprintln!("Unable to open settings: {error}");
            }
        })
        .map_err(|error| error.to_string())
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, request);
        Err("Settings require a desktop window".into())
    }
}

#[tauri::command]
pub fn close_settings_window(window: WebviewWindow) -> Result<(), String> {
    if window.label() != SETTINGS {
        return Err("This operation requires the settings window".into());
    }
    window.close().map_err(|error| error.to_string())
}

#[tauri::command]
pub fn settings_window_changed(
    window: WebviewWindow,
    update: SettingsChange,
) -> Result<(), String> {
    if window.label() != SETTINGS {
        return Err("This operation requires the settings window".into());
    }
    window
        .app_handle()
        .emit_to("main", CHANGED, update)
        .map_err(|error| error.to_string())
}
