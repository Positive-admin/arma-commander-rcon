use crate::auth::require_admin;
use crate::db::load_servers_from_sql;
use crate::state::{AppState, UpnpMappingEntry, UpnpState};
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
// PURE RUST UPNP IGDv1/IGDv2 + NAT-PMP (RFC 6886) PORT MAPPING (/api/server/upnp/*)
// ============================================================================

#[derive(Debug, Clone)]
pub struct UpnpMapOptions {
    pub port: u16,
    pub tcp: bool,
    pub udp: bool,
    pub ttl_sec: u32,
    pub description: String,
    pub additional_ports: Vec<u16>,
}

fn resolve_upnp_url(location: &str, url_base: Option<&str>, rel_ctrl: &str) -> String {
    let trimmed = rel_ctrl.trim();
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return trimmed.to_string();
    }
    let base_source = url_base
        .map(|s| s.trim())
        .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
        .unwrap_or(location);
    let origin = base_source
        .split('/')
        .take(3)
        .collect::<Vec<_>>()
        .join("/");
    if trimmed.starts_with('/') {
        format!("{}{}", origin.trim_end_matches('/'), trimmed)
    } else if let Some(idx) = base_source.rfind('/') {
        let dir = &base_source[..=idx];
        format!("{}{}", dir, trimmed)
    } else {
        format!("{}/{}", origin.trim_end_matches('/'), trimmed)
    }
}

fn parse_igd_services(location: &str, xml: &str) -> Vec<(String, String)> {
    let url_base = Regex::new(r"(?is)<URLBase>\s*([^<]+?)\s*</URLBase>")
        .ok()
        .and_then(|re| re.captures(xml))
        .map(|c| c[1].trim().to_string());

    let svc_block_re = Regex::new(r"(?is)<service\b[^>]*>(.*?)</service>").unwrap();
    let svc_type_re = Regex::new(
        r"(?is)<serviceType>\s*(urn:schemas-upnp-org:service:WAN(?:IP|PPP)Connection:\d+)\s*</serviceType>",
    )
    .unwrap();
    let ctrl_re = Regex::new(r"(?is)<controlURL>\s*([^<]+?)\s*</controlURL>").unwrap();

    let mut found = Vec::new();
    for block in svc_block_re.captures_iter(xml) {
        let body = &block[1];
        if let (Some(st_cap), Some(ctrl_cap)) = (svc_type_re.captures(body), ctrl_re.captures(body)) {
            let service_type = st_cap[1].trim().to_string();
            let full_ctrl = resolve_upnp_url(location, url_base.as_deref(), &ctrl_cap[1]);
            if !found.iter().any(|(u, s)| u == &full_ctrl && s == &service_type) {
                found.push((full_ctrl, service_type));
            }
        }
    }
    found
}

async fn ssdp_probe_on_bind(bind_addr: &str) -> Vec<String> {
    let Ok(sock) = UdpSocket::bind(bind_addr).await else {
        return Vec::new();
    };
    let _ = sock.set_multicast_ttl_v4(4);
    let target: SocketAddr = "239.255.255.250:1900".parse().unwrap();

    let search_targets = [
        "urn:schemas-upnp-org:device:InternetGatewayDevice:2",
        "urn:schemas-upnp-org:device:InternetGatewayDevice:1",
        "urn:schemas-upnp-org:service:WANIPConnection:2",
        "urn:schemas-upnp-org:service:WANIPConnection:1",
        "urn:schemas-upnp-org:service:WANPPPConnection:1",
    ];

    for st in search_targets {
        let msg = format!(
            "M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: {st}\r\n\r\n"
        );
        let _ = sock.send_to(msg.as_bytes(), target).await;
    }

    let mut locations: Vec<String> = Vec::new();
    let mut buf = [0u8; 4096];
    let deadline = tokio::time::Instant::now() + Duration::from_millis(2600);

    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            break;
        }
        let rem = deadline - now;
        match timeout(rem.min(Duration::from_millis(700)), sock.recv_from(&mut buf)).await {
            Ok(Ok((n, _))) => {
                let resp = String::from_utf8_lossy(&buf[..n]);
                if let Some(loc) = resp.lines().find_map(|l| {
                    let low = l.to_ascii_lowercase();
                    if low.starts_with("location:") {
                        Some(l[9..].trim().to_string())
                    } else {
                        None
                    }
                }) {
                    if !loc.is_empty() && !locations.iter().any(|x| x == &loc) {
                        locations.push(loc);
                    }
                }
            }
            _ => {
                if !locations.is_empty() {
                    break;
                }
            }
        }
    }
    locations
}

