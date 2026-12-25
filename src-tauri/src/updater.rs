use base64::Engine;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha512};
use std::path::PathBuf;
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateManifest {
    pub version: String,
    pub file_path: String,
    pub sha512: Option<String>,
    pub size: Option<u64>,
    pub base_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub success: bool,
    pub available: bool,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub download_url: Option<String>,
    pub used_fallback: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn parse_simple_yaml_manifest(yaml: &str, base_url: &str) -> Option<UpdateManifest> {
    let mut version = None;
    let mut file_path = None;
    let mut sha512 = None;
    let mut size = None;

    for raw_line in yaml.lines() {
        let line = raw_line.trim();
        if let Some(rest) = line.strip_prefix("version:") {
            version = Some(rest.trim().trim_matches(|c| c == '\'' || c == '"').to_string());
        } else if let Some(rest) = line.strip_prefix("path:") {
            file_path = Some(rest.trim().trim_matches(|c| c == '\'' || c == '"').to_string());
        } else if file_path.is_none() {
            if let Some(rest) = line.strip_prefix("- url:") {
                file_path = Some(rest.trim().trim_matches(|c| c == '\'' || c == '"').to_string());
            }
        }
        if let Some(rest) = line.strip_prefix("sha512:") {
            sha512 = Some(rest.trim().trim_matches(|c| c == '\'' || c == '"').to_string());
        } else if let Some(rest) = line.strip_prefix("size:") {
            size = rest.trim().parse::<u64>().ok();
        }
    }

    Some(UpdateManifest {
        version: version?,
        file_path: file_path?,
        sha512,
        size,
        base_url: base_url.trim_end_matches('/').to_string(),
    })
}

pub fn normalize_feed_base_url(raw_url: &str) -> Option<String> {
    let trimmed = raw_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.contains("github.com/") {
        // Convert https://github.com/OWNER/REPO(/releases...) -> releases/latest/download
        let parts: Vec<&str> = trimmed
            .trim_start_matches("https://")
            .trim_start_matches("http://")
            .split('/')
            .collect();
        if parts.len() >= 3 {
            let owner = parts[1];
            let repo = parts[2];
            if !owner.is_empty() && !repo.is_empty() && !owner.eq_ignore_ascii_case("YOUR_GITHUB_USERNAME") {
                return Some(format!(
                    "https://github.com/{owner}/{repo}/releases/latest/download"
                ));
            }
        }
        return None;
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        if trimmed.ends_with("/api/updates") {
            return Some(trimmed.to_string());
        }
        return Some(trimmed.to_string());
    }
    None
}

fn compare_semver(a: &str, b: &str) -> std::cmp::Ordering {
    let parse = |s: &str| -> Vec<u64> {
        s.trim()
            .trim_start_matches(['v', 'V'])
            .split('.')
            .map(|p| p.parse::<u64>().unwrap_or(0))
            .collect()
    };
    let va = parse(a);
    let vb = parse(b);
    let len = va.len().max(vb.len());
    for i in 0..len {
        let x = *va.get(i).unwrap_or(&0);
        let y = *vb.get(i).unwrap_or(&0);
        match x.cmp(&y) {
            std::cmp::Ordering::Equal => continue,
            ord => return ord,
        }
    }
    std::cmp::Ordering::Equal
}

fn build_updater_http_client(base_url: &str, timeout_secs: u64, user_agent: &str) -> Result<reqwest::Client, String> {
    let is_github = base_url.to_ascii_lowercase().contains("github.com")
        || base_url.to_ascii_lowercase().contains("githubusercontent.com");
    let mut builder = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .user_agent(user_agent);
    if !is_github {
        builder = builder.danger_accept_invalid_certs(true);
    }
    builder.build().map_err(|e| e.to_string())
}

async fn fetch_manifest_from_base(current_version: &str, base_url: &str) -> Result<UpdateManifest, String> {
    let client = build_updater_http_client(base_url, 20, &format!("ArmaCommander/{current_version}"))?;
    let manifest_url = format!("{}/latest.yml", base_url.trim_end_matches('/'));
    let resp = client
        .get(&manifest_url)
        .send()
        .await
        .map_err(|e| format!("Network error fetching {manifest_url}: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {} fetching {}", resp.status(), manifest_url));
    }
    let body = resp.text().await.map_err(|e| e.to_string())?;
    parse_simple_yaml_manifest(&body, base_url)
        .ok_or_else(|| "Invalid latest.yml manifest format".to_string())
}

