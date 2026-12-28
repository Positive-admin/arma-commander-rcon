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

#[cfg(windows)]
pub fn show_windows_message_box(title: &str, text: &str, is_error: bool) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        MessageBoxW, MB_ICONERROR, MB_ICONINFORMATION, MB_OK, MB_TOPMOST,
    };
    let mut title_w: Vec<u16> = title.encode_utf16().collect();
    title_w.push(0);
    let mut text_w: Vec<u16> = text.encode_utf16().collect();
    text_w.push(0);
    let flags = MB_OK | MB_TOPMOST | if is_error { MB_ICONERROR } else { MB_ICONINFORMATION };
    unsafe {
        MessageBoxW(std::ptr::null_mut(), text_w.as_ptr(), title_w.as_ptr(), flags);
    }
}

#[cfg(not(windows))]
pub fn show_windows_message_box(_title: &str, _text: &str, _is_error: bool) {}

pub fn resolve_packaged_sidecar_binary_path() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let candidates = [
                exe_dir.join("arma-commander-server.exe"),
                exe_dir.join("arma-commander-server-x86_64-pc-windows-msvc.exe"),
                exe_dir.join("binaries").join("arma-commander-server.exe"),
                exe_dir
                    .join("binaries")
                    .join("arma-commander-server-x86_64-pc-windows-msvc.exe"),
            ];
            for c in candidates {
                if c.exists() {
                    return Some(c);
                }
            }
        }
    }
    None
}

pub fn resolve_service_binary_path() -> Option<PathBuf> {
    if let Some(packaged) = resolve_packaged_sidecar_binary_path() {
        return Some(packaged);
    }
    let fallback = PathBuf::from("C:\\ProgramData\\ArmaCommanderServer\\arma-commander-server.exe");
    if fallback.exists() {
        return Some(fallback);
    }
    None
}

fn compute_file_sha256(path: &Path) -> Option<[u8; 32]> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let mut file = std::fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = file.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    Some(out)
}

/// Returns `true` when the Windows Service `ArmaCommanderServer` is installed, a newer packaged
/// sidecar binary exists next to `Arma Commander Server`, and `data_dir\arma-commander-server.exe`
/// has a different SHA-256 hash (meaning the service is still running an older release binary!).
pub fn is_installed_service_binary_outdated_known(data_dir: &Path, svc_installed: bool) -> bool {
    use std::sync::OnceLock;
    static PACKAGED_HASH: OnceLock<Option<(PathBuf, [u8; 32])>> = OnceLock::new();

    if !svc_installed {
        return false;
    }
    let packaged = PACKAGED_HASH.get_or_init(|| {
        let src_bin = resolve_packaged_sidecar_binary_path()?;
        let hash = compute_file_sha256(&src_bin)?;
        Some((src_bin, hash))
    });
    let Some((src_bin, src_hash)) = packaged.as_ref() else {
        return false;
    };
    let svc_bin = data_dir.join("arma-commander-server.exe");
    if src_bin == &svc_bin {
        return false;
    }
    let Some(svc_hash) = compute_file_sha256(&svc_bin) else {
        return true;
    };
    src_hash != &svc_hash
}