async fn discover_upnp_control_url(
    client: &reqwest::Client,
    local_ip: &str,
) -> Result<(String, String, String), String> {
    let mut all_locations = Vec::new();
    // Probe specifically via the active LAN interface first (prevents Windows virtual NICs/VPN/Hyper-V from swallowing multicast)
    if !local_ip.is_empty() && local_ip != "127.0.0.1" {
        for loc in ssdp_probe_on_bind(&format!("{local_ip}:0")).await {
            if !all_locations.contains(&loc) {
                all_locations.push(loc);
            }
        }
    }
    if all_locations.is_empty() {
        for loc in ssdp_probe_on_bind("0.0.0.0:0").await {
            if !all_locations.contains(&loc) {
                all_locations.push(loc);
            }
        }
    }

    if all_locations.is_empty() {
        return Err(
            "Роутер не ответил на UPnP SSDP (проверьте, включён ли UPnP IGD в настройках роутера)"
                .to_string(),
        );
    }

    for location in &all_locations {
        let Ok(resp) = client.get(location).timeout(Duration::from_secs(4)).send().await else {
            continue;
        };
        let Ok(xml) = resp.text().await else {
            continue;
        };
        let services = parse_igd_services(location, &xml);
        if let Some((ctrl_url, service_type)) = services.into_iter().next() {
            let gw_host = location
                .split('/')
                .nth(2)
                .unwrap_or(location)
                .split(':')
                .next()
                .unwrap_or("")
                .to_string();
            return Ok((ctrl_url, service_type, gw_host));
        }
    }

    Err(format!(
        "Найдено UPnP-устройств: {}, но ни одно не содержит службу WANIPConnection/WANPPPConnection",
        all_locations.len()
    ))
}

fn extract_soap_fault_detail(xml: &str) -> String {
    let code = Regex::new(r"(?is)<errorCode>\s*([^<]+?)\s*</errorCode>")
        .ok()
        .and_then(|re| re.captures(xml))
        .map(|c| c[1].trim().to_string());
    let desc = Regex::new(r"(?is)<errorDescription>\s*([^<]+?)\s*</errorDescription>")
        .ok()
        .and_then(|re| re.captures(xml))
        .map(|c| c[1].trim().to_string());
    match (code, desc) {
        (Some(c), Some(d)) => format!("код {c}: {d}"),
        (Some(c), None) => format!("код {c}"),
        (None, Some(d)) => d,
        (None, None) => String::new(),
    }
}

async fn soap_upnp_call(
    client: &reqwest::Client,
    control_url: &str,
    service_type: &str,
    action: &str,
    body_inner: &str,
) -> Result<String, String> {
    let envelope = format!(
        r#"<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:{action} xmlns:u="{service_type}">{body_inner}</u:{action}></s:Body></s:Envelope>"#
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
        let fault = extract_soap_fault_detail(&text);
        return Err(if fault.is_empty() {
            format!("UPnP SOAP HTTP {status}")
        } else {
            format!("UPnP SOAP HTTP {status} ({fault})")
        });
    }
    Ok(text)
}

async fn soap_add_port_mapping_smart(
    client: &reqwest::Client,
    control_url: &str,
    service_type: &str,
    port: u16,
    proto: &str,
    local_ip: &str,
    description: &str,
    requested_ttl: u32,
) -> Result<u32, String> {
    let safe_desc = escape_xml(description.trim());
    let mut ttl_candidates = vec![requested_ttl];
    if requested_ttl != 0 {
        ttl_candidates.push(0);
    } else {
        ttl_candidates.push(3600);
    }

    let mut last_err = String::new();
    for ttl in ttl_candidates {
        let add_body = format!(
            "<NewRemoteHost></NewRemoteHost><NewExternalPort>{port}</NewExternalPort><NewProtocol>{proto}</NewProtocol><NewInternalPort>{port}</NewInternalPort><NewInternalClient>{local_ip}</NewInternalClient><NewEnabled>1</NewEnabled><NewPortMappingDescription>{safe_desc}</NewPortMappingDescription><NewLeaseDuration>{ttl}</NewLeaseDuration>"
        );
        match soap_upnp_call(client, control_url, service_type, "AddPortMapping", &add_body).await {
            Ok(_) => return Ok(ttl),
            Err(e) => {
                last_err = e;
            }
        }
    }
    Err(last_err)
}

