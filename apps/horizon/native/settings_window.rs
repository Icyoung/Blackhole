use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

pub(crate) const SETTINGS: &str = "horizon-settings";

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SettingsPage {
    Network,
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

fn horizon(app: &AppHandle) -> Result<(), String> {
    if crate::host::is_horizon(app) {
        Ok(())
    } else {
        Err("This operation requires Horizon".into())
    }
}

#[cfg(desktop)]
fn show(app: &AppHandle, page: Option<SettingsPage>) -> tauri::Result<()> {
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    if let Some(window) = app.get_webview_window(SETTINGS) {
        window.show()?;
        if let Some(page) = page {
            window.emit("horizon-settings-page", page)?;
        }
        window.set_focus()?;
        return Ok(());
    }
    let builder = WebviewWindowBuilder::new(app, SETTINGS, WebviewUrl::App("index.html".into()))
        .title("Horizon Settings")
        .inner_size(760.0, 620.0)
        .min_inner_size(510.0, 420.0)
        .center()
        .initialization_script("window.__BLACKHOLE_SETTINGS_WINDOW = true;");
    let builder = match page {
        Some(SettingsPage::Network) => {
            builder.initialization_script("window.__BLACKHOLE_SETTINGS_PAGE = 'network';")
        }
        None => builder,
    };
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
            let _ = handle.emit_to("main", SETTINGS, SettingsChange::Closed);
        }
    });
    window.set_focus()
}

#[tauri::command]
pub fn host_open_settings_window(app: AppHandle, page: Option<SettingsPage>) -> Result<(), String> {
    horizon(&app)?;
    #[cfg(desktop)]
    {
        let handle = app.clone();
        app.run_on_main_thread(move || {
            if let Err(error) = show(&handle, page) {
                eprintln!("Unable to open Horizon settings: {error}");
            }
        })
        .map_err(|error| error.to_string())
    }
    #[cfg(not(desktop))]
    {
        let _ = page;
        Err("Horizon settings require a desktop window".into())
    }
}

#[tauri::command]
pub fn host_close_settings_window(window: WebviewWindow) -> Result<(), String> {
    if window.label() != SETTINGS {
        return Err("This operation requires the Horizon settings window".into());
    }
    window.close().map_err(|error| error.to_string())
}

#[tauri::command]
pub fn host_settings_window_changed(
    window: WebviewWindow,
    update: SettingsChange,
) -> Result<(), String> {
    if window.label() != SETTINGS {
        return Err("This operation requires the Horizon settings window".into());
    }
    window
        .app_handle()
        .emit_to("main", SETTINGS, update)
        .map_err(|error| error.to_string())
}
