#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod config;
mod game;
mod github;
mod modes;
mod scanner;
mod sync;
mod updates;

use crate::config::{AppConfig, WindowGeometry};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use std::{env, path::PathBuf, process::Command};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use tokio::sync::Notify;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, Runtime, State,
};

struct AppState {
    updated: Arc<Notify>,
    unread: AtomicBool,
    tray_icon: Mutex<Option<TrayIcon>>,
    icons: Mutex<Option<(Image<'static>, Image<'static>)>>,
    taskbar_overlay: Image<'static>,
    window_geometry: Arc<Mutex<WindowGeometry>>,
    save_window_geometry: Sender<()>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SettingsView {
    game_path: String,
    github_token: String,
    autostart_enabled: bool,
    close_to_tray: bool,
}

#[tauri::command(rename_all = "camelCase")]
async fn update_settings(
    path: String,
    token: String,
    user_mode: bool,
    close_to_tray: bool,
    autostart_enabled: bool,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let mut cfg: AppConfig = confy::load("item-storage-manager", None).unwrap_or_default();
    cfg.close_to_tray = close_to_tray;
    cfg.autostart_enabled = autostart_enabled;

    if !path.is_empty() {
        let cleaned = path.trim().replace('"', "");

        if !config::is_valid_wow_path(&cleaned) {
            return Err("INVALID_PATH".into());
        }

        cfg.game_path = cleaned;
    }

    if user_mode {
        cfg.github_token.clear();
    } else {
        if !token.trim().is_empty() {
            match github::validate_token(&token).await {
                Ok(true) => {}
                Ok(false) => return Err("INVALID_TOKEN".into()),
                Err(error) => {
                    return Err(format!("GITHUB_UNAVAILABLE: {error}"));
                }
            }

            cfg.github_token = token.trim().to_string();
        }
    }

    confy::store("item-storage-manager", None, &cfg).map_err(|e| e.to_string())?;

    state.updated.notify_one();

    Ok(())
}

#[tauri::command]
fn get_autostart_preference() -> bool {
    confy::load::<AppConfig>("item-storage-manager", None)
        .unwrap_or_default()
        .autostart_enabled
}

#[tauri::command(rename_all = "camelCase")]
fn get_settings() -> SettingsView {
    let cfg: AppConfig = confy::load("item-storage-manager", None).unwrap_or_default();
    SettingsView {
        game_path: cfg.game_path,
        github_token: cfg.github_token,
        autostart_enabled: cfg.autostart_enabled,
        close_to_tray: cfg.close_to_tray,
    }
}

#[tauri::command]
fn set_autostart_preference(enabled: bool) -> Result<(), String> {
    let mut cfg: AppConfig = confy::load("item-storage-manager", None).unwrap_or_default();
    cfg.autostart_enabled = enabled;
    confy::store("item-storage-manager", None, &cfg).map_err(|e| e.to_string())
}

#[tauri::command]
fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command(rename_all = "camelCase")]
fn save_logs_to_path(path: String, contents: String) -> Result<(), String> {
    let mut path = PathBuf::from(path);
    if !path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("txt"))
    {
        path.set_extension("txt");
    }
    std::fs::write(path, contents).map_err(|error| error.to_string())
}

#[tauri::command]
fn exit_app(app: tauri::AppHandle) {
    app.exit(0);
}

#[tauri::command]
fn log_chat_event(handle: tauri::AppHandle, message: String) {
    log_to_window(&handle, format!("[CHAT] {}", message));
}

#[tauri::command(rename_all = "camelCase")]
fn set_chat_unread(
    unread: bool,
    at_latest: bool,
    window: tauri::WebviewWindow,
    handle: tauri::AppHandle,
) {
    let actively_reading =
        at_latest && window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false);
    if unread == actively_reading {
        return;
    }

    let state = handle.state::<AppState>();
    if state.unread.swap(unread, Ordering::Relaxed) == unread {
        return;
    }

    let icon = state
        .icons
        .lock()
        .unwrap()
        .as_ref()
        .map(|(normal, badged)| {
            if unread {
                badged.clone()
            } else {
                normal.clone()
            }
        });
    let tray = state.tray_icon.lock().unwrap().clone();
    if let (Some(tray), Some(icon)) = (tray, icon) {
        let _ = tray.set_icon(Some(icon));
    }

    #[cfg(target_os = "windows")]
    if let Some(window) = handle.get_webview_window("main") {
        let overlay = if unread {
            Some(state.taskbar_overlay.clone())
        } else {
            None
        };
        let _ = window.set_overlay_icon(overlay);
    }
}

