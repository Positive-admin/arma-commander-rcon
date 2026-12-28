mod autostart;
mod updater;

use autostart::LaunchSettingsState;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};
use updater::{UpdateCheckResult, UpdateManifest};

#[cfg(desktop)]
use tauri::menu::{Menu, MenuItem};
#[cfg(desktop)]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
#[cfg(desktop)]
use tauri::WindowEvent;

struct AppRuntimeState {
    minimize_to_tray: Mutex<bool>,
    update_url: Mutex<Option<String>>,
    last_manifest: Mutex<Option<UpdateManifest>>,
    downloaded_installer: Mutex<Option<PathBuf>>,
    user_role: Mutex<String>,
    http_client: reqwest::Client,
}

impl Default for AppRuntimeState {
    fn default() -> Self {
        let http_client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10))
            .timeout(std::time::Duration::from_secs(45))
            .pool_idle_timeout(Some(std::time::Duration::from_secs(15)))
            .tcp_keepalive(Some(std::time::Duration::from_secs(30)))
            .danger_accept_invalid_certs(true)
            .pool_max_idle_per_host(8)
            .build()
            .unwrap_or_default();
        Self {
            minimize_to_tray: Mutex::new(true),
            update_url: Mutex::new(None),
            last_manifest: Mutex::new(None),
            downloaded_installer: Mutex::new(None),
            user_role: Mutex::new("admin".to_string()),
            http_client,
        }
    }
}

fn config_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .app_config_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("arma-commander"))
}

#[tauri::command]
fn arma_get_app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
fn arma_get_app_mode() -> serde_json::Value {
    let is_mobile = cfg!(any(target_os = "android", target_os = "ios"));
    let platform = if cfg!(target_os = "android") {
        "android"
    } else if cfg!(target_os = "ios") {
        "ios"
    } else if cfg!(windows) {
        "win32"
    } else {
        std::env::consts::OS
    };
    serde_json::json!({
        "mode": "client",
        "serverPort": serde_json::Value::Null,
        "bindError": "",
        "directSqlAllowed": false,
        "directRconAllowed": false,
        "isMobile": is_mobile,
        "platform": platform,
        "runtime": if is_mobile { "tauri-rust-android" } else { "tauri-rust-desktop" }
    })
}

#[tauri::command]
fn arma_get_minimize_to_tray(app: AppHandle, state: State<'_, AppRuntimeState>) -> serde_json::Value {
    let saved = autostart::get_launch_settings(&config_dir(&app));
    if let Ok(mut guard) = state.minimize_to_tray.lock() {
        *guard = saved.minimize_to_tray;
    }
    serde_json::json!({ "success": true, "minimizeToTray": saved.minimize_to_tray })
}

#[tauri::command]
fn arma_set_minimize_to_tray(
    app: AppHandle,
    state: State<'_, AppRuntimeState>,
    enabled: bool,
) -> serde_json::Value {
    let saved = autostart::apply_launch_settings(&config_dir(&app), None, None, Some(enabled));
    if let Ok(mut guard) = state.minimize_to_tray.lock() {
        *guard = saved.minimize_to_tray;
    }
    serde_json::json!({ "success": true, "minimizeToTray": saved.minimize_to_tray })
}

#[tauri::command]
fn arma_hide_to_tray_now(app: AppHandle) -> serde_json::Value {
    #[cfg(desktop)]
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
    let _ = app;
    serde_json::json!({ "success": true })
}

#[tauri::command]
fn arma_trim_memory() -> serde_json::Value {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::ProcessStatus::EmptyWorkingSet;
        use windows_sys::Win32::System::Threading::GetCurrentProcess;
        let _ = EmptyWorkingSet(GetCurrentProcess());
    }
    serde_json::json!({ "success": true })
}