pub fn is_installed_service_binary_outdated(data_dir: &Path) -> bool {
    let svc = query_windows_service_status();
    is_installed_service_binary_outdated_known(data_dir, svc.installed)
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
            let running = text.contains("RUNNING") || text.contains("START_PENDING");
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

/// Installs & starts `ArmaCommanderServer` as a native Windows Service (Start=Automatic, runs BEFORE user login).
/// Copies `arma-commander-server.exe` into `data_dir` (e.g. `C:\ProgramData\ArmaCommanderServer\`) so LocalSystem
/// always has access with zero space/profile issues, and uses native `New-Service` (Win32 CreateServiceW API)
/// instead of fragile `sc.exe` command-line quoting in PowerShell 5.1.
#[cfg(windows)]
pub fn install_windows_service_elevated(port: u16, data_dir: &Path) -> Result<WindowsServiceStatus, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    let src_bin = resolve_service_binary_path().ok_or_else(|| {
        "Не найден файл arma-commander-server.exe рядом с программой Arma Commander Server.".to_string()
    })?;

    let _ = std::fs::create_dir_all(data_dir);
    let svc_bin = data_dir.join("arma-commander-server.exe");
    let log_path = data_dir.join("service-install.log");

    let src_bin_ps = src_bin.to_string_lossy().replace('\'', "''");
    let svc_bin_ps = svc_bin.to_string_lossy().replace('\'', "''");
    let data_ps = data_dir.to_string_lossy().replace('\'', "''");
    let log_ps = log_path.to_string_lossy().replace('\'', "''");

    let script = format!(
        "\u{FEFF}$ErrorActionPreference = 'Stop'
$log = '{log}'
function Log($m) {{
  Add-Content -LiteralPath $log -Value ('[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + $m) -Encoding UTF8
}}
try {{
  New-Item -ItemType Directory -Force -Path '{data}' | Out-Null
  Set-Content -LiteralPath $log -Value '' -Encoding UTF8
  Log 'Начало установки/обновления службы {svc}...'

  # Clean up leftover renamed binaries from any previous upgrades
  Get-ChildItem -LiteralPath '{data}' -Filter 'arma-commander-server.exe.old*' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue

  $existing = Get-Service -Name '{svc}' -ErrorAction SilentlyContinue
  if ($existing) {{
    Log ('Найдена существующая служба (статус: ' + $existing.Status + ') — останавливаем...')
    try {{ Stop-Service -Name '{svc}' -Force -ErrorAction SilentlyContinue }} catch {{}}
    for ($i = 0; $i -lt 12; $i++) {{
      $stNow = (Get-Service -Name '{svc}' -ErrorAction SilentlyContinue).Status
      if ($stNow -eq 'Stopped' -or -not $stNow) {{ break }}
      Start-Sleep -Milliseconds 500
    }}
  }}

  # Ensure no lingering arma-commander-server.exe holds a file lock (critical when upgrading older builds with open SSE/WS streams)
  $procs = Get-Process -Name 'arma-commander-server' -ErrorAction SilentlyContinue
  if ($procs) {{
    Log ('Принудительное завершение оставшихся процессов arma-commander-server (' + $procs.Count + ')...')
    try {{ $procs | Stop-Process -Force -ErrorAction SilentlyContinue }} catch {{}}
    try {{ & taskkill.exe /F /T /IM arma-commander-server.exe 2>$null | Out-Null }} catch {{}}
    for ($i = 0; $i -lt 10; $i++) {{
      if (-not (Get-Process -Name 'arma-commander-server' -ErrorAction SilentlyContinue)) {{ break }}
      Start-Sleep -Milliseconds 500
    }}
  }}

  if ('{src_bin}' -ne '{svc_bin}') {{
    Log 'Копирование бинарника службы в {svc_bin}...'
    $copied = $false
    $lastErr = ''
    for ($try = 1; $try -le 5; $try++) {{
      try {{
        Copy-Item -LiteralPath '{src_bin}' -Destination '{svc_bin}' -Force
        $copied = $true
        break
      }} catch {{
        $lastErr = $_.Exception.Message
        Log ('Попытка копирования ' + $try + '/5 не удалась: ' + $lastErr)
        # Windows always allows renaming a locked/scanned executable aside so the new binary can be placed cleanly
        if ($try -ge 2 -and (Test-Path -LiteralPath '{svc_bin}')) {{
          $backupPath = '{svc_bin}.old.' + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() + '.' + $try
          try {{
            Move-Item -LiteralPath '{svc_bin}' -Destination $backupPath -Force
            Log ('Старый занятый файл перемещён в ' + $backupPath)
          }} catch {{}}
        }}
        Start-Sleep -Milliseconds 800
      }}
    }}
    if (-not $copied) {{
      throw $lastErr
    }}
  }}

  $binPathName = '\"{svc_bin}\" --service --port {port} --data-dir \"{data}\"'
  $existingNow = Get-Service -Name '{svc}' -ErrorAction SilentlyContinue
  $keepExisting = $false
  if ($existingNow) {{
    $curImagePath = ''
    try {{
      $curImagePath = [string](Get-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\{svc}' -Name ImagePath -ErrorAction SilentlyContinue).ImagePath
    }} catch {{}}
    if ($curImagePath.Trim() -eq $binPathName.Trim()) {{
      Log 'Конфигурация службы уже актуальна — обновляем бинарник без пересоздания службы.'
      try {{ Set-Service -Name '{svc}' -StartupType Automatic -ErrorAction SilentlyContinue }} catch {{}}
      $keepExisting = $true
    }} else {{
      Log ('Путь службы изменился (' + $curImagePath + ') — пересоздаём службу...')
      & sc.exe delete '{svc}' | Out-Null
      for ($i = 0; $i -lt 12; $i++) {{
        if (-not (Get-Service -Name '{svc}' -ErrorAction SilentlyContinue)) {{ break }}
        Start-Sleep -Milliseconds 500
      }}
    }}
  }}

  if (-not $keepExisting) {{
    Log ('Создание службы: ' + $binPathName)
    New-Service -Name '{svc}' -BinaryPathName $binPathName -DisplayName '{disp}' -Description 'Arma Commander Native Rust 24/7 RCON & MariaDB Control Server' -StartupType Automatic | Out-Null
  }}

  Log 'Настройка автоперезапуска службы при сбоях...'
  & sc.exe failure '{svc}' reset= 86400 actions= restart/5000/restart/10000/restart/30000 | Out-Null

  Log 'Открытие входящего порта TCP {port} в Брандмауэре Windows для службы...'
  try {{
    & netsh advfirewall firewall delete rule name=\"Arma Commander Server (TCP {port})\" | Out-Null
    & netsh advfirewall firewall add rule name=\"Arma Commander Server (TCP {port})\" dir=in action=allow protocol=TCP localport={port} profile=any | Out-Null
    & netsh advfirewall firewall delete rule name=\"Arma Commander Server Service\" | Out-Null
    & netsh advfirewall firewall add rule name=\"Arma Commander Server Service\" dir=in action=allow program=\"{svc_bin}\" profile=any | Out-Null
    & netsh advfirewall firewall delete rule name=\"Arma Commander Server Service (Out)\" | Out-Null
    & netsh advfirewall firewall add rule name=\"Arma Commander Server Service (Out)\" dir=out action=allow program=\"{svc_bin}\" profile=any | Out-Null
  }} catch {{
    Log ('Предупреждение Брандмауэра: ' + $_.Exception.Message)
  }}

  Log 'Запуск службы {svc}...'
  Start-Service -Name '{svc}'
  for ($i = 0; $i -lt 10; $i++) {{
    $st = (Get-Service -Name '{svc}' -ErrorAction SilentlyContinue).Status
    if ($st -eq 'Running') {{ break }}
    Start-Sleep -Milliseconds 500
  }}
  $st = (Get-Service -Name '{svc}').Status
  Log ('Готово! Текущий статус службы: ' + $st)
  exit 0
}} catch {{
  Log ('ОШИБКА: ' + $_.Exception.Message)
  exit 1
}}
",
        svc = WINDOWS_SERVICE_NAME,
        disp = WINDOWS_SERVICE_DISPLAY,
        src_bin = src_bin_ps,
        svc_bin = svc_bin_ps,
        port = port,
        data = data_ps,
        log = log_ps,
    );

    let script_path = std::env::temp_dir().join("install-arma-commander-service.ps1");
    std::fs::write(&script_path, script).map_err(|e| format!("Не удалось создать скрипт установки: {e}"))?;

    let launcher_cmd = format!(
        "$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','{}'; exit $p.ExitCode",
        script_path.to_string_lossy().replace('\'', "''")
    );

    let out = Command::new("powershell.exe")
        .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &launcher_cmd])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("Не удалось запросить права администратора (UAC): {e}"))?;

    let _ = std::fs::remove_file(&script_path);

    // Wait briefly for Windows SCM to settle
    let mut final_status = query_windows_service_status();
    for _ in 0..6 {
        if final_status.installed && final_status.running {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(500));
        final_status = query_windows_service_status();
    }

    if !out.status.success() || !final_status.installed {
        let log_tail = std::fs::read_to_string(&log_path)
            .ok()
            .and_then(|s| s.lines().rev().find(|l| !l.trim().is_empty()).map(|l| l.to_string()))
            .unwrap_or_default();
        return Err(if log_tail.is_empty() {
            format!(
                "Установка службы не выполнена (отменено UAC или нет прав администратора). Лог: {}",
                log_path.to_string_lossy()
            )
        } else {
            format!("{log_tail}\n\nПодробный лог: {}", log_path.to_string_lossy())
        });
    }

    Ok(final_status)
}

