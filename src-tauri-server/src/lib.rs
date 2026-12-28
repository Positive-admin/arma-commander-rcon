mod autostart;
mod updater;
mod winservice;

use arma_commander_server_lib::{run_server_with_shutdown, ServerLaunchOptions};
use autostart::LaunchSettingsState;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State, WindowEvent};
use tokio::sync::watch;
use updater::{UpdateCheckResult, UpdateManifest};

struct ServerGuiRuntimeState {
    port: u16,
    data_dir: PathBuf,
    minimize_to_tray: Mutex<bool>,
    bind_error: Arc<Mutex<String>>,
    user_role: Mutex<String>,
    update_url: Mutex<Option<String>>,
    last_manifest: Mutex<Option<UpdateManifest>>,
    downloaded_installer: Mutex<Option<PathBuf>>,
    http_client: reqwest::Client,
    shutdown_tx: Mutex<Option<watch::Sender<bool>>>,
}

fn shared_server_data_dir() -> PathBuf {
    if let Ok(env_dir) = std::env::var("ARMA_DATA_DIR") {
        if !env_dir.trim().is_empty() {
            return PathBuf::from(env_dir.trim());
        }
    }
    let prog_data = PathBuf::from("C:\\ProgramData\\ArmaCommanderServer");
    if std::fs::create_dir_all(&prog_data).is_ok() {
        return prog_data;
    }
    std::env::temp_dir().join("arma-commander-server-data")
}

fn spawn_embedded_server(
    port: u16,
    data_dir: PathBuf,
    bind_error: Arc<Mutex<String>>,
) -> watch::Sender<bool> {
    let (tx, mut rx) = watch::channel(false);
    let updates_dir = data_dir.join("updates-storage");
    tauri::async_runtime::spawn(async move {
        loop {
            if *rx.borrow() {
                break;
            }
            // If Windows Service took over the port, wait cleanly without exiting the supervisor
            let svc = tokio::task::spawn_blocking(winservice::query_windows_service_status)
                .await
                .unwrap_or_else(|_| winservice::WindowsServiceStatus {
                    installed: false,
                    running: false,
                    service_name: winservice::WINDOWS_SERVICE_NAME.to_string(),
                    binary_path: String::new(),
                });
            if svc.running {
                if let Ok(mut g) = bind_error.lock() {
                    *g = String::new();
                }
                tokio::select! {
                    _ = tokio::time::sleep(std::time::Duration::from_secs(5)) => continue,
                    _ = rx.changed() => break,
                }
            }
            let opts = ServerLaunchOptions {
                port,
                data_dir: data_dir.clone(),
                updates_dir: updates_dir.clone(),
            };
            match run_server_with_shutdown(opts, rx.clone()).await {
                Ok(()) => break,
                Err(err) => {
                    if let Ok(mut g) = bind_error.lock() {
                        if err.contains("10048") || err.to_ascii_lowercase().contains("in use") {
                            *g = String::new();
                        } else {
                            *g = err;
                        }
                    }
                    // Retry binding every 4 seconds (e.g. if an old server process was closing on port 3000)
                    tokio::select! {
                        _ = tokio::time::sleep(std::time::Duration::from_secs(4)) => continue,
                        _ = rx.changed() => break,
                    }
                }
            }
        }
    });
    tx
}

#[tauri::command]
fn arma_get_app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
fn arma_get_app_mode(state: State<'_, ServerGuiRuntimeState>) -> serde_json::Value {
    let bind_err = state
        .bind_error
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let svc = winservice::query_windows_service_status();
    serde_json::json!({
        "mode": "server",
        "serverPort": state.port,
        "bindError": bind_err,
        "directSqlAllowed": true,
        "directRconAllowed": true,
        "runtime": "tauri-rust-server-v2",
        "windowsService": svc,
    })
}

#[tauri::command]
fn arma_get_minimize_to_tray(state: State<'_, ServerGuiRuntimeState>) -> serde_json::Value {
    let saved = autostart::get_launch_settings(&state.data_dir);
    if let Ok(mut g) = state.minimize_to_tray.lock() {
        *g = saved.minimize_to_tray;
    }
    serde_json::json!({ "success": true, "minimizeToTray": saved.minimize_to_tray })
}