#[tauri::command]
fn arma_get_launch_settings(app: AppHandle) -> LaunchSettingsState {
    autostart::get_launch_settings(&config_dir(&app))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LaunchSettingsInput {
    open_at_login: Option<bool>,
    start_minimized: Option<bool>,
    minimize_to_tray: Option<bool>,
}

#[tauri::command]
fn arma_set_launch_settings(
    app: AppHandle,
    state: State<'_, AppRuntimeState>,
    payload: LaunchSettingsInput,
) -> LaunchSettingsState {
    let res = autostart::apply_launch_settings(
        &config_dir(&app),
        payload.open_at_login,
        payload.start_minimized,
        payload.minimize_to_tray,
    );
    if let Ok(mut guard) = state.minimize_to_tray.lock() {
        *guard = res.minimize_to_tray;
    }
    res
}

#[tauri::command]
fn arma_set_auto_start(app: AppHandle, enabled: bool) -> LaunchSettingsState {
    autostart::apply_launch_settings(&config_dir(&app), Some(enabled), None, None)
}

#[tauri::command]
fn arma_get_auto_start(app: AppHandle) -> LaunchSettingsState {
    autostart::get_launch_settings(&config_dir(&app))
}

#[tauri::command]
fn arma_get_user_role(state: State<'_, AppRuntimeState>) -> String {
    state
        .user_role
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "admin".to_string())
}

#[tauri::command]
fn arma_update_user_role(state: State<'_, AppRuntimeState>, new_role: String) -> serde_json::Value {
    if let Ok(mut guard) = state.user_role.lock() {
        *guard = new_role;
    }
    serde_json::json!({ "success": true })
}

#[tauri::command]
fn arma_get_updater_capabilities() -> serde_json::Value {
    let is_mobile = cfg!(any(target_os = "android", target_os = "ios"));
    serde_json::json!({
        "supported": !is_mobile,
        "differential": false,
        "nativeRustUpdater": !is_mobile,
        "supportsSelfHostedFeed": true,
        "channel": if is_mobile { "android" } else { "latest" },
        "reason": if is_mobile { "Скачайте свежий APK со страницы релиза или /api/updates" } else { "" }
    })
}

#[tauri::command]
fn arma_set_update_url(state: State<'_, AppRuntimeState>, update_url: String) -> serde_json::Value {
    if let Ok(mut guard) = state.update_url.lock() {
        *guard = Some(update_url);
    }
    serde_json::json!({ "success": true })
}

#[tauri::command]
async fn arma_check_for_updates(
    app: AppHandle,
    state: State<'_, AppRuntimeState>,
    update_url: Option<String>,
    fallback_url: Option<String>,
) -> Result<UpdateCheckResult, String> {
    let version = app.package_info().version.to_string();
    let stored = state.update_url.lock().ok().and_then(|g| g.clone());
    let effective_primary = update_url.or(stored);
    let (res, manifest) = updater::check_updates(&app, &version, effective_primary, fallback_url).await;
    if let Ok(mut guard) = state.last_manifest.lock() {
        *guard = manifest;
    }
    Ok(res)
}

#[tauri::command]
async fn arma_download_update(
    app: AppHandle,
    state: State<'_, AppRuntimeState>,
    update_url: Option<String>,
    fallback_url: Option<String>,
) -> Result<serde_json::Value, String> {
    let manifest_opt = state.last_manifest.lock().ok().and_then(|g| g.clone());
    let manifest = match manifest_opt {
        Some(m) => m,
        None => {
            let version = app.package_info().version.to_string();
            let stored = state.update_url.lock().ok().and_then(|g| g.clone());
            let (_res, fetched) =
                updater::check_updates(&app, &version, update_url.or(stored), fallback_url).await;
            fetched.ok_or_else(|| "Не удалось получить манифест обновления latest.yml".to_string())?
        }
    };

    let dl_dir = config_dir(&app).join("updates");
    let path = updater::download_installer(&app, &manifest, dl_dir).await?;
    if let Ok(mut guard) = state.downloaded_installer.lock() {
        *guard = Some(path.clone());
    }
    Ok(serde_json::json!({
        "success": true,
        "path": path.to_string_lossy(),
        "version": manifest.version
    }))
}