#[tauri::command]
fn reset_window_geometry(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
) -> Result<(), String> {
    window
        .set_size(tauri::PhysicalSize::new(800, 600))
        .map_err(|error| error.to_string())?;
    window.center().map_err(|error| error.to_string())?;

    let position = window.outer_position().map_err(|error| error.to_string())?;
    let size = window.inner_size().map_err(|error| error.to_string())?;
    let geometry = WindowGeometry {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
    };

    let mut config: AppConfig = confy::load("item-storage-manager", None).unwrap_or_default();
    config.window_geometry = Some(geometry);
    confy::store("item-storage-manager", None, &config).map_err(|error| error.to_string())?;
    *state
        .window_geometry
        .lock()
        .map_err(|error| error.to_string())? = geometry;
    let _ = state.save_window_geometry.send(());
    Ok(())
}

fn window_geometry_is_visible(
    window: &tauri::WebviewWindow,
    geometry: WindowGeometry,
) -> bool {
    let Ok(monitors) = window.available_monitors() else {
        return true;
    };

    monitors.iter().any(|monitor| {
        let position = monitor.position();
        let size = monitor.size();
        let left = i64::from(geometry.x);
        let top = i64::from(geometry.y);
        let right = left + i64::from(geometry.width);
        let bottom = top + i64::from(geometry.height);
        let monitor_left = i64::from(position.x);
        let monitor_top = i64::from(position.y);
        let monitor_right = monitor_left + i64::from(size.width);
        let monitor_bottom = monitor_top + i64::from(size.height);

        right > monitor_left
            && left < monitor_right
            && bottom > monitor_top
            && top < monitor_bottom
    })
}

fn start_window_geometry_saver(
    receiver: Receiver<()>,
    geometry: Arc<Mutex<WindowGeometry>>,
    handle: tauri::AppHandle,
) {
    thread::spawn(move || {
        while receiver.recv().is_ok() {
            while receiver.recv_timeout(Duration::from_millis(300)).is_ok() {}

            let Ok(geometry) = geometry.lock().map(|geometry| *geometry) else {
                continue;
            };
            let mut config: AppConfig = confy::load("item-storage-manager", None).unwrap_or_default();
            config.window_geometry = Some(geometry);
            if let Err(error) = confy::store("item-storage-manager", None, &config) {
                log_to_window(&handle, format!("[WARN] Не удалось сохранить размеры окна: {error}"));
            }
        }
    });
}

fn with_unread_dot(image: &Image<'_>) -> Image<'static> {
    let width = image.width();
    let height = image.height();
    let mut rgba = image.rgba().to_vec();
    let radius = (width.min(height) as f32 / 6.0).clamp(2.0, 14.0);
    let center_x = width as f32 - radius - 1.0;
    let center_y = radius + 1.0;
    let outer_radius = radius + 1.5;

    for y in 0..height {
        for x in 0..width {
            let dx = x as f32 - center_x;
            let dy = y as f32 - center_y;
            let distance = (dx * dx + dy * dy).sqrt();
            if distance <= outer_radius {
                let offset = ((y * width + x) * 4) as usize;
                let color = if distance <= radius {
                    [220, 38, 38, 255]
                } else {
                    [255, 255, 255, 255]
                };
                rgba[offset..offset + 4].copy_from_slice(&color);
            }
        }
    }

    Image::new_owned(rgba, width, height)
}

fn taskbar_overlay_icon() -> Image<'static> {
    let blank = Image::new_owned(vec![0; 16 * 16 * 4], 16, 16);
    with_unread_dot(&blank)
}

pub fn log_to_window<R: Runtime>(handle: &tauri::AppHandle<R>, msg: String) {
    let timestamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
    let _ = handle.emit("log-event", format!("[{}] {}", timestamp, msg));
}