#[tauri::command]
fn arma_set_minimize_to_tray(
    state: State<'_, ServerGuiRuntimeState>,
    enabled: bool,
) -> serde_json::Value {
    let saved = autostart::apply_launch_settings(&state.data_dir, None, None, Some(enabled));
    if let Ok(mut g) = state.minimize_to_tray.lock() {
        *g = saved.minimize_to_tray;
    }
    serde_json::json!({ "success": true, "minimizeToTray": saved.minimize_to_tray })
}

#[tauri::command]
fn arma_hide_to_tray_now(app: AppHandle) -> serde_json::Value {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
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
fn arma_get_launch_settings(state: State<'_, ServerGuiRuntimeState>) -> LaunchSettingsState {
    autostart::get_launch_settings(&state.data_dir)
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
    state: State<'_, ServerGuiRuntimeState>,
    payload: LaunchSettingsInput,
) -> LaunchSettingsState {
    let res = autostart::apply_launch_settings(
        &state.data_dir,
        payload.open_at_login,
        payload.start_minimized,
        payload.minimize_to_tray,
    );
    if let Ok(mut g) = state.minimize_to_tray.lock() {
        *g = res.minimize_to_tray;
    }
    res
}

#[tauri::command]
fn arma_set_auto_start(state: State<'_, ServerGuiRuntimeState>, enabled: bool) -> LaunchSettingsState {
    autostart::apply_launch_settings(&state.data_dir, Some(enabled), Some(true), None)
}

#[tauri::command]
fn arma_get_auto_start(state: State<'_, ServerGuiRuntimeState>) -> LaunchSettingsState {
    autostart::get_launch_settings(&state.data_dir)
}

#[tauri::command]
fn arma_get_user_role(state: State<'_, ServerGuiRuntimeState>) -> String {
    state
        .user_role
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "master".to_string())
}

#[tauri::command]
fn arma_update_user_role(state: State<'_, ServerGuiRuntimeState>, new_role: String) -> serde_json::Value {
    if let Ok(mut g) = state.user_role.lock() {
        *g = new_role;
    }
    serde_json::json!({ "success": true })
}

#[tauri::command]
fn arma_get_updater_capabilities() -> serde_json::Value {
    serde_json::json!({
        "supported": true,
        "differential": false,
        "nativeRustUpdater": true,
        "supportsSelfHostedFeed": true,
        "channel": "server",
        "reason": ""
    })
}

#[tauri::command]
fn arma_set_update_url(state: State<'_, ServerGuiRuntimeState>, update_url: String) -> serde_json::Value {
    if let Ok(mut g) = state.update_url.lock() {
        *g = Some(update_url);
    }
    serde_json::json!({ "success": true })
}

#[tauri::command]
async fn arma_check_for_updates(
    app: AppHandle,
    state: State<'_, ServerGuiRuntimeState>,
    update_url: Option<String>,
    fallback_url: Option<String>,
) -> Result<UpdateCheckResult, String> {
    let version = app.package_info().version.to_string();
    let stored = state.update_url.lock().ok().and_then(|g| g.clone());
    let (res, manifest) =
        updater::check_updates(&app, &version, update_url.or(stored), fallback_url).await;
    if let Ok(mut g) = state.last_manifest.lock() {
        *g = manifest;
    }
    Ok(res)
}