/// Lightweight RFC 6886 NAT-PMP fallback (UDP port 5351) for routers with UPnP disabled
/// (e.g. MikroTik / Keenetic / Ubiquiti / Apple AirPort).
async fn try_nat_pmp_map(
    local_ip: &str,
    opts: &UpnpMapOptions,
) -> Result<(String, String, Vec<UpnpMappingEntry>, bool), String> {
    let octets: Vec<u8> = local_ip.split('.').filter_map(|s| s.parse().ok()).collect();
    if octets.len() != 4 {
        return Err("NAT-PMP: не удалось определить локальную подсеть".into());
    }
    let gw_candidates = [
        format!("{}.{}.{}.1", octets[0], octets[1], octets[2]),
        format!("{}.{}.{}.254", octets[0], octets[1], octets[2]),
    ];

    let sock = UdpSocket::bind(format!("{local_ip}:0"))
        .await
        .or(UdpSocket::bind("0.0.0.0:0").await)
        .map_err(|e| format!("NAT-PMP socket: {e}"))?;

    let mut last_err = "NAT-PMP: шлюз не ответил на UDP 5351".to_string();
    for gw in gw_candidates {
        let Ok(gw_addr) = format!("{gw}:5351").parse::<SocketAddr>() else {
            continue;
        };
        // Step 1: Request external IP (version=0, opcode=0)
        if sock.send_to(&[0u8, 0u8], gw_addr).await.is_err() {
            continue;
        }
        let mut buf = [0u8; 32];
        let Ok(Ok((n, _))) = timeout(Duration::from_millis(900), sock.recv_from(&mut buf)).await else {
            continue;
        };
        if n < 12 || buf[1] != 128 || u16::from_be_bytes([buf[2], buf[3]]) != 0 {
            last_err = format!("NAT-PMP ({gw}): отказ шлюза");
            continue;
        }
        let ext_ip = format!("{}.{}.{}.{}", buf[8], buf[9], buf[10], buf[11]);

        let mut ports = vec![opts.port];
        for &p in &opts.additional_ports {
            if p > 0 && !ports.contains(&p) {
                ports.push(p);
            }
        }
        let mut mappings = Vec::new();
        let mut udp_mapped = false;
        let ttl = opts.ttl_sec.clamp(120, 86400);

        for &p in &ports {
            let mut protos = Vec::new();
            if opts.tcp {
                protos.push((2u8, "TCP")); // NAT-PMP opcode 2 = TCP
            }
            if opts.udp {
                protos.push((1u8, "UDP")); // NAT-PMP opcode 1 = UDP
            }
            if protos.is_empty() {
                protos.push((2u8, "TCP"));
            }
            for (opcode, pname) in protos {
                let mut req = [0u8; 12];
                req[0] = 0; // version 0
                req[1] = opcode;
                req[4..6].copy_from_slice(&p.to_be_bytes());
                req[6..8].copy_from_slice(&p.to_be_bytes());
                req[8..12].copy_from_slice(&ttl.to_be_bytes());
                if sock.send_to(&req, gw_addr).await.is_err() {
                    continue;
                }
                if let Ok(Ok((rn, _))) = timeout(Duration::from_millis(900), sock.recv_from(&mut buf)).await {
                    if rn >= 16 && buf[1] == (128 + opcode) && u16::from_be_bytes([buf[2], buf[3]]) == 0 {
                        let mapped_ext = u16::from_be_bytes([buf[10], buf[11]]);
                        let mapped_ttl = u32::from_be_bytes([buf[12], buf[13], buf[14], buf[15]]);
                        if pname == "UDP" {
                            udp_mapped = true;
                        }
                        mappings.push(UpnpMappingEntry {
                            protocol: pname.to_string(),
                            internal_port: p,
                            external_port: mapped_ext,
                            description: opts.description.clone(),
                            lease_ttl_sec: mapped_ttl,
                        });
                    }
                }
            }
        }

        if !mappings.is_empty() {
            return Ok((gw, ext_ip, mappings, udp_mapped));
        }
        last_err = format!("NAT-PMP ({gw}): не удалось создать правило порта");
    }

    Err(last_err)
}

