use crate::auth::require_admin;
use crate::state::AppState;
use axum::{
    body::Body,
    extract::{Path as AxumPath, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::Engine;
use chrono::Utc;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha512};
use std::path::{Path, PathBuf};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAssetInfo {
    pub name: String,
    pub size: u64,
    pub modified_at: String,
}

pub fn is_safe_update_asset_filename(name: &str) -> bool {
    if name.is_empty() || name.len() > 180 {
        return false;
    }
    if name.contains("..") || name.contains('/') || name.contains('\\') || name.contains('\0') {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    let valid_ext = lower.ends_with(".exe")
        || lower.ends_with(".blockmap")
        || lower.ends_with(".yml")
        || lower.ends_with(".msi")
        || lower.ends_with(".apk")
        || lower.ends_with(".zip");
    if !valid_ext {
        return false;
    }
    name.chars()
        .all(|c| c.is_ascii_alphanumeric() || "._- ".contains(c))
}

fn compute_sha512_base64_and_size(path: &Path) -> Result<(String, u64), std::io::Error> {
    let bytes = std::fs::read(path)?;
    let size = bytes.len() as u64;
    let hash = Sha512::digest(&bytes);
    let b64 = base64::engine::general_purpose::STANDARD.encode(hash);
    Ok((b64, size))
}

fn extract_semver_from_filename(name: &str) -> Option<String> {
    for seg in name.split(['-', '_']) {
        let cleaned = seg
            .trim_end_matches(".exe")
            .trim_end_matches(".msi")
            .trim_end_matches(".apk")
            .trim_end_matches(".blockmap");
        let nums: Vec<&str> = cleaned.split('.').collect();
        if nums.len() == 3
            && nums
                .iter()
                .all(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()))
        {
            return Some(cleaned.to_string());
        }
    }
    None
}

pub fn generate_channel_manifest_yaml(updates_dir: &Path, channel: &str) -> Option<String> {
    let entries = std::fs::read_dir(updates_dir).ok()?;
    let is_server = channel.eq_ignore_ascii_case("server");
    let mut best: Option<(String, PathBuf, std::time::SystemTime)> = None;

    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let lower = name.to_ascii_lowercase();
        if !lower.ends_with(".exe") || lower.contains("portable") {
            continue;
        }
        let matches_channel = if is_server {
            lower.contains("server")
        } else {
            !lower.contains("server")
        };
        if !matches_channel {
            continue;
        }
        let modified = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .unwrap_or(std::time::UNIX_EPOCH);
        if best.as_ref().map(|b| modified > b.2).unwrap_or(true) {
            best = Some((name, entry.path(), modified));
        }
    }

    let (file_name, file_path, _) = best?;
    let (sha512, size) = compute_sha512_base64_and_size(&file_path).ok()?;
    let version = extract_semver_from_filename(&file_name).unwrap_or_else(|| "2.0.0".to_string());
    let release_date = Utc::now().to_rfc3339();

    Some(format!(
        "version: {version}\nfiles:\n  - url: {file_name}\n    sha512: {sha512}\n    size: {size}\npath: {file_name}\nsha512: {sha512}\nreleaseDate: '{release_date}'\n"
    ))
}