#[tauri::command]
async fn arma_download_update(
    app: AppHandle,
    state: State<'_, ServerGuiRuntimeState>,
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
            fetched.ok_or_else(|| "Не удалось получить манифест обновления server.yml".to_string())?
        }
    };
    let dl_dir = state.data_dir.join("updates-download");
    let path = updater::download_installer(&app, &manifest, dl_dir).await?;
    if let Ok(mut g) = state.downloaded_installer.lock() {
        *g = Some(path.clone());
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
    state: State<'_, ServerGuiRuntimeState>,
) -> Result<serde_json::Value, String> {
    let installer = state
        .downloaded_installer
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .ok_or_else(|| "Файл обновления сервера ещё не загружен".to_string())?;
    if let Ok(mut g) = state.shutdown_tx.lock() {
        if let Some(tx) = g.take() {
            let _ = tx.send(true);
        }
    }
    std::process::Command::new(&installer)
        .spawn()
        .map_err(|e| format!("Не удалось запустить установщик: {e}"))?;
    app.exit(0);
    Ok(serde_json::json!({ "success": true }))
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

#[tauri::command]
async fn arma_native_http_fetch(
    state: State<'_, ServerGuiRuntimeState>,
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
                .map_err(|e| format!("Invalid base64: {e}"))?,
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
    for (k, v) in resp.headers() {
        let lower = k.as_str().to_ascii_lowercase();
        if lower == "content-encoding" || lower == "content-length" || lower == "transfer-encoding" {
            continue;
        }
        if let Ok(val_str) = v.to_str() {
            resp_headers.push((k.as_str().to_string(), val_str.to_string()));
        }
    }
    let body_bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed reading response body: {e}"))?;
    let (body_text, body_base64) = match String::from_utf8(body_bytes.to_vec()) {
        Ok(text) => (Some(text), None),
        Err(err) => (
            None,
            Some(base64::engine::general_purpose::STANDARD.encode(err.into_bytes())),
        ),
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
    match app.opener().open_url(url.trim(), None::<&str>) {
        Ok(_) => serde_json::json!({ "success": true }),
        Err(e) => serde_json::json!({ "success": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn arma_restart_app(app: AppHandle) -> serde_json::Value {
    app.restart();
}

#[tauri::command]
fn arma_rcon_command() -> serde_json::Value {
    serde_json::json!({ "success": false, "error": "Use HTTP /api/rcon/command on local server" })
}

#[tauri::command]
fn arma_rcon_connect_and_query() -> serde_json::Value {
    serde_json::json!({ "success": false, "error": "Use HTTP /api/rcon/connect-and-query on local server" })
}

#[tauri::command]
fn arma_rcon_peek_events() -> serde_json::Value {
    serde_json::json!({ "success": true, "sessions": [], "recentEvents": [], "timestamp": 0 })
}

fn open_data_folder(data_dir: &PathBuf) {
    let _ = std::fs::create_dir_all(data_dir);
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("explorer.exe")
            .arg(data_dir)
            .spawn();
    }
}

pub fn run() {
    let start_minimized_arg = std::env::args().any(|a| a.eq_ignore_ascii_case("--minimized"));
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(3000);
    let data_dir = shared_server_data_dir();
    let bind_error = Arc::new(Mutex::new(String::new()));

    let http_client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(6))
        .timeout(std::time::Duration::from_secs(30))
        .pool_idle_timeout(Some(std::time::Duration::from_secs(15)))
        .tcp_keepalive(Some(std::time::Duration::from_secs(30)))
        .danger_accept_invalid_certs(true)
        .build()
        .unwrap_or_default();

    let runtime_state = ServerGuiRuntimeState {
        port,
        data_dir: data_dir.clone(),
        minimize_to_tray: Mutex::new(true),
        bind_error: bind_error.clone(),
        user_role: Mutex::new("master".to_string()),
        update_url: Mutex::new(None),
        last_manifest: Mutex::new(None),
        downloaded_installer: Mutex::new(None),
        http_client: http_client.clone(),
        shutdown_tx: Mutex::new(None),
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }))
        .manage(runtime_state)
        .setup(move |app| {
            let state = app.state::<ServerGuiRuntimeState>();
            let saved = autostart::get_launch_settings(&state.data_dir);
            if let Ok(mut g) = state.minimize_to_tray.lock() {
                *g = saved.minimize_to_tray;
            }

            // Start embedded native Rust 24/7 server unless Windows Service is already running.
            // If Windows Service IS installed, automatically check whether its binary in ProgramData
            // is outdated compared to this newly installed Arma Commander Server version and upgrade it!
            let svc_initial = winservice::query_windows_service_status();
            let svc_outdated_initial = winservice::is_installed_service_binary_outdated(&state.data_dir);
            if svc_initial.installed && svc_outdated_initial {
                let port_up = state.port;
                let dir_up = state.data_dir.clone();
                let bind_err_up = state.bind_error.clone();
                let app_handle_up = app.handle().clone();
                let app_ver = app.package_info().version.to_string();
                std::thread::spawn(move || {
                    #[cfg(windows)]
                    match winservice::install_windows_service_elevated(port_up, &dir_up) {
                        Ok(st_after) => {
                            if !st_after.running {
                                let st_inner = app_handle_up.state::<ServerGuiRuntimeState>();
                                let new_tx = spawn_embedded_server(port_up, dir_up.clone(), bind_err_up.clone());
                                if let Ok(mut g) = st_inner.shutdown_tx.lock() {
                                    *g = Some(new_tx);
                                };
                            }
                        }
                        Err(err) => {
                            // Never leave the server offline if service upgrade failed or UAC was cancelled
                            let after = winservice::query_windows_service_status();
                            if !after.running {
                                let st_inner = app_handle_up.state::<ServerGuiRuntimeState>();
                                let new_tx = spawn_embedded_server(port_up, dir_up.clone(), bind_err_up.clone());
                                if let Ok(mut g) = st_inner.shutdown_tx.lock() {
                                    *g = Some(new_tx);
                                };
                            }
                            winservice::show_windows_message_box(
                                "Обновление Службы Windows Arma Commander Server",
                                &format!(
                                    "Не удалось автоматически обновить бинарник фоновой Службы Windows до v{app_ver}:\n{err}\n\nВстроенный сервер v{app_ver} запущен автоматически, чтобы панель оставалась в сети. Повторить обновление службы можно через правый клик по значку в трее."
                                ),
                                true,
                            );
                        }
                    }
                });
            } else if !svc_initial.running {
                let tx = spawn_embedded_server(
                    state.port,
                    state.data_dir.clone(),
                    state.bind_error.clone(),
                );
                if let Ok(mut g) = state.shutdown_tx.lock() {
                    *g = Some(tx);
                }
            }

            // Build rich dynamic System Tray menu
            let status_item = MenuItem::with_id(
                app,
                "status",
                format!("● Запуск • Порт {} • Проверка MySQL...", state.port),
                false,
                None::<&str>,
            )?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let show_item = MenuItem::with_id(app, "show", "Открыть панель управления", true, None::<&str>)?;
            let hide_item = MenuItem::with_id(app, "hide", "Свернуть в трей", true, None::<&str>)?;
            let logs_item = MenuItem::with_id(app, "open_logs", "Открыть папку данных и логи", true, None::<&str>)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let autostart_item = CheckMenuItem::with_id(
                app,
                "toggle_autostart",
                "Запускать при старте Windows",
                true,
                saved.open_at_login,
                None::<&str>,
            )?;
            let service_item = MenuItem::with_id(
                app,
                "toggle_service",
                if svc_initial.installed {
                    "Удалить службу Windows (ArmaCommanderServer)"
                } else {
                    "Установить как службу Windows (до входа в ПК)"
                },
                true,
                None::<&str>,
            )?;
            let sep3 = PredefinedMenuItem::separator(app)?;
            let restart_item = MenuItem::with_id(app, "restart", "Перезапустить сервер", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;

            let menu = Menu::with_items(
                app,
                &[
                    &status_item,
                    &sep1,
                    &show_item,
                    &hide_item,
                    &logs_item,
                    &sep2,
                    &autostart_item,
                    &service_item,
                    &sep3,
                    &restart_item,
                    &quit_item,
                ],
            )?;

            let status_item_bg = status_item.clone();
            let service_item_bg = service_item.clone();
            let autostart_item_click = autostart_item.clone();
            let service_item_click = service_item.clone();
            let port_bg = state.port;
            let client_bg = state.http_client.clone();

            let tray = TrayIconBuilder::with_id("server-tray")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip(format!("Arma Commander Server • Порт {}", state.port))
                .menu(&menu)
                .on_menu_event(move |app, event| {
                    let st = app.state::<ServerGuiRuntimeState>();
                    match event.id.as_ref() {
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
                            let _ = arma_trim_memory();
                        }
                        "open_logs" => {
                            open_data_folder(&st.data_dir);
                        }
                        "toggle_autostart" => {
                            let cur = autostart::get_launch_settings(&st.data_dir);
                            let next = autostart::apply_launch_settings(
                                &st.data_dir,
                                Some(!cur.open_at_login),
                                Some(true),
                                None,
                            );
                            let _ = autostart_item_click.set_checked(next.open_at_login);
                        }
                        "toggle_service" => {
                            let port_now = st.port;
                            let dir_now = st.data_dir.clone();
                            let bind_err_arc = st.bind_error.clone();
                            let srv_item = service_item_click.clone();
                            let app_handle = app.clone();
                            std::thread::spawn(move || {
                                let cur_svc = winservice::query_windows_service_status();
                                let needs_binary_upgrade =
                                    cur_svc.installed && winservice::is_installed_service_binary_outdated(&dir_now);
                                if cur_svc.installed && !needs_binary_upgrade {
                                    #[cfg(windows)]
                                    match winservice::uninstall_windows_service_elevated() {
                                        Ok(()) => {
                                            // Restart embedded in-process server now that Windows Service is removed
                                            let st_inner = app_handle.state::<ServerGuiRuntimeState>();
                                            let new_tx = spawn_embedded_server(port_now, dir_now.clone(), bind_err_arc.clone());
                                            if let Ok(mut g) = st_inner.shutdown_tx.lock() {
                                                *g = Some(new_tx);
                                            }
                                            winservice::show_windows_message_box(
                                                "Arma Commander Server — Служба Windows",
                                                "Служба Windows «ArmaCommanderServer» успешно остановлена и удалена.\n\nВстроенный сервер продолжил работу в обычном режиме (в трее).",
                                                false,
                                            );
                                        }
                                        Err(err) => {
                                            winservice::show_windows_message_box(
                                                "Ошибка удаления службы Windows",
                                                &err,
                                                true,
                                            );
                                        }
                                    }
                                } else {
                                    // Stop in-process server first so the Windows Service binds port cleanly
                                    let st_inner = app_handle.state::<ServerGuiRuntimeState>();
                                    if let Ok(mut g) = st_inner.shutdown_tx.lock() {
                                        if let Some(tx) = g.take() {
                                            let _ = tx.send(true);
                                        }
                                    }
                                    std::thread::sleep(std::time::Duration::from_millis(800));
                                    #[cfg(windows)]
                                    match winservice::install_windows_service_elevated(port_now, &dir_now) {
                                        Ok(st_after) => {
                                            let state_label = if st_after.running {
                                                "УСТАНОВЛЕНА и ЗАПУЩЕНА (Работает)"
                                            } else {
                                                "УСТАНОВЛЕНА (запускается...)"
                                            };
                                            winservice::show_windows_message_box(
                                                "Arma Commander Server — Служба Windows",
                                                &format!(
                                                    "Служба Windows «{}» ({}) успешно {}!\n\nТеперь сервер работает 24/7 автоматически после перезагрузки ПК даже до входа пользователя.\n\nПроверить можно в: Диспетчер задач → Службы → {}",
                                                    winservice::WINDOWS_SERVICE_DISPLAY,
                                                    winservice::WINDOWS_SERVICE_NAME,
                                                    state_label,
                                                    winservice::WINDOWS_SERVICE_NAME
                                                ),
                                                false,
                                            );
                                        }
                                        Err(err) => {
                                            // Restore embedded server so admin is not left offline
                                            let new_tx = spawn_embedded_server(port_now, dir_now.clone(), bind_err_arc.clone());
                                            if let Ok(mut g) = st_inner.shutdown_tx.lock() {
                                                *g = Some(new_tx);
                                            }
                                            winservice::show_windows_message_box(
                                                "Ошибка установки службы Windows",
                                                &err,
                                                true,
                                            );
                                        }
                                    }
                                }
                                let after = winservice::query_windows_service_status();
                                let _ = srv_item.set_text(if after.installed {
                                    "Удалить службу Windows (ArmaCommanderServer)"
                                } else {
                                    "Установить как службу Windows (до входа в ПК)"
                                });
                            });
                        }
                        "restart" => {
                            if let Ok(mut g) = st.shutdown_tx.lock() {
                                if let Some(tx) = g.take() {
                                    let _ = tx.send(true);
                                }
                            }
                            app.restart();
                        }
                        "quit" => {
                            if let Ok(mut g) = st.shutdown_tx.lock() {
                                if let Some(tx) = g.take() {
                                    let _ = tx.send(true);
                                }
                            }
                            app.exit(0);
                        }
                        _ => {}
                    }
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

            // Live tray status updater (every 5 seconds) + periodic working set trim (every 10 min)
            let tray_handle = tray.clone();
            let app_ver_bg = app.package_info().version.to_string();
            let data_dir_bg = state.data_dir.clone();
            tauri::async_runtime::spawn(async move {
                let health_url = format!("http://127.0.0.1:{port_bg}/api/health");
                let mut ticker = tokio::time::interval(std::time::Duration::from_secs(5));
                let mut ticks: u64 = 0;
                let mut cached_svc_outdated = false;
                loop {
                    ticker.tick().await;
                    ticks = ticks.wrapping_add(1);
                    if ticks % 120 == 0 {
                        let _ = arma_trim_memory();
                    }
                    // Run synchronous sc.exe / SHA-256 disk checks on the blocking threadpool so
                    // the embedded Axum server and HTTP bridge on Tokio workers are NEVER stalled!
                    let check_hash_now = ticks == 1 || ticks % 12 == 0;
                    let dir_for_check = data_dir_bg.clone();
                    let (svc, outdated_opt) = tokio::task::spawn_blocking(move || {
                        let svc = winservice::query_windows_service_status();
                        let outdated = if check_hash_now {
                            Some(winservice::is_installed_service_binary_outdated_known(
                                &dir_for_check,
                                svc.installed,
                            ))
                        } else {
                            None
                        };
                        (svc, outdated)
                    })
                    .await
                    .unwrap_or_else(|_| {
                        (
                            winservice::WindowsServiceStatus {
                                installed: false,
                                running: false,
                                service_name: winservice::WINDOWS_SERVICE_NAME.to_string(),
                                binary_path: String::new(),
                            },
                            None,
                        )
                    });
                    if let Some(outdated_val) = outdated_opt {
                        cached_svc_outdated = outdated_val;
                    }
                    let svc_outdated = svc.installed && cached_svc_outdated;
                    let label = match client_bg.get(&health_url).timeout(std::time::Duration::from_secs(4)).send().await {
                        Ok(resp) if resp.status().is_success() => {
                            let json_val: serde_json::Value = resp.json().await.unwrap_or_default();
                            let mysql_ok = json_val
                                .get("mysqlConnected")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false);
                            let running_ver = json_val
                                .get("version")
                                .and_then(|v| v.as_str())
                                .unwrap_or(&app_ver_bg);
                            let db_txt = if mysql_ok { "MySQL OK" } else { "MySQL: не подключена" };
                            let mode_txt = if svc.running {
                                format!("Служба v{running_ver}")
                            } else {
                                format!("Онлайн v{running_ver}")
                            };
                            format!("● {mode_txt} • Порт {port_bg} • {db_txt}")
                        }
                        _ => format!("○ Оффлайн • Порт {port_bg}"),
                    };
                    let _ = status_item_bg.set_text(&label);
                    let _ = tray_handle.set_tooltip(Some(&format!("Arma Commander Server — {label}")));
                    let _ = service_item_bg.set_text(if svc.installed {
                        if svc_outdated {
                            "⟳ Обновить бинарник Службы Windows до текущей версии"
                        } else if svc.running {
                            "Удалить службу Windows (активна)"
                        } else {
                            "Удалить службу Windows (остановлена)"
                        }
                    } else {
                        "Установить как службу Windows (до входа в ПК)"
                    });
                }
            });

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
                    .state::<ServerGuiRuntimeState>()
                    .minimize_to_tray
                    .lock()
                    .map(|g| *g)
                    .unwrap_or(true);
                if hide_instead {
                    api.prevent_close();
                    let _ = window.hide();
                    let _ = arma_trim_memory();
                }
            }
        })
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
        .expect("error while running Arma Commander 2.0 Server");
}
