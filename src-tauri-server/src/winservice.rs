use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;

pub const WINDOWS_SERVICE_NAME: &str = "ArmaCommanderServer";
pub const WINDOWS_SERVICE_DISPLAY: &str = "Arma Commander Server 24/7";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsServiceStatus {
    pub installed: bool,
    pub running: bool,
    pub service_name: String,
    pub binary_path: String,
}

pub fn resolve_service_binary_path() -> Option<PathBuf> {
    let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let candidates = [
        exe_dir.join("arma-commander-server.exe"),
        exe_dir.join("arma-commander-server-x86_64-pc-windows-msvc.exe"),
        exe_dir.join("binaries").join("arma-commander-server.exe"),
    ];
    for c in candidates {
        if c.exists() {
            return Some(c);
        }
    }
    None
}

#[cfg(windows)]
pub fn query_windows_service_status() -> WindowsServiceStatus {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    let bin = resolve_service_binary_path()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();

    let out = Command::new("sc.exe")
        .args(["query", WINDOWS_SERVICE_NAME])
        .creation_flags(CREATE_NO_WINDOW)
        .output();

    match out {
        Ok(res) if res.status.success() => {
            let text = String::from_utf8_lossy(&res.stdout).to_ascii_uppercase();
            let running = text.contains("RUNNING");
            WindowsServiceStatus {
                installed: true,
                running,
                service_name: WINDOWS_SERVICE_NAME.to_string(),
                binary_path: bin,
            }
        }
        _ => WindowsServiceStatus {
            installed: false,
            running: false,
            service_name: WINDOWS_SERVICE_NAME.to_string(),
            binary_path: bin,
        },
    }
}

#[cfg(not(windows))]
pub fn query_windows_service_status() -> WindowsServiceStatus {
    WindowsServiceStatus {
        installed: false,
        running: false,
        service_name: WINDOWS_SERVICE_NAME.to_string(),
        binary_path: String::new(),
    }
}

/// Installs & starts `ArmaCommander2Server` as a native Windows Service (Start=Auto, runs BEFORE user login)
/// via an elevated UAC PowerShell command.
#[cfg(windows)]
pub fn install_windows_service_elevated(port: u16, data_dir: &Path) -> Result<(), String> {
    let bin = resolve_service_binary_path()
        .ok_or_else(|| "Не найден файл arma-commander-server.exe рядом с программой".to_string())?;
    let bin_str = bin.to_string_lossy().replace('\'', "''");
    let data_str = data_dir.to_string_lossy().replace('\'', "''");

    let script = format!(
        r#"
$ErrorActionPreference = 'SilentlyContinue'
sc.exe stop "{svc}" | Out-Null
Start-Sleep -Seconds 1
sc.exe delete "{svc}" | Out-Null
Start-Sleep -Seconds 1
$binPath = '"{bin}" --service --port {port} --data-dir "{data}"'
sc.exe create "{svc}" binPath= $binPath start= auto DisplayName= "{disp}" | Out-Null
sc.exe description "{svc}" "Arma Commander 2.0 Native Rust 24/7 RCON & MariaDB Control Server" | Out-Null
sc.exe failure "{svc}" reset= 86400 actions= restart/5000/restart/10000/restart/30000 | Out-Null
sc.exe start "{svc}" | Out-Null
"#,
        svc = WINDOWS_SERVICE_NAME,
        disp = WINDOWS_SERVICE_DISPLAY,
        bin = bin_str,
        port = port,
        data = data_str,
    );

    let script_path = std::env::temp_dir().join("install-arma2-service.ps1");
    std::fs::write(&script_path, script).map_err(|e| e.to_string())?;

    let status = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-WindowStyle",
            "Hidden",
            "-Command",
            &format!(
                "Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile -ExecutionPolicy Bypass -File \"{}\"'",
                script_path.to_string_lossy()
            ),
        ])
        .status()
        .map_err(|e| format!("Не удалось запросить права администратора: {e}"))?;

    let _ = std::fs::remove_file(&script_path);
    if !status.success() {
        return Err("Установка службы была отменена или не получила права администратора".into());
    }
    Ok(())
}

#[cfg(windows)]
pub fn uninstall_windows_service_elevated() -> Result<(), String> {
    let script = format!(
        r#"
$ErrorActionPreference = 'SilentlyContinue'
sc.exe stop "{svc}" | Out-Null
Start-Sleep -Seconds 1
sc.exe delete "{svc}" | Out-Null
"#,
        svc = WINDOWS_SERVICE_NAME,
    );
    let script_path = std::env::temp_dir().join("uninstall-arma2-service.ps1");
    std::fs::write(&script_path, script).map_err(|e| e.to_string())?;

    let status = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-WindowStyle",
            "Hidden",
            "-Command",
            &format!(
                "Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile -ExecutionPolicy Bypass -File \"{}\"'",
                script_path.to_string_lossy()
            ),
        ])
        .status()
        .map_err(|e| format!("Не удалось запросить права администратора: {e}"))?;

    let _ = std::fs::remove_file(&script_path);
    if !status.success() {
        return Err("Удаление службы было отменено".into());
    }
    Ok(())
}