pub async fn perform_upnp_map(state: &AppState, opts: UpnpMapOptions) -> UpnpState {
    let now_ms = Utc::now().timestamp_millis();
    let now_iso = Utc::now().to_rfc3339();
    let local_ip = detect_local_ipv4();
    let connect_local = format!("http://{local_ip}:{}", opts.port);

    // If this server PC already has a direct public IPv4 (VPS / direct PPPoE without NAT router),
    // UPnP/NAT-PMP is not applicable — inform the admin clearly instead of a confusing router timeout.
    if !is_private_ip(&local_ip) && local_ip != "127.0.0.1" {
        let msg = format!(
            "ПК подключён напрямую к белому IP ({local_ip}) без NAT-роутера — UPnP не требуется, достаточно правила Брандмауэра Windows для TCP {}.",
            opts.port
        );
        let next = UpnpState {
            enabled: true,
            mapped: true,
            protocol: "DIRECT".into(),
            internal_port: opts.port,
            external_port: opts.port,
            local_ip: local_ip.clone(),
            external_ip: local_ip.clone(),
            port: opts.port,
            gateway: "direct".into(),
            gateway_control_url: String::new(),
            udp_mapped: opts.udp,
            description: opts.description,
            lease_ttl_sec: 0,
            active_mappings: vec![UpnpMappingEntry {
                protocol: "TCP".into(),
                internal_port: opts.port,
                external_port: opts.port,
                description: "Direct Public IP".into(),
                lease_ttl_sec: 0,
            }],
            error: None,
            last_error: msg,
            nat_pmp_error: None,
            connect_url_external: format!("http://{local_ip}:{}", opts.port),
            connect_url_local: connect_local,
            last_attempt_at: Some(now_ms),
            last_success_at: Some(now_ms),
            updated_at: now_iso,
        };
        *state.upnp_state.write().await = next.clone();
        return next;
    }

    let mut ports = vec![opts.port];
    for &p in &opts.additional_ports {
        if p > 0 && !ports.contains(&p) {
            ports.push(p);
        }
    }

    // 1. Try UPnP IGDv1 / IGDv2 first
    match discover_upnp_control_url(&state.http_client, &local_ip).await {
        Ok((ctrl_url, service_type, gateway_host)) => {
            let mut active_mappings = Vec::new();
            let mut udp_mapped = false;
            let mut errors = Vec::new();
            let mut effective_ttl = opts.ttl_sec;

            for &p in &ports {
                let mut protos = Vec::new();
                if opts.tcp || !opts.udp {
                    protos.push("TCP");
                }
                if opts.udp {
                    protos.push("UDP");
                }
                for proto in protos {
                    match soap_add_port_mapping_smart(
                        &state.http_client,
                        &ctrl_url,
                        &service_type,
                        p,
                        proto,
                        &local_ip,
                        &opts.description,
                        opts.ttl_sec,
                    )
                    .await
                    {
                        Ok(used_ttl) => {
                            effective_ttl = used_ttl;
                            if proto == "UDP" {
                                udp_mapped = true;
                            }
                            active_mappings.push(UpnpMappingEntry {
                                protocol: proto.to_string(),
                                internal_port: p,
                                external_port: p,
                                description: opts.description.clone(),
                                lease_ttl_sec: used_ttl,
                            });
                        }
                        Err(e) => {
                            errors.push(format!("{proto}/{p}: {e}"));
                        }
                    }
                }
            }

            let ext_ip = soap_upnp_call(
                &state.http_client,
                &ctrl_url,
                &service_type,
                "GetExternalIPAddress",
                "",
            )
            .await
            .ok()
            .and_then(|xml| {
                Regex::new(r"(?is)<NewExternalIPAddress>\s*([^<]+?)\s*</NewExternalIPAddress>")
                    .ok()
                    .and_then(|re| re.captures(&xml))
                    .map(|c| c[1].trim().to_string())
            })
            .unwrap_or_default();

            let mapped = !active_mappings.is_empty();
            let err_str = if errors.is_empty() {
                String::new()
            } else {
                errors.join("; ")
            };
            let connect_ext = if !ext_ip.is_empty() {
                format!("http://{ext_ip}:{}", opts.port)
            } else {
                String::new()
            };

            let next = UpnpState {
                enabled: true,
                mapped,
                protocol: if mapped { "UPnP".into() } else { "NONE".into() },
                internal_port: opts.port,
                external_port: opts.port,
                local_ip,
                external_ip: ext_ip,
                port: opts.port,
                gateway: gateway_host,
                gateway_control_url: ctrl_url,
                udp_mapped,
                description: opts.description,
                lease_ttl_sec: effective_ttl,
                active_mappings,
                error: if mapped { None } else { Some(err_str.clone()) },
                last_error: err_str,
                nat_pmp_error: None,
                connect_url_external: connect_ext,
                connect_url_local: connect_local,
                last_attempt_at: Some(now_ms),
                last_success_at: if mapped { Some(now_ms) } else { None },
                updated_at: now_iso,
            };
            *state.upnp_state.write().await = next.clone();
            return next;
        }
        Err(upnp_err) => {
            // 2. Fallback to NAT-PMP (RFC 6886)
            match try_nat_pmp_map(&local_ip, &opts).await {
                Ok((gw, ext_ip, mappings, udp_mapped)) => {
                    let ext_port = mappings.first().map(|m| m.external_port).unwrap_or(opts.port);
                    let next = UpnpState {
                        enabled: true,
                        mapped: true,
                        protocol: "NAT-PMP".into(),
                        internal_port: opts.port,
                        external_port: ext_port,
                        local_ip,
                        external_ip: ext_ip.clone(),
                        port: opts.port,
                        gateway: gw,
                        gateway_control_url: String::new(),
                        udp_mapped,
                        description: opts.description,
                        lease_ttl_sec: opts.ttl_sec,
                        active_mappings: mappings,
                        error: None,
                        last_error: String::new(),
                        nat_pmp_error: None,
                        connect_url_external: format!("http://{ext_ip}:{ext_port}"),
                        connect_url_local: connect_local,
                        last_attempt_at: Some(now_ms),
                        last_success_at: Some(now_ms),
                        updated_at: now_iso,
                    };
                    *state.upnp_state.write().await = next.clone();
                    return next;
                }
                Err(pmp_err) => {
                    let combined = format!("{upnp_err} | {pmp_err}");
                    let next = UpnpState {
                        enabled: false,
                        mapped: false,
                        protocol: "NONE".into(),
                        internal_port: opts.port,
                        external_port: opts.port,
                        local_ip,
                        external_ip: String::new(),
                        port: opts.port,
                        gateway: String::new(),
                        gateway_control_url: String::new(),
                        udp_mapped: false,
                        description: opts.description,
                        lease_ttl_sec: opts.ttl_sec,
                        active_mappings: Vec::new(),
                        error: Some(combined.clone()),
                        last_error: combined,
                        nat_pmp_error: Some(pmp_err),
                        connect_url_external: String::new(),
                        connect_url_local: connect_local,
                        last_attempt_at: Some(now_ms),
                        last_success_at: None,
                        updated_at: now_iso,
                    };
                    *state.upnp_state.write().await = next.clone();
                    return next;
                }
            }
        }
    }
}