#[cfg(windows)]
pub fn uninstall_windows_service_elevated() -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    let script = format!(
        "\u{FEFF}$ErrorActionPreference = 'SilentlyContinue'
Stop-Service -Name '{svc}' -Force
for ($i = 0; $i -lt 8; $i++) {{
  $st = (Get-Service -Name '{svc}').Status
  if ($st -eq 'Stopped' -or -not $st) {{ break }}
  Start-Sleep -Milliseconds 500
}}
Get-Process -Name 'arma-commander-server' | Stop-Process -Force
& taskkill.exe /F /T /IM arma-commander-server.exe 2>$null | Out-Null
Start-Sleep -Seconds 1
& sc.exe delete '{svc}' | Out-Null
Start-Sleep -Seconds 1
exit 0
",
        svc = WINDOWS_SERVICE_NAME,
    );
    let script_path = std::env::temp_dir().join("uninstall-arma-commander-service.ps1");
    std::fs::write(&script_path, script).map_err(|e| e.to_string())?;

    let launcher_cmd = format!(
        "$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','{}'; exit $p.ExitCode",
        script_path.to_string_lossy().replace('\'', "''")
    );

    let out = Command::new("powershell.exe")
        .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &launcher_cmd])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("Не удалось запросить права администратора: {e}"))?;

    let _ = std::fs::remove_file(&script_path);
    if !out.status.success() {
        return Err("Удаление службы было отменено или не получило права администратора".into());
    }
    Ok(())
}