pub async fn check_updates(
    app: &AppHandle,
    current_version: &str,
    primary_url: Option<String>,
    fallback_url: Option<String>,
) -> (UpdateCheckResult, Option<UpdateManifest>) {
    let primary_base = primary_url.as_deref().and_then(normalize_feed_base_url);
    let fallback_base = fallback_url.as_deref().and_then(normalize_feed_base_url);

    let mut used_fallback = false;
    let manifest_res = match (&primary_base, &fallback_base) {
        (Some(p), Some(f)) => match fetch_manifest_from_base(current_version, p).await {
            Ok(m) => Ok(m),
            Err(_) => {
                used_fallback = true;
                fetch_manifest_from_base(current_version, f).await
            }
        },
        (Some(p), None) => fetch_manifest_from_base(current_version, p).await,
        (None, Some(f)) => {
            used_fallback = true;
            fetch_manifest_from_base(current_version, f).await
        }
        (None, None) => Err("Не задан URL источника обновлений".to_string()),
    };

    match manifest_res {
        Ok(manifest) => {
            let is_newer = compare_semver(&manifest.version, current_version) == std::cmp::Ordering::Greater;
            let download_url = format!("{}/{}", manifest.base_url, manifest.file_path);
            if is_newer {
                let _ = app.emit(
                    "arma:update-available",
                    serde_json::json!({
                        "version": manifest.version,
                        "url": download_url,
                        "usedFallback": used_fallback
                    }),
                );
            } else {
                let _ = app.emit(
                    "arma:update-not-available",
                    serde_json::json!({ "version": current_version }),
                );
            }
            (
                UpdateCheckResult {
                    success: true,
                    available: is_newer,
                    current_version: current_version.to_string(),
                    latest_version: Some(manifest.version.clone()),
                    download_url: Some(download_url),
                    used_fallback,
                    error: None,
                },
                Some(manifest),
            )
        }
        Err(err) => {
            let _ = app.emit("arma:update-error", serde_json::json!({ "message": err }));
            (
                UpdateCheckResult {
                    success: false,
                    available: false,
                    current_version: current_version.to_string(),
                    latest_version: None,
                    download_url: None,
                    used_fallback,
                    error: Some(err),
                },
                None,
            )
        }
    }
}

pub async fn download_installer(
    app: &AppHandle,
    manifest: &UpdateManifest,
    download_dir: PathBuf,
) -> Result<PathBuf, String> {
    tokio::fs::create_dir_all(&download_dir)
        .await
        .map_err(|e| e.to_string())?;
    let safe_name = manifest
        .file_path
        .rsplit('/')
        .next()
        .unwrap_or("Arma-Commander-Setup.exe");
    let target_path = download_dir.join(safe_name);
    let url = format!("{}/{}", manifest.base_url, manifest.file_path);

    let client = build_updater_http_client(&url, 600, "ArmaCommander-Updater")?;

    let resp = client.get(&url).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {} downloading {url}", resp.status()));
    }
    let total = resp.content_length().or(manifest.size).unwrap_or(0);
    let mut file = tokio::fs::File::create(&target_path)
        .await
        .map_err(|e| e.to_string())?;
    let mut hasher = Sha512::new();
    let mut downloaded: u64 = 0;
    let mut stream = resp.bytes_stream();
    let mut last_emit = std::time::Instant::now();

    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|e| e.to_string())?;
        file.write_all(&bytes).await.map_err(|e| e.to_string())?;
        hasher.update(&bytes);
        downloaded += bytes.len() as u64;

        if last_emit.elapsed().as_millis() >= 120 || (total > 0 && downloaded >= total) {
            last_emit = std::time::Instant::now();
            let percent = if total > 0 {
                (downloaded as f64 / total as f64) * 100.0
            } else {
                0.0
            };
            let _ = app.emit(
                "arma:download-progress",
                serde_json::json!({
                    "percent": percent,
                    "transferred": downloaded,
                    "total": total,
                    "bytesPerSecond": 0
                }),
            );
        }
    }
    file.flush().await.map_err(|e| e.to_string())?;

    if let Some(expected_b64) = &manifest.sha512 {
        let actual_b64 = base64::engine::general_purpose::STANDARD.encode(hasher.finalize());
        if actual_b64 != expected_b64.trim() {
            let _ = tokio::fs::remove_file(&target_path).await;
            return Err("SHA-512 checksum mismatch for downloaded installer".into());
        }
    }

    let _ = app.emit(
        "arma:update-downloaded",
        serde_json::json!({
            "version": manifest.version,
            "path": target_path.to_string_lossy()
        }),
    );
    Ok(target_path)
}
