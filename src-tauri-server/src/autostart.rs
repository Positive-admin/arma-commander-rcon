use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

const REG_RUN_VALUE_NAME: &str = "ArmaCommanderServer";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchSettingsState {
    pub success: bool,
    pub open_at_login: bool,
    pub start_minimized: bool,
    pub minimize_to_tray: bool,
    pub auto_start: bool,
    pub executable_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedUiPrefs {
    pub open_at_login: bool,
    pub start_minimized: bool,
    pub minimize_to_tray: bool,
}

impl Default for PersistedUiPrefs {
    fn default() -> Self {
        Self {
            open_at_login: false,
            start_minimized: true,
            minimize_to_tray: true,
        }
    }
}

fn prefs_file_path(config_dir: &PathBuf) -> PathBuf {
    config_dir.join("server-launch-settings.json")
}

fn load_prefs(config_dir: &PathBuf) -> PersistedUiPrefs {
    fs::read_to_string(prefs_file_path(config_dir))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_prefs(config_dir: &PathBuf, prefs: &PersistedUiPrefs) {
    let _ = fs::create_dir_all(config_dir);
    if let Ok(json) = serde_json::to_string_pretty(prefs) {
        let _ = fs::write(prefs_file_path(config_dir), json);
    }
}

fn current_exe_string() -> String {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.to_str().map(|s| s.to_string()))
        .unwrap_or_default()
}

#[cfg(windows)]
fn read_registry_autostart() -> (bool, bool) {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let Ok(run_key) = hkcu.open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Run") else {
        return (false, false);
    };
    match run_key.get_value::<String, _>(REG_RUN_VALUE_NAME) {
        Ok(val) if !val.trim().is_empty() => {
            let minimized = val.to_ascii_lowercase().contains("--minimized");
            (true, minimized)
        }
        _ => (false, false),
    }
}

#[cfg(not(windows))]
fn read_registry_autostart() -> (bool, bool) {
    (false, false)
}

#[cfg(windows)]
fn write_registry_autostart(enabled: bool, start_minimized: bool) -> Result<(), String> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_SET_VALUE};
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (run_key, _) = hkcu
        .create_subkey_with_flags(
            "Software\\Microsoft\\Windows\\CurrentVersion\\Run",
            KEY_SET_VALUE,
        )
        .map_err(|e| format!("Registry open failed: {e}"))?;

    if enabled {
        let exe = current_exe_string();
        if exe.is_empty() {
            return Err("Unable to resolve executable path".into());
        }
        let cmd = if start_minimized {
            format!("\"{exe}\" --minimized")
        } else {
            format!("\"{exe}\"")
        };
        run_key
            .set_value(REG_RUN_VALUE_NAME, &cmd)
            .map_err(|e| format!("Registry write failed: {e}"))?;
    } else {
        let _ = run_key.delete_value(REG_RUN_VALUE_NAME);
    }
    Ok(())
}

#[cfg(not(windows))]
fn write_registry_autostart(_enabled: bool, _start_minimized: bool) -> Result<(), String> {
    Ok(())
}

pub fn get_launch_settings(config_dir: &PathBuf) -> LaunchSettingsState {
    let prefs = load_prefs(config_dir);
    let (reg_enabled, reg_minimized) = read_registry_autostart();
    LaunchSettingsState {
        success: true,
        open_at_login: reg_enabled,
        start_minimized: if reg_enabled { reg_minimized } else { prefs.start_minimized },
        minimize_to_tray: prefs.minimize_to_tray,
        auto_start: reg_enabled,
        executable_path: current_exe_string(),
        error: None,
    }
}

pub fn apply_launch_settings(
    config_dir: &PathBuf,
    open_at_login: Option<bool>,
    start_minimized: Option<bool>,
    minimize_to_tray: Option<bool>,
) -> LaunchSettingsState {
    let mut prefs = load_prefs(config_dir);
    let (reg_enabled, reg_minimized) = read_registry_autostart();

    let next_open = open_at_login.unwrap_or(reg_enabled);
    let next_minimized = if next_open {
        start_minimized.unwrap_or(reg_minimized || prefs.start_minimized)
    } else {
        false
    };
    let next_tray = minimize_to_tray.unwrap_or(prefs.minimize_to_tray);

    prefs.open_at_login = next_open;
    prefs.start_minimized = next_minimized;
    prefs.minimize_to_tray = next_tray;
    save_prefs(config_dir, &prefs);

    let err = write_registry_autostart(next_open, next_minimized).err();
    let (verified_enabled, verified_min) = read_registry_autostart();

    LaunchSettingsState {
        success: err.is_none(),
        open_at_login: verified_enabled,
        start_minimized: verified_min,
        minimize_to_tray: next_tray,
        auto_start: verified_enabled,
        executable_path: current_exe_string(),
        error: err,
    }
}
