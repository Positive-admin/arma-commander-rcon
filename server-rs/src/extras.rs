use crate::auth::require_admin;
use crate::db::load_servers_from_sql;
use crate::state::{AppState, UpnpState};
use axum::{
    extract::{Path as AxumPath, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::net::{IpAddr, SocketAddr, UdpSocket as StdUdpSocket};
use std::time::Duration;
use tokio::net::UdpSocket;
use tokio::time::timeout;

fn is_private_ip(ip_str: &str) -> bool {
    let Ok(ip) = ip_str.trim().parse::<IpAddr>() else {
        return true;
    };
    match ip {
        IpAddr::V4(v4) => v4.is_private() || v4.is_loopback() || v4.is_link_local(),
        IpAddr::V6(v6) => v6.is_loopback(),
    }
}

pub fn detect_local_ipv4() -> String {
    if let Ok(sock) = StdUdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(local) = sock.local_addr() {
                return local.ip().to_string();
            }
        }
    }
    "127.0.0.1".to_string()
}

// ============================================================================
// GEOIP (/api/geoip, /api/geoip/batch)
// ============================================================================

async fn resolve_single_geoip(state: &AppState, raw_ip: &str) -> Option<Value> {
    let clean = raw_ip
        .trim()
        .trim_start_matches("::ffff:")
        .split(':')
        .next()
        .unwrap_or("")
        .trim();
    if clean.is_empty() || clean == "0.0.0.0" {
        return None;
    }
    if is_private_ip(clean) {
        return Some(json!({
            "country": "LAN",
            "countryCode": "LAN",
            "city": "Local Network",
            "isp": "Private"
        }));
    }

    if let Some(cached) = state.geoip_cache.read().await.get(clean).cloned() {
        return Some(cached);
    }

    let url = format!("http://ip-api.com/json/{clean}?fields=status,country,countryCode,city,isp");
    let resp = state
        .http_client
        .get(&url)
        .timeout(Duration::from_secs(4))
        .send()
        .await
        .ok()?;
    let json_val: Value = resp.json().await.ok()?;
    if json_val.get("status").and_then(|v| v.as_str()) != Some("success") {
        return None;
    }
    let normalized = json!({
        "country": json_val.get("country").and_then(|v| v.as_str()).unwrap_or(""),
        "countryCode": json_val.get("countryCode").and_then(|v| v.as_str()).unwrap_or(""),
        "city": json_val.get("city").and_then(|v| v.as_str()).unwrap_or(""),
        "isp": json_val.get("isp").and_then(|v| v.as_str()).unwrap_or(""),
    });

    let mut cache = state.geoip_cache.write().await;
    if cache.len() > 2000 {
        cache.clear();
    }
    cache.insert(clean.to_string(), normalized.clone());
    Some(normalized)
}

#[derive(Debug, Deserialize)]
pub struct GeoQuery {
    pub ip: Option<String>,
}

pub async fn geoip_single_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<GeoQuery>,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let ip = q.ip.unwrap_or_default();
    match resolve_single_geoip(&state, &ip).await {
        Some(mut res) => {
            if let Some(obj) = res.as_object_mut() {
                obj.insert("success".into(), json!(true));
                obj.insert("ip".into(), json!(ip));
            }
            Json(res).into_response()
        }
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "success": false, "error": "Could not resolve GeoIP" })),
        )
            .into_response(),
    }
}

pub async fn geoip_batch_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let ips: Vec<String> = body
        .get("ips")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .take(100)
                .collect()
        })
        .unwrap_or_default();

    let mut results = serde_json::Map::new();
    for ip in ips {
        if let Some(val) = resolve_single_geoip(&state, &ip).await {
            results.insert(ip, val);
        }
    }
    Json(json!({ "success": true, "results": results })).into_response()
}

// ============================================================================
// STEAM PROFILE RESOLVER (/api/steam/resolve)
// ============================================================================