pub fn upnp_options_from_runtime(runtime: &Value, default_port: u16) -> UpnpMapOptions {
    let port = runtime
        .get("listenPort")
        .or_else(|| runtime.get("port"))
        .and_then(|v| v.as_u64())
        .filter(|&p| p > 0 && p <= 65535)
        .map(|p| p as u16)
        .unwrap_or(default_port);
    let tcp = runtime
        .get("upnpTcpEnabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let udp = runtime
        .get("upnpUdpEnabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let ttl_sec = runtime
        .get("upnpLeaseTtlSec")
        .and_then(|v| v.as_u64())
        .map(|v| (v as u32).clamp(120, 86400))
        .unwrap_or(3600);
    let description = runtime
        .get("upnpDescription")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Arma Commander 2.0 Server".to_string());
    let additional_ports = runtime
        .get("upnpAdditionalPorts")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_u64())
                .filter(|&p| p > 0 && p <= 65535)
                .map(|p| p as u16)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    UpnpMapOptions {
        port,
        tcp,
        udp,
        ttl_sec,
        description,
        additional_ports,
    }
}

pub fn spawn_upnp_auto_manager(state: AppState) {
    tokio::spawn(async move {
        // Initial auto-UPnP on startup if enabled in runtime config
        let rt = state.server_runtime_json.read().await.clone();
        if rt.get("upnpEnabled").and_then(|v| v.as_bool()).unwrap_or(false) {
            let opts = upnp_options_from_runtime(&rt, state.listening_port);
            let _ = perform_upnp_map(&state, opts).await;
        }

        // Periodic auto-renewal every 20 minutes when upnpEnabled + upnpAutoRenew are true
        let mut ticker = tokio::time::interval(Duration::from_secs(1200));
        ticker.tick().await;
        loop {
            ticker.tick().await;
            let rt_now = state.server_runtime_json.read().await.clone();
            let enabled = rt_now.get("upnpEnabled").and_then(|v| v.as_bool()).unwrap_or(false);
            let renew = rt_now.get("upnpAutoRenew").and_then(|v| v.as_bool()).unwrap_or(true);
            if enabled && renew {
                let opts = upnp_options_from_runtime(&rt_now, state.listening_port);
                let _ = perform_upnp_map(&state, opts).await;
            }
        }
    });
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
    let rt = state.server_runtime_json.read().await.clone();
    let mut opts = upnp_options_from_runtime(&rt, state.listening_port);
    if let Some(p) = body.get("port").and_then(|v| v.as_u64()).filter(|&p| p > 0 && p <= 65535) {
        opts.port = p as u16;
    }
    if let Some(v) = body.get("tcp").and_then(|v| v.as_bool()) {
        opts.tcp = v;
    }
    if let Some(v) = body.get("udp").and_then(|v| v.as_bool()) {
        opts.udp = v;
    }
    if let Some(v) = body.get("ttlSec").and_then(|v| v.as_u64()) {
        opts.ttl_sec = (v as u32).clamp(120, 86400);
    }
    if let Some(s) = body.get("description").and_then(|v| v.as_str()) {
        if !s.trim().is_empty() {
            opts.description = s.trim().to_string();
        }
    }
    let next = perform_upnp_map(&state, opts).await;
    Json(json!({
        "success": next.mapped,
        "error": next.error,
        "upnp": next
    }))
    .into_response()
}

pub async fn upnp_unmap_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, Some("master_or_senior")).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let prev = state.upnp_state.read().await.clone();
    let local_ip = detect_local_ipv4();
    if let Ok((ctrl_url, service_type, _)) = discover_upnp_control_url(&state.http_client, &local_ip).await {
        let mut to_delete: Vec<(u16, String)> = prev
            .active_mappings
            .iter()
            .map(|m| (m.external_port, m.protocol.clone()))
            .collect();
        if to_delete.is_empty() {
            to_delete.push((prev.port.max(state.listening_port), "TCP".into()));
        }
        for (p, proto) in to_delete {
            let del_body = format!(
                "<NewRemoteHost></NewRemoteHost><NewExternalPort>{p}</NewExternalPort><NewProtocol>{proto}</NewProtocol>"
            );
            let _ = soap_upnp_call(&state.http_client, &ctrl_url, &service_type, "DeletePortMapping", &del_body).await;
        }
    }
    let port = state.listening_port;
    let next = UpnpState {
        enabled: false,
        mapped: false,
        protocol: "NONE".into(),
        internal_port: port,
        external_port: port,
        local_ip: local_ip.clone(),
        external_ip: prev.external_ip,
        port,
        gateway: prev.gateway,
        gateway_control_url: String::new(),
        udp_mapped: false,
        description: prev.description,
        lease_ttl_sec: prev.lease_ttl_sec,
        active_mappings: Vec::new(),
        error: None,
        last_error: String::new(),
        nat_pmp_error: None,
        connect_url_external: String::new(),
        connect_url_local: format!("http://{local_ip}:{port}"),
        last_attempt_at: Some(Utc::now().timestamp_millis()),
        last_success_at: prev.last_success_at,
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