#[tauri::command]
fn arma_install_update(
    app: AppHandle,
    state: State<'_, AppRuntimeState>,
) -> Result<serde_json::Value, String> {
    #[cfg(desktop)]
    {
        let installer = state
            .downloaded_installer
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .ok_or_else(|| "Файл обновления ещё не загружен".to_string())?;

        std::process::Command::new(&installer)
            .spawn()
            .map_err(|e| format!("Не удалось запустить установщик: {e}"))?;
        app.exit(0);
        return Ok(serde_json::json!({ "success": true }));
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, state);
        Err("На Android откройте скачанный .apk файл для установки".into())
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeHttpRequest {
    url: String,
    method: Option<String>,
    headers: Option<std::collections::HashMap<String, String>>,
    body_text: Option<String>,
    body_base64: Option<String>,
    timeout_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeHttpResponse {
    status: u16,
    status_text: String,
    headers: Vec<(String, String)>,
    body_text: Option<String>,
    body_base64: Option<String>,
}

/// Native Rust HTTP bridge for Tauri 2 WebView (Windows & Android).
/// Bypasses CORS and Android WebView cleartext/mixed-content blocks so the client connects
/// directly to any Control Server (`http://<ip>:3000` or `https://...`).
#[tauri::command]
async fn arma_native_http_fetch(
    state: State<'_, AppRuntimeState>,
    req: NativeHttpRequest,
) -> Result<NativeHttpResponse, String> {
    use base64::Engine;

    let method_str = req.method.unwrap_or_else(|| "GET".to_string()).to_uppercase();
    let method = reqwest::Method::from_bytes(method_str.as_bytes())
        .map_err(|e| format!("Invalid HTTP method: {e}"))?;

    let timeout_ms = req.timeout_ms.unwrap_or(30_000).clamp(1_000, 600_000);
    let body_bytes_payload: Option<Vec<u8>> = if let Some(b64) = req.body_base64 {
        Some(
            base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|e| format!("Invalid request body base64: {e}"))?,
        )
    } else {
        req.body_text.map(|t| t.into_bytes())
    };
    let headers_vec: Vec<(String, String)> = req
        .headers
        .unwrap_or_default()
        .into_iter()
        .filter(|(k, _)| {
            let lower = k.to_ascii_lowercase();
            lower != "host"
                && lower != "content-length"
                && lower != "origin"
                && lower != "accept-encoding"
        })
        .collect();

    let is_idempotent = method == reqwest::Method::GET || method == reqwest::Method::HEAD;
    let max_attempts: usize = if is_idempotent { 2 } else { 1 };
    let mut last_err = String::new();
    let mut resp_opt = None;

    for attempt in 0..max_attempts {
        let mut builder = state
            .http_client
            .request(method.clone(), &req.url)
            .timeout(std::time::Duration::from_millis(timeout_ms));
        for (k, v) in &headers_vec {
            builder = builder.header(k, v);
        }
        if attempt > 0 {
            builder = builder.header("Connection", "close");
        }
        if let Some(ref bytes) = body_bytes_payload {
            builder = builder.body(bytes.clone());
        }
        match builder.send().await {
            Ok(r) => {
                resp_opt = Some(r);
                break;
            }
            Err(e) => {
                let retryable = attempt + 1 < max_attempts
                    && (e.is_connect() || e.is_request() || e.is_body());
                last_err = format!("Failed to fetch: {e}");
                if retryable {
                    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
                    continue;
                }
                return Err(last_err);
            }
        }
    }

    let resp = resp_opt.ok_or(last_err)?;

    let status = resp.status();
    let status_code = status.as_u16();
    let status_text = status.canonical_reason().unwrap_or("").to_string();
    let mut resp_headers = Vec::new();
    let mut is_text_like = false;
    for (k, v) in resp.headers() {
        let lower = k.as_str().to_ascii_lowercase();
        if lower == "content-encoding" || lower == "content-length" || lower == "transfer-encoding" {
            continue;
        }
        if let Ok(val_str) = v.to_str() {
            if lower == "content-type" {
                let ct = val_str.to_ascii_lowercase();
                if ct.contains("json")
                    || ct.contains("text/")
                    || ct.contains("javascript")
                    || ct.contains("xml")
                {
                    is_text_like = true;
                }
            }
            resp_headers.push((k.as_str().to_string(), val_str.to_string()));
        }
    }
    let body_bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed reading response body: {e}"))?;

    let (body_text, body_base64) = if is_text_like {
        match String::from_utf8(body_bytes.to_vec()) {
            Ok(text) => (Some(text), None),
            Err(err) => (
                None,
                Some(base64::engine::general_purpose::STANDARD.encode(err.into_bytes())),
            ),
        }
    } else if let Ok(text) = std::str::from_utf8(&body_bytes) {
        (Some(text.to_string()), None)
    } else {
        (
            None,
            Some(base64::engine::general_purpose::STANDARD.encode(&body_bytes)),
        )
    };

    Ok(NativeHttpResponse {
        status: status_code,
        status_text,
        headers: resp_headers,
        body_text,
        body_base64,
    })
}

#[tauri::command]
fn arma_open_external_url(app: AppHandle, url: String) -> serde_json::Value {
    use tauri_plugin_opener::OpenerExt;
    let target = if url.trim().is_empty() {
        "https://github.com/".to_string()
    } else {
        url.trim().to_string()
    };
    match app.opener().open_url(&target, None::<&str>) {
        Ok(_) => serde_json::json!({ "success": true }),
        Err(e) => serde_json::json!({ "success": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn arma_restart_app(app: AppHandle) -> serde_json::Value {
    #[cfg(desktop)]
    {
        app.restart();
    }
    #[cfg(not(desktop))]
    {
        let _ = app;
        serde_json::json!({ "success": true })
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BlockedClientResponse {
    success: bool,
    blocked_by_client_isolation: bool,
    error: String,
}

#[tauri::command]
fn arma_rcon_command() -> BlockedClientResponse {
    BlockedClientResponse {
        success: false,
        blocked_by_client_isolation: true,
        error: "Тонкий клиент отправляет RCON-команды через Управляющий Сервер 24/7".into(),
    }
}

#[tauri::command]
fn arma_rcon_connect_and_query() -> BlockedClientResponse {
    BlockedClientResponse {
        success: false,
        blocked_by_client_isolation: true,
        error: "Тонкий клиент запрашивает серверы через Управляющий Сервер 24/7".into(),
    }
}

#[tauri::command]
fn arma_rcon_peek_events() -> serde_json::Value {
    serde_json::json!({
        "success": false,
        "blockedByClientIsolation": true,
        "sessions": [],
        "recentEvents": [],
        "timestamp": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(desktop)]
    let start_minimized_arg = std::env::args().any(|a| a.eq_ignore_ascii_case("--minimized"));

    let mut builder = tauri::Builder::default().plugin(tauri_plugin_opener::init());

    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }));
    }

    builder = builder.manage(AppRuntimeState::default());

    #[cfg(desktop)]
    {
        builder = builder
            .setup(move |app| {
                let handle = app.handle().clone();
                let saved = autostart::get_launch_settings(&config_dir(&handle));
                if let Ok(mut guard) = app.state::<AppRuntimeState>().minimize_to_tray.lock() {
                    *guard = saved.minimize_to_tray;
                }

                let show_item =
                    MenuItem::with_id(app, "show", "Открыть Arma Commander", true, None::<&str>)?;
                let hide_item =
                    MenuItem::with_id(app, "hide", "Свернуть в трей", true, None::<&str>)?;
                let quit_item =
                    MenuItem::with_id(app, "quit", "Выйти полностью", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show_item, &hide_item, &quit_item])?;

                let _tray = TrayIconBuilder::with_id("main-tray")
                    .icon(app.default_window_icon().unwrap().clone())
                    .tooltip("Arma Commander")
                    .menu(&menu)
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "show" => {
                            if let Some(win) = app.get_webview_window("main") {
                                let _ = win.show();
                                let _ = win.unminimize();
                                let _ = win.set_focus();
                            }
                        }
                        "hide" => {
                            if let Some(win) = app.get_webview_window("main") {
                                let _ = win.hide();
                            }
                        }
                        "quit" => {
                            app.exit(0);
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
                            let app = tray.app_handle();
                            if let Some(win) = app.get_webview_window("main") {
                                let _ = win.show();
                                let _ = win.unminimize();
                                let _ = win.set_focus();
                            }
                        }
                    })
                    .build(app)?;

                if start_minimized_arg {
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.hide();
                    }
                }

                Ok(())
            })
            .on_window_event(|window, event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let app = window.app_handle();
                    let hide_instead = app
                        .state::<AppRuntimeState>()
                        .minimize_to_tray
                        .lock()
                        .map(|g| *g)
                        .unwrap_or(false);
                    if hide_instead {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            });
    }

    builder
        .invoke_handler(tauri::generate_handler![
            arma_get_app_version,
            arma_get_app_mode,
            arma_get_minimize_to_tray,
            arma_set_minimize_to_tray,
            arma_hide_to_tray_now,
            arma_trim_memory,
            arma_get_launch_settings,
            arma_set_launch_settings,
            arma_set_auto_start,
            arma_get_auto_start,
            arma_get_user_role,
            arma_update_user_role,
            arma_get_updater_capabilities,
            arma_set_update_url,
            arma_check_for_updates,
            arma_download_update,
            arma_install_update,
            arma_native_http_fetch,
            arma_open_external_url,
            arma_restart_app,
            arma_rcon_command,
            arma_rcon_connect_and_query,
            arma_rcon_peek_events,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Arma Commander");
}