pub fn log_github_event<R: Runtime>(handle: &tauri::AppHandle<R>, msg: String) {
    let message = if msg.starts_with("[GITHUB]") {
        msg
    } else if let Some(suffix) = msg.strip_prefix("[UPDATE_LINK]") {
        format!("[UPDATE_LINK] [GITHUB]{suffix}")
    } else {
        format!("[GITHUB] {msg}")
    };
    log_to_window(handle, message);
}

#[derive(Default)]
struct NetworkSettingsHints {
    proxy_sources: Vec<String>,
    vpn_adapter_possible: Option<bool>,
}

#[tauri::command]
async fn run_network_diagnostics(handle: tauri::AppHandle) {
    log_to_window(
        &handle,
        "[NET][INFO] Проверка сетевого подключения...".into(),
    );

    let hints = tokio::task::spawn_blocking(detect_network_settings)
        .await
        .unwrap_or_default();
    let proxy_configured = !hints.proxy_sources.is_empty();

    if proxy_configured {
        log_to_window(
            &handle,
            format!(
                "[NET][INFO] Обнаружены настройки прокси: {}. Значения настроек не записываются в лог.",
                hints.proxy_sources.join(", ")
            ),
        );
    } else {
        log_to_window(
            &handle,
            "[NET][INFO] Настройки прокси не обнаружены.".into(),
        );
    }

    match hints.vpn_adapter_possible {
        Some(true) => log_to_window(
            &handle,
            "[NET][INFO] По названию сетевого адаптера возможен VPN. Это не подтверждает, что трафик приложения идет через него.".into(),
        ),
        Some(false) => log_to_window(
            &handle,
            "[NET][INFO] Явных признаков VPN-адаптера не найдено; VPN этим не исключается.".into(),
        ),
        None => log_to_window(
            &handle,
            "[NET][INFO] Не удалось проверить названия сетевых адаптеров.".into(),
        ),
    }

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .build()
    {
        Ok(client) => client,
        Err(_) => {
            log_to_window(
                &handle,
                "[NET][ERROR] Не удалось подготовить сетевые проверки.".into(),
            );
            return;
        }
    };

    let (github_slow, supabase_slow) = tokio::join!(
        check_network_endpoint(
            handle.clone(),
            client.clone(),
            "GitHub",
            "https://api.github.com/"
        ),
        check_network_endpoint(
            handle.clone(),
            client,
            "Supabase",
            "https://aancnktkdjotjbtdjznw.supabase.co/auth/v1/health"
        )
    );

    if github_slow || supabase_slow {
        if proxy_configured {
            log_to_window(
                &handle,
                "[NET][WARN] При медленном соединении проверьте прокси; временно отключайте его только если это разрешено вашей сетью.".into(),
            );
        }
        if hints.vpn_adapter_possible == Some(true) {
            log_to_window(
                &handle,
                "[NET][WARN] Если вы управляете VPN и это разрешено, сравните скорость после временного отключения и перезапуска приложения.".into(),
            );
        }
        log_to_window(
            &handle,
            "[NET][WARN] Проверьте DNS, интернет и файрвол. Если используете VPN или прокси и вправе менять настройки, сравните соединение без них; приложение не меняет системную маршрутизацию.".into(),
        );
    }
}

async fn check_network_endpoint(
    handle: tauri::AppHandle,
    client: reqwest::Client,
    service: &'static str,
    url: &'static str,
) -> bool {
    let started = Instant::now();
    match client.get(url).send().await {
        Ok(response) => {
            let elapsed = started.elapsed();
            let status = response.status();
            let slow = elapsed >= Duration::from_millis(1500) || status.is_server_error();
            let level = if slow { "[WARN]" } else { "[OK]" };
            log_to_window(
                &handle,
                format!(
                    "[NET]{level} {service}: ответ за {} мс (HTTP {}).",
                    elapsed.as_millis(),
                    status.as_u16()
                ),
            );
            slow
        }
        Err(error) => {
            let reason = if error.is_timeout() {
                "тайм-аут"
            } else if error.is_connect() {
                "ошибка соединения (возможны DNS, TLS, прокси или маршрут)"
            } else {
                "ошибка сетевого запроса"
            };
            log_to_window(
                &handle,
                format!(
                    "[NET][ERROR] {service}: {reason} за {} мс.",
                    started.elapsed().as_millis()
                ),
            );
            true
        }
    }
}