pub async fn steam_resolve_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let raw = body
        .get("steamId")
        .or_else(|| body.get("query"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if raw.is_empty() {
        return Json(json!({ "success": false, "error": "Укажите SteamID64 или ссылку" })).into_response();
    }

    let url = if raw.chars().all(|c| c.is_ascii_digit()) && raw.len() >= 16 {
        format!("https://steamcommunity.com/profiles/{raw}/?xml=1")
    } else if raw.starts_with("http://") || raw.starts_with("https://") {
        format!("{}/?xml=1", raw.trim_end_matches('/'))
    } else {
        format!("https://steamcommunity.com/id/{raw}/?xml=1")
    };

    match state
        .http_client
        .get(&url)
        .timeout(Duration::from_secs(6))
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            let xml = resp.text().await.unwrap_or_default();
            let extract = |tag: &str| -> String {
                let pat = format!(r"(?s)<{tag}>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?</{tag}>");
                Regex::new(&pat)
                    .ok()
                    .and_then(|re| re.captures(&xml))
                    .and_then(|c| c.get(1))
                    .map(|m| m.as_str().trim().to_string())
                    .unwrap_or_default()
            };
            let steam_id64 = extract("steamID64");
            let persona = extract("steamID");
            let avatar = extract("avatarFull");
            let vac_banned = extract("vacBanned") == "1";
            if steam_id64.is_empty() {
                return Json(json!({ "success": false, "error": "Профиль Steam не найден" })).into_response();
            }
            Json(json!({
                "success": true,
                "steamId": steam_id64,
                "personaName": persona,
                "avatarUrl": avatar,
                "vacBanned": vac_banned,
                "profileUrl": format!("https://steamcommunity.com/profiles/{steam_id64}"),
            }))
            .into_response()
        }
        Ok(resp) => Json(json!({ "success": false, "error": format!("Steam HTTP {}", resp.status()) })).into_response(),
        Err(e) => Json(json!({ "success": false, "error": format!("Steam недоступен: {e}") })).into_response(),
    }
}

// ============================================================================
// PURE RUST UPNP PORT MAPPING (/api/server/upnp/*)
// ============================================================================

async fn discover_upnp_control_url(client: &reqwest::Client) -> Result<(String, String), String> {
    let sock = UdpSocket::bind("0.0.0.0:0").await.map_err(|e| e.to_string())?;
    let msearch = "M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n";
    let target: SocketAddr = "239.255.255.250:1900".parse().unwrap();
    sock.send_to(msearch.as_bytes(), target)
        .await
        .map_err(|e| e.to_string())?;

    let mut buf = [0u8; 4096];
    let (n, _) = timeout(Duration::from_secs(3), sock.recv_from(&mut buf))
        .await
        .map_err(|_| "Роутер не ответил на UPnP SSDP (проверьте, включён ли UPnP в роутере)".to_string())?
        .map_err(|e| e.to_string())?;

    let resp_str = String::from_utf8_lossy(&buf[..n]);
    let location = resp_str
        .lines()
        .find_map(|l| {
            let low = l.to_ascii_lowercase();
            if low.starts_with("location:") {
                Some(l[9..].trim().to_string())
            } else {
                None
            }
        })
        .ok_or_else(|| "UPnP Location header not found".to_string())?;

    let xml = client
        .get(&location)
        .timeout(Duration::from_secs(4))
        .send()
        .await
        .map_err(|e| e.to_string())?
        .text()
        .await
        .map_err(|e| e.to_string())?;

    let service_re = Regex::new(
        r"(?s)<serviceType>(urn:schemas-upnp-org:service:WAN(?:IP|PPP)Connection:\d+)</serviceType>.*?<controlURL>(.*?)</controlURL>",
    )
    .unwrap();
    let caps = service_re
        .captures(&xml)
        .ok_or_else(|| "WANIPConnection/WANPPPConnection service not found in IGD XML".to_string())?;
    let service_type = caps[1].trim().to_string();
    let rel_ctrl = caps[2].trim();

    let full_ctrl = if rel_ctrl.starts_with("http://") || rel_ctrl.starts_with("https://") {
        rel_ctrl.to_string()
    } else {
        let base = location
            .split('/')
            .take(3)
            .collect::<Vec<_>>()
            .join("/");
        format!("{}/{}", base.trim_end_matches('/'), rel_ctrl.trim_start_matches('/'))
    };

    Ok((full_ctrl, service_type))
}