fn collect_status_json(dir: &Path) -> serde_json::Value {
    let _ = std::fs::create_dir_all(dir);
    let mut files = Vec::new();
    let mut has_client_installer = false;
    let mut has_client_blockmap = false;
    let mut has_server_installer = false;
    let mut has_server_blockmap = false;
    let mut has_android_apk = false;
    let mut client_version = String::new();
    let mut server_version = String::new();
    let mut android_version = String::new();

    if let Ok(rd) = std::fs::read_dir(dir) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !is_safe_update_asset_filename(&name) {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if !meta.is_file() {
                    continue;
                }
                let lower = name.to_ascii_lowercase();
                if lower.ends_with(".exe") && !lower.contains("portable") {
                    if lower.contains("server") {
                        has_server_installer = true;
                        if let Some(v) = extract_semver_from_filename(&name) {
                            server_version = v;
                        }
                    } else {
                        has_client_installer = true;
                        if let Some(v) = extract_semver_from_filename(&name) {
                            client_version = v;
                        }
                    }
                } else if lower.ends_with(".apk") {
                    has_android_apk = true;
                    if let Some(v) = extract_semver_from_filename(&name) {
                        android_version = v;
                    }
                } else if lower.ends_with(".blockmap") {
                    if lower.contains("server") {
                        has_server_blockmap = true;
                    } else {
                        has_client_blockmap = true;
                    }
                }
                let modified_at = meta
                    .modified()
                    .ok()
                    .map(|t| chrono::DateTime::<Utc>::from(t).to_rfc3339())
                    .unwrap_or_default();
                files.push(UpdateAssetInfo {
                    name,
                    size: meta.len(),
                    modified_at,
                });
            }
        }
    }
    files.sort_by(|a, b| a.name.cmp(&b.name));

    json!({
        "success": true,
        "updatesDir": dir.to_string_lossy().to_string(),
        "files": files,
        "ready": has_client_installer || has_server_installer || has_android_apk,
        "clientReady": has_client_installer,
        "readyForClient": has_client_installer,
        "readyForClientDelta": has_client_installer,
        "clientDeltaReady": has_client_installer && has_client_blockmap,
        "clientVersion": client_version,
        "serverReady": has_server_installer,
        "readyForServer": has_server_installer,
        "readyForServerDelta": has_server_installer,
        "serverDeltaReady": has_server_installer && has_server_blockmap,
        "serverVersion": server_version,
        "androidReady": has_android_apk,
        "androidVersion": android_version,
    })
}

pub async fn updates_status_handler(State(state): State<AppState>) -> impl IntoResponse {
    Json(collect_status_json(&state.updates_dir))
}

#[derive(Debug, Deserialize)]
pub struct UploadQuery {
    pub filename: Option<String>,
}

/// Streams uploaded release artifacts (`.exe`, `.blockmap`, `.yml`) directly to disk without buffering in RAM.
pub async fn upload_update_asset(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<UploadQuery>,
    body: Body,
) -> Response {
    if let Err((code, msg)) = require_admin(&state, &headers, Some("master_or_senior")).await {
        return (code, Json(json!({ "success": false, "error": msg }))).into_response();
    }

    let raw_name = headers
        .get("x-update-filename")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
        .or(q.filename)
        .unwrap_or_default();
    let filename = raw_name.trim().to_string();

    if !is_safe_update_asset_filename(&filename) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "error": "Недопустимое имя файла обновления" })),
        )
            .into_response();
    }

    let _ = tokio::fs::create_dir_all(&state.updates_dir).await;
    let tmp_path = state.updates_dir.join(format!("{filename}.uploading"));
    let final_path = state.updates_dir.join(&filename);

    let Ok(mut file) = tokio::fs::File::create(&tmp_path).await else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "error": "Не удалось создать файл на диске" })),
        )
            .into_response();
    };

    let mut written: u64 = 0;
    let mut stream = body.into_data_stream();
    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(bytes) => {
                if file.write_all(&bytes).await.is_err() {
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "success": false, "error": "Ошибка записи файла обновления" })),
                    )
                        .into_response();
                }
                written += bytes.len() as u64;
            }
            Err(e) => {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "success": false, "error": format!("Ошибка чтения потока: {e}") })),
                )
                    .into_response();
            }
        }
    }
    let _ = file.flush().await;
    drop(file);

    if let Err(e) = tokio::fs::rename(&tmp_path, &final_path).await {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "error": format!("Ошибка сохранения файла: {e}") })),
        )
            .into_response();
    }

    let mut status = collect_status_json(&state.updates_dir);
    if let Some(obj) = status.as_object_mut() {
        obj.insert("filename".into(), json!(filename));
        obj.insert("size".into(), json!(written));
    }
    Json(status).into_response()
}

