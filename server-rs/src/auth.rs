use crate::state::{AdminAccountRecord, AppState};
use axum::http::{HeaderMap, StatusCode};
use base64::Engine;
use chrono::Utc;
use hmac::{Hmac, Mac};
use scrypt::{scrypt, Params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

const SCRYPT_PREFIX: &str = "scrypt$v1$";
const SESSION_TTL_SECS: i64 = 30 * 24 * 3600; // 30 days

pub fn is_scrypt_hash(val: &str) -> bool {
    let s = val.trim();
    if !s.starts_with(SCRYPT_PREFIX) {
        return false;
    }
    let parts: Vec<&str> = s.split('$').collect();
    parts.len() == 4
        && parts[2].len() == 32
        && parts[3].len() == 64
        && parts[2].chars().all(|c| c.is_ascii_hexdigit())
        && parts[3].chars().all(|c| c.is_ascii_hexdigit())
}

/// Produces exact `scrypt$v1$<saltHex>$<derivedHex>` compatible with Node.js `crypto.scryptSync(N=16384, r=8, p=1, keylen=32)`.
pub fn hash_password_scrypt(password: &str) -> String {
    let trimmed = password;
    if trimmed.is_empty() {
        return String::new();
    }
    if is_scrypt_hash(trimmed) {
        return trimmed.to_string();
    }
    let mut salt_bytes = [0u8; 16];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut salt_bytes);
    let salt_hex = hex::encode(salt_bytes);
    let params = Params::new(14, 8, 1, 32).expect("valid scrypt params");
    let mut output = [0u8; 32];
    scrypt(trimmed.as_bytes(), salt_hex.as_bytes(), &params, &mut output)
        .expect("scrypt derivation failed");
    format!("{SCRYPT_PREFIX}{salt_hex}${}", hex::encode(output))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() || a.is_empty() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Verifies password against `scrypt$v1$`, legacy SHA-256 hex, or plaintext fallback (returning `needs_upgrade = true` for legacy hashes).
pub fn verify_password_against_stored(plain: &str, stored: &str) -> (bool, bool) {
    let raw = stored.trim();
    if plain.is_empty() || raw.is_empty() {
        return (false, false);
    }
    if is_scrypt_hash(raw) {
        let parts: Vec<&str> = raw.split('$').collect();
        let salt_hex = parts[2];
        let expected_hex = parts[3];
        let Ok(expected_bytes) = hex::decode(expected_hex) else {
            return (false, false);
        };
        let params = Params::new(14, 8, 1, 32).expect("valid scrypt params");
        let mut derived = [0u8; 32];
        if scrypt(plain.as_bytes(), salt_hex.as_bytes(), &params, &mut derived).is_err() {
            return (false, false);
        }
        return (constant_time_eq(&derived, &expected_bytes), false);
    }

    // Legacy SHA-256 or plaintext
    let input_sha = hex::encode(Sha256::digest(plain.as_bytes()));
    if constant_time_eq(raw.to_ascii_lowercase().as_bytes(), input_sha.as_bytes())
        || constant_time_eq(raw.as_bytes(), plain.as_bytes())
    {
        return (true, true);
    }
    (false, false)
}

#[derive(Debug, Serialize, Deserialize)]
struct SessionClaims {
    aid: String,
    login: String,
    role: String,
    exp: i64,
}

pub fn issue_session_token(admin: &AdminAccountRecord, secret: &str) -> String {
    let claims = SessionClaims {
        aid: admin.id.clone(),
        login: admin.login.clone(),
        role: admin.role.clone(),
        exp: Utc::now().timestamp() + SESSION_TTL_SECS,
    };
    let payload_json = serde_json::to_vec(&claims).unwrap_or_default();
    let payload_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload_json);

    let mut mac =
        HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key size");
    mac.update(payload_b64.as_bytes());
    let sig_b64 =
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("v2.{payload_b64}.{sig_b64}")
}