async fn soap_upnp_call(
    client: &reqwest::Client,
    control_url: &str,
    service_type: &str,
    action: &str,
    body_inner: &str,
) -> Result<String, String> {
    let envelope = format!(
        r#"<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:{action} xmlns:u="{service_type}">{body_inner}</u:{action}></s:Body></s:Envelope>"#
    );
    let resp = client
        .post(control_url)
        .header("Content-Type", "text/xml; charset=\"utf-8\"")
        .header("SOAPAction", format!("\"{service_type}#{action}\""))
        .body(envelope)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("UPnP SOAP HTTP {status}"));
    }
    Ok(text)
}

pub async fn upnp_status_handler(State(state): State<AppState>) -> Json<Value> {
    let upnp = state.upnp_state.read().await.clone();
    Json(json!({ "success": true, "upnp": upnp }))
}

pub async fn upnp_map_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, Some("master_or_senior")).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let port = body
        .get("port")
        .and_then(|v| v.as_u64())
        .map(|p| p as u16)
        .unwrap_or(state.listening_port);
    let local_ip = detect_local_ipv4();

    match discover_upnp_control_url(&state.http_client).await {
        Ok((ctrl_url, service_type)) => {
            let add_body = format!(
                "<NewRemoteHost></NewRemoteHost><NewExternalPort>{port}</NewExternalPort><NewProtocol>TCP</NewProtocol><NewInternalPort>{port}</NewInternalPort><NewInternalClient>{local_ip}</NewInternalClient><NewEnabled>1</NewEnabled><NewPortMappingDescription>ArmaCommander2</NewPortMappingDescription><NewLeaseDuration>0</NewLeaseDuration>"
            );
            let map_res = soap_upnp_call(&state.http_client, &ctrl_url, &service_type, "AddPortMapping", &add_body).await;
            let ext_ip = soap_upnp_call(&state.http_client, &ctrl_url, &service_type, "GetExternalIPAddress", "")
                .await
                .ok()
                .and_then(|xml| {
                    Regex::new(r"<NewExternalIPAddress>([^<]+)</NewExternalIPAddress>")
                        .ok()
                        .and_then(|re| re.captures(&xml))
                        .map(|c| c[1].trim().to_string())
                })
                .unwrap_or_default();

            let next = UpnpState {
                mapped: map_res.is_ok(),
                local_ip,
                external_ip: ext_ip,
                port,
                gateway_control_url: ctrl_url,
                last_error: map_res.err().unwrap_or_default(),
                updated_at: Utc::now().to_rfc3339(),
            };
            *state.upnp_state.write().await = next.clone();
            Json(json!({ "success": next.mapped, "upnp": next })).into_response()
        }
        Err(err) => {
            let next = UpnpState {
                mapped: false,
                local_ip,
                external_ip: String::new(),
                port,
                gateway_control_url: String::new(),
                last_error: err,
                updated_at: Utc::now().to_rfc3339(),
            };
            *state.upnp_state.write().await = next.clone();
            Json(json!({ "success": false, "upnp": next })).into_response()
        }
    }
}

