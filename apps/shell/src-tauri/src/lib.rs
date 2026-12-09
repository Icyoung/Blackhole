#[path = "../../../horizon/native/host.rs"]
mod host;
mod settings_window;
mod voyager;
mod vpn;

use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(desktop)]
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
};
use tauri::{AppHandle, Manager};

#[derive(Default)]
struct VoyagerGroupsRequest(AtomicBool);

#[tauri::command]
fn voyager_take_groups_request(request: tauri::State<'_, VoyagerGroupsRequest>) -> bool {
    request.0.swap(false, Ordering::AcqRel)
}

#[tauri::command]
fn product(app: AppHandle) -> &'static str {
    if host::is_horizon(&app) {
        "Horizon"
    } else {
        "Voyager"
    }
}

#[tauri::command]
async fn voyager_copy_terminal_text(_app: AppHandle, text: String) -> Result<(), String> {
    #[cfg(mobile)]
    return vpn::copy_terminal_text(&_app, text).await;
    #[cfg(not(mobile))]
    {
        let _ = text;
        Err("Native terminal clipboard requires a mobile build".into())
    }
}

#[tauri::command]
fn system_appearance(_app: AppHandle, dark: bool) -> Result<(), String> {
    #[cfg(target_os = "android")]
    return vpn::sync_android_appearance(&_app, dark);
    #[cfg(not(target_os = "android"))]
    {
        let _ = dark;
        Ok(())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(mobile)]
    let builder = builder.plugin(vpn::register_mobile());
    builder
        .manage(host::Host::default())
        .manage(voyager::Voyager::default())
        .manage(vpn::Vpn::default())
        .manage(VoyagerGroupsRequest::default())
        .plugin(
            tauri::plugin::Builder::<_, ()>::new("local-content")
                .on_navigation(|_webview, url| {
                    matches!(
                        (url.scheme(), url.host_str()),
                        ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
                    )
                })
                .build(),
        )
        .setup(|_app| {
            #[cfg(target_os = "ios")]
            {
                let window = _app
                    .config()
                    .app
                    .windows
                    .iter()
                    .find(|window| window.label == "main")
                    .ok_or("Voyager's main window is missing from the iOS configuration")?;
                tauri::WebviewWindowBuilder::from_config(_app, window)?
                    .with_input_accessory_view_builder(|_| None)
                    .build()?;
            }
            #[cfg(target_os = "macos")]
            if let Some(window) = _app.get_webview_window("main") {
                host::align_window_buttons(&window);
            }
            #[cfg(desktop)]
            if host::is_horizon(_app.handle()) {
                #[cfg(target_os = "macos")]
                host::prevent_idle_sleep();
                host::restore_bookmarks();
                let show = MenuItem::with_id(_app, "show", "Show Horizon", true, None::<&str>)?;
                let settings = MenuItem::with_id(_app, "settings", "Settings", true, None::<&str>)?;
                let quit = MenuItem::with_id(_app, "quit", "Quit Horizon", true, None::<&str>)?;
                let menu = Menu::with_items(_app, &[&show, &settings, &quit])?;
                let mut tray = TrayIconBuilder::new().menu(&menu).tooltip("Horizon");
                #[cfg(target_os = "macos")]
                {
                    tray = tray.icon(tauri::include_image!(
                        "icons/horizon-macos/StatusBarIcon.imageset/statusbar_36.png"
                    )).icon_as_template(true);
                }
                #[cfg(not(target_os = "macos"))]
                if let Some(icon) = _app.default_window_icon() {
                    tray = tray.icon(icon.clone());
                }
                tray.on_menu_event(|app, event| match event.id().as_ref() {
                    "show" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                    "settings" => {
                        let _ = settings_window::open_settings_window(app.clone(), None);
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(_app)?;
            }
            Ok(())
        })
        .on_window_event(|_window, _event| {
            #[cfg(target_os = "macos")]
            if matches!(_window.label(), "main" | settings_window::SETTINGS)
                && matches!(
                    _event,
                    tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Focused(_)
                )
            {
                if let Some(window) = _window.app_handle().get_webview_window(_window.label()) {
                    host::align_window_buttons(&window);
                }
            }
            #[cfg(desktop)]
            if _window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = _event {
                    if host::is_horizon(_window.app_handle()) {
                        api.prevent_close();
                        let _ = _window.hide();
                    } else if let Some(settings) = _window.app_handle().get_webview_window(settings_window::SETTINGS) {
                        let _ = settings.close();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            product,
            system_appearance,
            settings_window::open_settings_window,
            settings_window::close_settings_window,
            settings_window::settings_window_changed,
            host::host_endpoint,
            host::host_client_profile,
            host::host_restart,
            host::host_settings,
            host::host_save_settings,
            host::host_status,
            host::host_pending_pairing,
            host::host_decide_pairing,
            host::host_paired_devices,
            host::host_forget_device,
            host::host_vpn_helper,
            host::host_bookmarked_folders,
            host::host_choose_folder,
            host::host_forget_folder,
            host::host_open_folder_session,
            voyager::voyager_load_relay_credentials,
            voyager::voyager_load_phone_connection,
            voyager::voyager_save_phone_connection,
            voyager::voyager_save_relay_credentials,
            vpn::voyager_vpn_supported,
            vpn::voyager_vpn_prepare,
            vpn::voyager_vpn_start,
            vpn::voyager_vpn_status,
            vpn::voyager_vpn_stop,
            vpn::voyager_set_live_activity,
            voyager_take_groups_request,
            voyager_copy_terminal_text,
        ])
        .build(tauri::generate_context!())
        .expect("failed to build Blackhole")
        .run(|_app, _event| {
            #[cfg(target_os = "ios")]
            if let tauri::RunEvent::Opened { urls } = &_event {
                if urls.iter().any(|url| url.as_str() == "blackhole-voyager://groups") {
                    _app.state::<VoyagerGroupsRequest>().0.store(true, Ordering::Release);
                    if let Some(window) = _app.get_webview_window("main") {
                        let _ = window.eval("window.dispatchEvent(new Event('voyager-open-groups'))");
                    }
                }
            }
            if matches!(_event, tauri::RunEvent::Exit) {
                _app.state::<vpn::Vpn>().stop_on_exit();
            }
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                if let Some(window) = _app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
        });
}