pub fn verify_session_token(token: &str, secret: &str) -> Option<(String, String, String)> {
    let parts: Vec<&str> = token.trim().split('.').collect();
    if parts.len() != 3 || parts[0] != "v2" {
        return None;
    }
    let payload_b64 = parts[1];
    let sig_b64 = parts[2];
    let sig_bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(sig_b64)
        .ok()?;
    let mut mac =
        HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key size");
    mac.update(payload_b64.as_bytes());
    mac.verify_slice(&sig_bytes).ok()?;

    let payload_bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload_b64)
        .ok()?;
    let claims: SessionClaims = serde_json::from_slice(&payload_bytes).ok()?;
    if claims.exp < Utc::now().timestamp() {
        return None;
    }
    Some((claims.aid, claims.login, claims.role))
}

pub fn extract_token_from_headers(headers: &HeaderMap) -> Option<String> {
    if let Some(tok) = headers.get("x-admin-token").and_then(|v| v.to_str().ok()) {
        let t = tok.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    if let Some(auth) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
        let a = auth.trim();
        if let Some(bearer) = a.strip_prefix("Bearer ").or_else(|| a.strip_prefix("bearer ")) {
            let t = bearer.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    None
}

pub async fn require_admin(
    state: &AppState,
    headers: &HeaderMap,
    required_role: Option<&str>,
) -> Result<AdminAccountRecord, (StatusCode, String)> {
    let token = extract_token_from_headers(headers).ok_or_else(|| {
        (
            StatusCode::UNAUTHORIZED,
            "Требуется авторизация: отсутствует токен сессии администратора".to_string(),
        )
    })?;

    let secret = state.session_secret_str().await;
    let (aid, _login, _role) = verify_session_token(&token, &secret).ok_or_else(|| {
        (
            StatusCode::UNAUTHORIZED,
            "Сессия недействительна или истекла. Выполните вход повторно.".to_string(),
        )
    })?;

    let admins = state.cached_admins.read().await;
    let admin = admins
        .iter()
        .find(|a| a.id == aid && a.is_active)
        .cloned()
        .ok_or_else(|| {
            (
                StatusCode::UNAUTHORIZED,
                "Учётная запись администратора не найдена или отключена".to_string(),
            )
        })?;

    match required_role {
        Some("master_only") if !admin.is_master() => Err((
            StatusCode::FORBIDDEN,
            "Операция доступна только Главному (Мастер) администратору".to_string(),
        )),
        Some("master_or_senior") if !admin.is_master_or_senior() => Err((
            StatusCode::FORBIDDEN,
            "Требуются права Старшего или Мастер-администратора".to_string(),
        )),
        _ => Ok(admin),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrypt_v1_roundtrip_and_legacy_sha256_upgrade() {
        let hashed = hash_password_scrypt("StrongPass!2026");
        assert!(is_scrypt_hash(&hashed));
        assert_eq!(verify_password_against_stored("StrongPass!2026", &hashed), (true, false));
        assert_eq!(verify_password_against_stored("WrongPass", &hashed), (false, false));

        let legacy_sha = hex::encode(Sha256::digest(b"LegacyPass123"));
        assert_eq!(
            verify_password_against_stored("LegacyPass123", &legacy_sha),
            (true, true)
        );
    }

    #[test]
    fn hmac_session_token_validates_and_rejects_tampering() {
        let admin = AdminAccountRecord {
            id: "admin-1".into(),
            login: "commander".into(),
            password_hash: String::new(),
            nickname: "Commander".into(),
            role: "master".into(),
            is_active: true,
            created_at: String::new(),
            last_login: String::new(),
            last_active_at: String::new(),
            must_change_credentials: false,
            can_manage_servers: true,
            remember_token: None,
            last_login_ip: None,
            last_login_device: None,
            permissions: serde_json::json!({}),
        };
        let token = issue_session_token(&admin, "test-secret-key-12345");
        let verified = verify_session_token(&token, "test-secret-key-12345").unwrap();
        assert_eq!(verified.0, "admin-1");
        assert_eq!(verified.2, "master");
        assert!(verify_session_token(&token, "wrong-secret").is_none());
    }
}