pub async fn upnp_unmap_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, Some("master_or_senior")).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let prev = state.upnp_state.read().await.clone();
    if let Ok((ctrl_url, service_type)) = discover_upnp_control_url(&state.http_client).await {
        let del_body = format!(
            "<NewRemoteHost></NewRemoteHost><NewExternalPort>{}</NewExternalPort><NewProtocol>TCP</NewProtocol>",
            prev.port.max(state.listening_port)
        );
        let _ = soap_upnp_call(&state.http_client, &ctrl_url, &service_type, "DeletePortMapping", &del_body).await;
    }
    let next = UpnpState {
        mapped: false,
        local_ip: detect_local_ipv4(),
        external_ip: prev.external_ip,
        port: state.listening_port,
        gateway_control_url: String::new(),
        last_error: String::new(),
        updated_at: Utc::now().to_rfc3339(),
    };
    *state.upnp_state.write().await = next.clone();
    Json(json!({ "success": true, "upnp": next })).into_response()
}

// ============================================================================
// PUBLIC SVG BANNER (/api/banner/{id}) & HTML WIDGET (/api/widget/{id})
// ============================================================================

fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

pub async fn banner_svg_handler(
    State(state): State<AppState>,
    AxumPath(server_id): AxumPath<String>,
) -> Response {
    let clean_id = server_id.trim_end_matches(".svg");
    let srv_opt = if let Some(pool) = state.db_pool.read().await.clone() {
        load_servers_from_sql(&pool)
            .await
            .ok()
            .and_then(|all| all.into_iter().find(|s| s.id == clean_id))
    } else {
        None
    };

    let (title, status_txt, status_col, map_txt, players_txt, addr_txt) = if let Some(s) = srv_opt {
        (
            escape_xml(&s.name),
            if s.is_online { "ONLINE" } else { "OFFLINE" },
            if s.is_online { "#10b981" } else { "#ef4444" },
            escape_xml(if s.current_map.is_empty() { "—" } else { &s.current_map }),
            format!("{}/{}", s.players_online, s.max_players),
            format!("{}:{}", s.ip, s.port),
        )
    } else {
        (
            "Arma Commander 2.0".to_string(),
            "READY",
            "#38bdf8",
            "—".to_string(),
            "0/0".to_string(),
            "—".to_string(),
        )
    };

    let svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="560" height="96" viewBox="0 0 560 96">
  <rect width="560" height="96" rx="12" fill="#0f172a" stroke="#1e293b" stroke-width="2"/>
  <circle cx="28" cy="30" r="7" fill="{status_col}"/>
  <text x="46" y="36" fill="#f8fafc" font-family="Segoe UI, sans-serif" font-size="18" font-weight="700">{title}</text>
  <rect x="468" y="16" width="76" height="24" rx="6" fill="{status_col}" fill-opacity="0.2"/>
  <text x="506" y="32" text-anchor="middle" fill="{status_col}" font-family="Segoe UI, sans-serif" font-size="12" font-weight="700">{status_txt}</text>
  <text x="22" y="70" fill="#94a3b8" font-family="Consolas, monospace" font-size="13">MAP: {map_txt}</text>
  <text x="240" y="70" fill="#38bdf8" font-family="Consolas, monospace" font-size="13" font-weight="700">PLAYERS: {players_txt}</text>
  <text x="538" y="70" text-anchor="end" fill="#cbd5e1" font-family="Consolas, monospace" font-size="13">{addr_txt}</text>
</svg>"##
    );

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "image/svg+xml; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache, max-age=15")
        .body(axum::body::Body::from(svg))
        .unwrap()
}

pub async fn widget_html_handler(
    State(state): State<AppState>,
    AxumPath(server_id): AxumPath<String>,
) -> Response {
    let clean_id = escape_xml(server_id.trim_end_matches(".html"));
    let _ = state;
    let html = format!(
        r#"<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{{margin:0;background:#020617;display:flex;align-items:center;justify-content:center;min-height:100vh;font-family:sans-serif}}img{{max-width:100%;height:auto}}</style></head><body><img src="/api/banner/{clean_id}.svg" alt="Arma Server Status"/></body></html>"#
    );
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .body(axum::body::Body::from(html))
        .unwrap()
}