fn detect_network_settings() -> NetworkSettingsHints {
    let mut hints = NetworkSettingsHints::default();
    for name in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ] {
        if matches!(env::var_os(name), Some(value) if !value.is_empty()) {
            hints.proxy_sources.push(format!("переменная {name}"));
        }
    }

    #[cfg(target_os = "windows")]
    {
        hints.proxy_sources.extend(detect_windows_proxy_settings());
        hints.vpn_adapter_possible = detect_possible_vpn_adapter();
    }

    hints
}

#[cfg(target_os = "windows")]
fn detect_windows_proxy_settings() -> Vec<String> {
    let output = Command::new("reg.exe")
        .args([
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    let Ok(output) = output else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }

    let settings = String::from_utf8_lossy(&output.stdout);
    let mut detected = Vec::new();
    if registry_value_is_enabled(&settings, "ProxyEnable") {
        detected.push("прокси Windows".into());
    }
    if registry_value_is_enabled(&settings, "AutoDetect")
        || registry_value_has_data(&settings, "AutoConfigURL")
    {
        detected.push("автонастройка прокси Windows".into());
    }
    detected
}

#[cfg(target_os = "windows")]
fn registry_value_is_enabled(settings: &str, name: &str) -> bool {
    settings.lines().any(|line| {
        let mut fields = line.split_whitespace();
        fields.next() == Some(name)
            && fields.next().is_some()
            && fields
                .next()
                .is_some_and(|value| value.eq_ignore_ascii_case("0x1"))
    })
}

#[cfg(target_os = "windows")]
fn registry_value_has_data(settings: &str, name: &str) -> bool {
    settings.lines().any(|line| {
        let mut fields = line.split_whitespace();
        fields.next() == Some(name) && fields.nth(1).is_some()
    })
}

#[cfg(target_os = "windows")]
fn detect_possible_vpn_adapter() -> Option<bool> {
    let output = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Get-NetAdapter | ForEach-Object { $_.Name; $_.InterfaceDescription }",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }

    let adapters = String::from_utf8_lossy(&output.stdout).to_lowercase();
    Some(
        [
            "vpn",
            "wireguard",
            "wintun",
            "tailscale",
            "zerotier",
            "openvpn",
            "anyconnect",
            "globalprotect",
            "forti",
            "nord",
            "proton",
            "mullvad",
            "warp",
        ]
        .iter()
        .any(|marker| adapters.contains(marker)),
    )
}

#[cfg(target_os = "windows")]
fn configure_webview2_background_timers() {
    let mut browser_args =
        std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
    for argument in [
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
    ] {
        if !browser_args
            .split_whitespace()
            .any(|existing| existing == argument)
        {
            if !browser_args.is_empty() {
                browser_args.push(' ');
            }
            browser_args.push_str(argument);
        }
    }
    std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", browser_args);
}

fn main() {
    #[cfg(target_os = "windows")]
    configure_webview2_background_timers();

    let window_geometry = Arc::new(Mutex::new(WindowGeometry::default()));
    let (save_window_geometry, window_geometry_events) = mpsc::channel();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_autostart::Builder::new().build())
        .manage(AppState {
            updated: Arc::new(Notify::new()),
            unread: AtomicBool::new(false),
            tray_icon: Mutex::new(None),
            icons: Mutex::new(None),
            taskbar_overlay: taskbar_overlay_icon(),
            window_geometry: window_geometry.clone(),
            save_window_geometry: save_window_geometry.clone(),
        })
        .invoke_handler(tauri::generate_handler![
            update_settings,
            get_settings,
            get_autostart_preference,
            set_autostart_preference,
            get_app_version,
            save_logs_to_path,
            exit_app,
            log_chat_event,
            run_network_diagnostics,
            set_chat_unread,
            reset_window_geometry,
            game::is_wow_running
        ])
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .setup(move |app| {
            let handle = app.handle();
            if let Some(window) = handle.get_webview_window("main") {
                window.set_title(&format!(
                    "ItemStorageManager {}",
                    env!("CARGO_PKG_VERSION")
                ))?;

                let config: AppConfig = confy::load("item-storage-manager", None).unwrap_or_default();
                if let Some(geometry) = config.window_geometry {
                    if geometry.width >= 400 && geometry.height >= 300 {
                        window.set_size(tauri::PhysicalSize::new(geometry.width, geometry.height))?;
                        if window_geometry_is_visible(&window, geometry) {
                            window.set_position(tauri::PhysicalPosition::new(geometry.x, geometry.y))?;
                        } else {
                            window.center()?;
                        }
                    }
                }

                if let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size()) {
                    *window_geometry.lock().unwrap() = WindowGeometry {
                        x: position.x,
                        y: position.y,
                        width: size.width,
                        height: size.height,
                    };
                }

                start_window_geometry_saver(
                    window_geometry_events,
                    window_geometry.clone(),
                    handle.clone(),
                );

                let app_handle = handle.clone();
                let event_window = window.clone();
                let geometry = window_geometry.clone();
                let save_geometry = save_window_geometry.clone();
                window.on_window_event(move |event| match event {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        let cfg: AppConfig =
                            confy::load("item-storage-manager", None).unwrap_or_default();
                        api.prevent_close();
                        if cfg.close_to_tray {
                            if let Some(window) = app_handle.get_webview_window("main") {
                                let _ = window.hide();
                            }
                        } else {
                            let _ = app_handle.emit("app-exit-requested", ());
                        }
                    }
                    tauri::WindowEvent::Moved(position)
                        if !event_window.is_maximized().unwrap_or(false)
                            && !event_window.is_minimized().unwrap_or(false) =>
                    {
                        if let Ok(mut geometry) = geometry.lock() {
                            geometry.x = position.x;
                            geometry.y = position.y;
                            let _ = save_geometry.send(());
                        }
                    }
                    tauri::WindowEvent::Resized(size)
                        if !event_window.is_maximized().unwrap_or(false)
                            && !event_window.is_minimized().unwrap_or(false) =>
                    {
                        if let Ok(mut geometry) = geometry.lock() {
                            geometry.width = size.width;
                            geometry.height = size.height;
                            let _ = save_geometry.send(());
                        }
                    }
                    _ => {}
                });
            }
            let state = handle.state::<AppState>();
            let notifier = state.updated.clone();

            let quit_i = MenuItem::with_id(handle, "quit", "Выход", true, None::<&str>)?;
            let show_i = MenuItem::with_id(handle, "show", "Показать/Скрыть", true, None::<&str>)?;
            let settings_i =
                MenuItem::with_id(handle, "settings", "Настройки", true, None::<&str>)?;

            let menu = Menu::with_items(handle, &[&show_i, &settings_i, &quit_i])?;

            let default_icon = app.default_window_icon().unwrap();
            let normal_icon = Image::new_owned(
                default_icon.rgba().to_vec(),
                default_icon.width(),
                default_icon.height(),
            );
            let badged_icon = with_unread_dot(&normal_icon);

            let tray = TrayIconBuilder::new()
                .icon(normal_icon.clone())
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |h, event| match event.id.as_ref() {
                    "quit" => {
                        let _ = h.emit("app-exit-requested", ());
                    }

                    "settings" => {
                        if let Some(window) = h.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                            let _ = h.emit("open-settings", ());
                        }
                    }

                    "show" => {
                        if let Some(w) = h.get_webview_window("main") {
                            if w.is_visible().unwrap_or(false) {
                                let _ = w.hide();
                            } else {
                                let _ = w.show();
                                let _ = w.set_focus();
                            }
                        }
                    }

                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let h = tray.app_handle();

                        if let Some(w) = h.get_webview_window("main") {
                            if w.is_visible().unwrap_or(false) {
                                let _ = w.hide();
                            } else {
                                let _ = w.show();
                                let _ = w.set_focus();
                            }
                        }
                    }
                })
                .build(app)?;

            *state.tray_icon.lock().unwrap() = Some(tray);
            *state.icons.lock().unwrap() = Some((normal_icon, badged_icon));

            sync::start_sync_loop(handle.clone(), notifier);
            updates::start_version_monitor(handle.clone());

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