pub async fn delete_update_asset(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(filename): AxumPath<String>,
) -> Response {
    if let Err((code, msg)) = require_admin(&state, &headers, Some("master_or_senior")).await {
        return (code, Json(json!({ "success": false, "error": msg }))).into_response();
    }
    if !is_safe_update_asset_filename(&filename) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "error": "Недопустимое имя файла" })),
        )
            .into_response();
    }
    let target = state.updates_dir.join(&filename);
    let _ = tokio::fs::remove_file(target).await;
    let mut status = collect_status_json(&state.updates_dir);
    if let Some(obj) = status.as_object_mut() {
        obj.insert("deleted".into(), json!(filename));
    }
    Json(status).into_response()
}

pub async fn serve_update_asset(
    State(state): State<AppState>,
    AxumPath(filename): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    if !is_safe_update_asset_filename(&filename) {
        return (StatusCode::BAD_REQUEST, "Invalid update asset filename").into_response();
    }

    let file_path = state.updates_dir.join(&filename);

    if !file_path.exists()
        && (filename.eq_ignore_ascii_case("latest.yml")
            || filename.eq_ignore_ascii_case("server.yml"))
    {
        let channel = if filename.eq_ignore_ascii_case("server.yml") {
            "server"
        } else {
            "latest"
        };
        if let Some(yaml) = generate_channel_manifest_yaml(&state.updates_dir, channel) {
            return Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "text/yaml; charset=utf-8")
                .header(header::CACHE_CONTROL, "no-store")
                .body(Body::from(yaml))
                .unwrap();
        }
        return (StatusCode::NOT_FOUND, "Update manifest not available yet").into_response();
    }

    let Ok(meta) = tokio::fs::metadata(&file_path).await else {
        return (StatusCode::NOT_FOUND, "Asset not found").into_response();
    };
    let total_len = meta.len();
    let content_type = if filename.ends_with(".yml") {
        "text/yaml; charset=utf-8"
    } else {
        "application/octet-stream"
    };

    if let Some(range_hdr) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        if let Some(spec) = range_hdr.strip_prefix("bytes=") {
            let parts: Vec<&str> = spec.split('-').collect();
            if parts.len() == 2 {
                let start = parts[0].parse::<u64>().unwrap_or(0);
                let end = if parts[1].is_empty() {
                    total_len.saturating_sub(1)
                } else {
                    parts[1].parse::<u64>().unwrap_or(total_len.saturating_sub(1))
                }
                .min(total_len.saturating_sub(1));

                if start <= end && start < total_len {
                    let chunk_len = end - start + 1;
                    if let Ok(mut file) = tokio::fs::File::open(&file_path).await {
                        if file.seek(std::io::SeekFrom::Start(start)).await.is_ok() {
                            let mut buf = vec![0u8; chunk_len as usize];
                            if file.read_exact(&mut buf).await.is_ok() {
                                return Response::builder()
                                    .status(StatusCode::PARTIAL_CONTENT)
                                    .header(header::CONTENT_TYPE, content_type)
                                    .header(header::ACCEPT_RANGES, "bytes")
                                    .header(header::CONTENT_LENGTH, chunk_len.to_string())
                                    .header(
                                        header::CONTENT_RANGE,
                                        format!("bytes {start}-{end}/{total_len}"),
                                    )
                                    .body(Body::from(buf))
                                    .unwrap();
                            }
                        }
                    }
                } else {
                    return Response::builder()
                        .status(StatusCode::RANGE_NOT_SATISFIABLE)
                        .header(header::CONTENT_RANGE, format!("bytes */{total_len}"))
                        .body(Body::empty())
                        .unwrap();
                }
            }
        }
    }

    match tokio::fs::read(&file_path).await {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, content_type)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_LENGTH, HeaderValue::from(total_len))
            .body(Body::from(bytes))
            .unwrap(),
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "Failed to read asset").into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_update_asset_filenames() {
        assert!(is_safe_update_asset_filename("Arma-Commander-Setup-2.0.0.exe"));
        assert!(is_safe_update_asset_filename("Arma-Commander-Setup-2.0.0.exe.blockmap"));
        assert!(is_safe_update_asset_filename("latest.yml"));
        assert!(!is_safe_update_asset_filename("../secret.exe"));
        assert!(!is_safe_update_asset_filename("payload.bat"));
    }
}
