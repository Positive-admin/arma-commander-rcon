use crate::db::{
    load_kv_json, load_servers_from_sql, save_kv_json, upsert_live_player_dossier, FullServerRecord,
};
use crate::state::{AppState, LiveRconSessionSnapshot};
use arma_moderation_core::{LivePlayerState, ModerationAction};
use arma_rcon_core::{
    is_reforger_or_system_noise_message, is_reforger_server_descriptor, parse_incoming_chat_line,
    parse_players_output, parse_reforger_map_and_scenario, query_a2s_info, query_a2s_players,
    split_battleye_say_command, BattlEyeClient, LiveRconBroadcast, PersistentBattlEyeSession,
    RconError, BATTLEYE_RCON_MAX_PAYLOAD_BYTES,
};
use chrono::Utc;
use regex::Regex;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tracing::{info, warn};

async fn dispatch_moderation_actions(
    session: &PersistentBattlEyeSession,
    actions: Vec<ModerationAction>,
) {
    for act in actions {
        let cmd = match act {
            ModerationAction::SayPlayer { slot_id, text } => format!("say {slot_id} {text}"),
            ModerationAction::SayGlobal { text } => format!("say -1 {text}"),
            ModerationAction::Kick { slot_id, reason } => format!("kick {slot_id} {reason}"),
            ModerationAction::Ban {
                slot_id,
                minutes,
                reason,
                ..
            } => format!("ban {slot_id} {minutes} {reason}"),
        };
        for chunk in split_battleye_say_command(&cmd, BATTLEYE_RCON_MAX_PAYLOAD_BYTES) {
            let _ = session.execute(&chunk, 2000).await;
        }
    }
}

/// Builds deduplicated BattlEye / Enfusion RCON candidate ports in priority order:
/// - Arma Reforger: `known_port`, explicit custom `rcon_port` (`!= 2306`), `19999` (official Reforger default),
///   multi-instance offset `19999 + (port - 2001)`, `rcon_port`, `port + 2`, `port + 1`, `port`.
/// - Arma 2 / Arma 3 / DayZ: `known_port`, Arma 2 game port (`2302` when `rcon_port == 2306`),
///   configured `rcon_port`, game `port`, `port - 1`, `port + 4`, `port + 1`, `port + 2`.
pub fn build_rcon_candidate_ports_with_hint(
    srv: &FullServerRecord,
    known_port: Option<u16>,
) -> Vec<u16> {
    let mut ports = Vec::with_capacity(8);
    let mut push_unique = |p: u16| {
        if p > 0 && !ports.contains(&p) {
            ports.push(p);
        }
    };
    if let Some(kp) = known_port {
        push_unique(kp);
    }
    let is_reforger = is_reforger_server_descriptor(Some(&srv.game_type), Some(&srv.name));
    if is_reforger {
        if srv.rcon_port > 0 && srv.rcon_port != 2306 {
            push_unique(srv.rcon_port);
        }
        push_unique(19999);
        if (2001..=2100).contains(&srv.port) {
            push_unique(19999u16.saturating_add(srv.port - 2001));
        }
        push_unique(srv.rcon_port);
        if srv.port > 0 && srv.port <= u16::MAX - 2 {
            push_unique(srv.port + 2);
            push_unique(srv.port + 1);
        }
        push_unique(srv.port);
        return ports;
    }
    let is_arma2 = srv.game_type.to_ascii_lowercase().contains("arma 2")
        || srv.name.to_ascii_lowercase().contains("arma 2");
    if is_arma2 && srv.rcon_port == 2306 && srv.port != 2306 {
        push_unique(srv.port);
    }
    push_unique(srv.rcon_port);
    push_unique(srv.port);
    if srv.port > 1 {
        push_unique(srv.port - 1);
    }
    if srv.port > 0 && srv.port <= u16::MAX - 4 {
        push_unique(srv.port + 4);
    }
    if srv.port > 0 && srv.port <= u16::MAX - 2 {
        push_unique(srv.port + 1);
        push_unique(srv.port + 2);
    }
    ports
}

/// Builds deduplicated Valve/Steam A2S UDP query candidate ports in priority order.
/// Arma Reforger defaults to `"a2s": { "port": 17777 }` while game port is `2001`
/// (whereas Arma 2 / Arma 3 default to `port + 1`, e.g. `2303` for `2302`).
pub fn build_a2s_candidate_ports_with_hint(
    srv: &FullServerRecord,
    is_reforger: bool,
    known_a2s_port: Option<u16>,
) -> Vec<u16> {
    let mut ports = Vec::with_capacity(12);
    let mut push_unique = |p: u16| {
        if p > 0 && !ports.contains(&p) {
            ports.push(p);
        }
    };
    if srv.query_port > 0 {
        push_unique(srv.query_port);
    }
    if let Some(kp) = known_a2s_port {
        push_unique(kp);
    }
    if is_reforger {
        push_unique(17777);
        if (2001..=2100).contains(&srv.port) {
            push_unique(17777u16.saturating_add(srv.port - 2001));
        }
        push_unique(srv.port.saturating_add(1));
        push_unique(srv.port);
        push_unique(17778);
        push_unique(17779);
        push_unique(17780);
        push_unique(srv.port.saturating_add(2));
        if srv.rcon_port > 0 && srv.rcon_port != 19999 && srv.rcon_port != 2306 {
            push_unique(srv.rcon_port);
        }
        push_unique(27016);
        push_unique(27015);
    } else {
        push_unique(srv.port.saturating_add(1));
        push_unique(srv.port);
        push_unique(27016);
    }
    ports
}

fn summarize_multi_port_rcon_failure(
    ip: &str,
    tried_ports: &[String],
    auth_failed_ports: &[u16],
    last_err: String,
) -> String {
    if !auth_failed_ports.is_empty() {
        let ports_str = auth_failed_ports
            .iter()
            .map(|p| p.to_string())
            .collect::<Vec<_>>()
            .join(", ");
        return format!(
            "Неверный RCON-пароль или чужой RConPort на {ip} (отклонено на UDP: {ports_str}; опрошены: {}) — проверьте RConPort и RConPassword в BEServer.cfg",
            tried_ports.join(", ")
        );
    }
    if tried_ports.len() > 1 {
        format!(
            "Нет ответа BattlEye RCON от {ip} (UDP порты: {}) — проверьте RConPort, RConIP, лимит MaxRConAdmins и файрвол",
            tried_ports.join(", ")
        )
    } else {
        last_err
    }
}

fn format_rcon_connect_error(addr: SocketAddr, err: &RconError) -> String {
    match err {
        RconError::AuthFailed => format!(
            "Неверный RCON-пароль ({addr}) — проверьте RConPassword в beserver_x64.cfg"
        ),
        RconError::Timeout => format!(
            "Таймаут UDP на {addr} (проверьте RConPort, RConIP, лимит MaxRConAdmins и файрвол)"
        ),
        RconError::Io(io_err) => format!("Ошибка UDP-сокета ({addr}): {io_err}"),
        RconError::InvalidPacket(msg) => format!("Некорректный пакет BattlEye ({addr}): {msg}"),
    }
}

/// Ensures a persistent full-duplex UDP BattlEye RCON session is open for `srv`
/// (strictly keyed by `srv.id`), serialized by a per-server mutex so parallel requests
/// never open duplicate `RCon admin #N` slots on BattlEye.
pub async fn ensure_persistent_session(
    state: &AppState,
    srv: &FullServerRecord,
) -> Result<Arc<PersistentBattlEyeSession>, String> {
    if !srv.enabled {
        return Err("Сервер отключён в настройках".into());
    }
    if srv.ip.trim().is_empty() {
        return Err("Не задан IP-адрес сервера в БД".into());
    }
    if srv.rcon_password.trim().is_empty() {
        return Err("Не задан RCON-пароль в настройках сервера".into());
    }

    // Fast path: reuse existing healthy session without taking connect mutex
    if let Some(existing) = state.persistent_rcon.read().await.get(&srv.id).cloned() {
        if existing.is_alive() {
            return Ok(existing);
        }
    }

    // Serialize connection attempts per game server to prevent concurrent duplicate logins
    let srv_lock = state.rcon_connect_lock(&srv.id).await;
    let _connect_guard = srv_lock.lock().await;

    // Re-check after acquiring per-server lock (another task may have just connected)
    if let Some(existing) = state.persistent_rcon.read().await.get(&srv.id).cloned() {
        if existing.is_alive() {
            return Ok(existing);
        }
        state.persistent_rcon.write().await.remove(&srv.id);
    }

    let known_port = state.rcon_known_ports.read().await.get(&srv.id).copied();
    let candidate_ports = build_rcon_candidate_ports_with_hint(srv, known_port);
    if candidate_ports.is_empty() {
        return Err("Не задан RCON-порт сервера".into());
    }

    let mut connected_pair = None;
    let mut connected_port = srv.rcon_port;
    let mut last_err = "BattlEye RCON недоступен".to_string();
    let mut tried_ports = Vec::new();
    let mut auth_failed_ports = Vec::new();

    for rport in candidate_ports {
        let Ok(addr) = format!("{}:{}", srv.ip.trim(), rport).parse::<SocketAddr>() else {
            last_err = format!("Некорректный адрес {}:{}", srv.ip.trim(), rport);
            continue;
        };
        tried_ports.push(rport.to_string());
        match PersistentBattlEyeSession::connect(addr, &srv.rcon_password, 2400).await {
            Ok(pair) => {
                connected_pair = Some(pair);
                connected_port = rport;
                break;
            }
            Err(e) => {
                if matches!(e, RconError::AuthFailed) {
                    auth_failed_ports.push(rport);
                }
                let msg = format_rcon_connect_error(addr, &e);
                warn!("BattlEye RCON connect failed for [{}] ({addr}): {e}", srv.name);
                last_err = msg;
                // Do NOT abort early on AuthFailed: on multi-server dedicated hosts sharing one IP,
                // a neighboring BattlEye port may belong to another Arma server with a different password!
            }
        }
    }

    let Some((session, mut rx)) = connected_pair else {
        state.rcon_known_ports.write().await.remove(&srv.id);
        return Err(summarize_multi_port_rcon_failure(
            srv.ip.trim(),
            &tried_ports,
            &auth_failed_ports,
            last_err,
        ));
    };

    state
        .rcon_known_ports
        .write()
        .await
        .insert(srv.id.clone(), connected_port);

    let session_arc = Arc::new(session);
    state
        .persistent_rcon
        .write()
        .await
        .insert(srv.id.clone(), session_arc.clone());

    let st = state.clone();
    let srv_clone = srv.clone();
    let sess_for_task = session_arc.clone();
    let is_reforger = is_reforger_server_descriptor(Some(&srv.game_type), Some(&srv.name));

    tokio::spawn(async move {
        static RE_CONNECT: OnceLock<Regex> = OnceLock::new();
        static RE_GUID: OnceLock<Regex> = OnceLock::new();
        static RE_DISCONNECT: OnceLock<Regex> = OnceLock::new();
        static RE_KICK: OnceLock<Regex> = OnceLock::new();

        let re_connect = RE_CONNECT.get_or_init(|| {
            Regex::new(r"^Player #(\d+)\s+(.+?)\s+\(([0-9.]+):(\d+)\)\s+connected").unwrap()
        });
        let re_guid = RE_GUID.get_or_init(|| {
            Regex::new(r"^Verified GUID \(([0-9a-fA-F]{32})\) of player #(\d+)\s+(.+)$").unwrap()
        });
        let re_disconnect = RE_DISCONNECT.get_or_init(|| {
            Regex::new(r"^Player #(\d+)\s+(.+?)\s+disconnected").unwrap()
        });
        let re_kick = RE_KICK.get_or_init(|| {
            Regex::new(r"^Player #(\d+)\s+(.+?)\s+\([^)]+\)\s+has been kicked").unwrap()
        });

        while let Some(ev) = rx.recv().await {
            match ev {
                LiveRconBroadcast::Disconnected(reason) => {
                    warn!("Persistent RCON [{}] disconnected: {}", srv_clone.name, reason);
                    st.persistent_rcon.write().await.remove(&srv_clone.id);
                    break;
                }
                LiveRconBroadcast::Message(raw_text) => {
                    let text = raw_text.trim();
                    if text.is_empty() {
                        continue;
                    }
                    let now_ms = Utc::now().timestamp_millis();

                    // 1. Player connect / GUID verified / disconnect / kick events
                    if let Some(c) = re_connect.captures(text) {
                        let slot_id = c[1].parse::<u32>().unwrap_or(0);
                        let name = c[2].trim().to_string();
                        let ip = c[3].to_string();
                        // Remember slot -> IP immediately so when `Verified GUID` arrives 1s later
                        // we persist BOTH real GUID and real IP in arma_player_dossiers & live_sessions!
                        st.rcon_slot_ips
                            .write()
                            .await
                            .entry(srv_clone.id.clone())
                            .or_default()
                            .insert(slot_id, (ip.clone(), name.clone(), now_ms));
                        {
                            let mut sessions = st.live_sessions.write().await;
                            if let Some(snap) = sessions.get_mut(&srv_clone.id) {
                                snap.last_player_event_at = now_ms;
                                for p in &mut snap.players {
                                    let same_slot = p.get("slotId").and_then(|v| v.as_u64()) == Some(slot_id as u64);
                                    let same_name = p
                                        .get("name")
                                        .and_then(|v| v.as_str())
                                        .map(|n| n.eq_ignore_ascii_case(&name))
                                        .unwrap_or(false);
                                    if same_slot || same_name {
                                        if let Some(obj) = p.as_object_mut() {
                                            obj.insert("slotId".into(), json!(slot_id));
                                            obj.insert("ip".into(), json!(ip));
                                            obj.insert("ipAddress".into(), json!(ip));
                                        }
                                    }
                                }
                            }
                        }
                        st.broadcast_event(
                            "player:connect",
                            json!({
                                "serverId": srv_clone.id,
                                "serverName": srv_clone.name,
                                "slotId": slot_id,
                                "playerName": name,
                                "ip": ip,
                                "timestampMs": now_ms,
                            }),
                            json!({ "serverId": srv_clone.id }),
                        )
                        .await;
                        continue;
                    }

                    if let Some(c) = re_guid.captures(text) {
                        let guid = c[1].to_ascii_lowercase();
                        let slot_id = c[2].parse::<u32>().unwrap_or(0);
                        let name = c[3].trim().to_string();
                        let remembered_ip = st
                            .rcon_slot_ips
                            .read()
                            .await
                            .get(&srv_clone.id)
                            .and_then(|m| m.get(&slot_id))
                            .map(|(ip, _, _)| ip.clone())
                            .unwrap_or_default();
                        if let Some(pool) = st.db_pool.read().await.clone() {
                            let _ = upsert_live_player_dossier(
                                &pool,
                                &guid,
                                &name,
                                &remembered_ip,
                                &srv_clone.id,
                                &srv_clone.name,
                                slot_id as i32,
                                0,
                                true,
                            )
                            .await;
                        }
                        let mut updated_players_broadcast = None;
                        {
                            let mut sessions = st.live_sessions.write().await;
                            if let Some(snap) = sessions.get_mut(&srv_clone.id) {
                                snap.last_player_event_at = now_ms;
                                let mut matched = false;
                                for p in &mut snap.players {
                                    let same_slot = p.get("slotId").and_then(|v| v.as_u64()) == Some(slot_id as u64);
                                    let same_name = p
                                        .get("name")
                                        .and_then(|v| v.as_str())
                                        .map(|n| n.eq_ignore_ascii_case(&name))
                                        .unwrap_or(false);
                                    if same_slot || same_name {
                                        matched = true;
                                        if let Some(obj) = p.as_object_mut() {
                                            obj.insert("id".into(), json!(format!("{}:{}", srv_clone.id, guid)));
                                            obj.insert("guid".into(), json!(guid));
                                            obj.insert("verified".into(), json!(true));
                                            if !remembered_ip.is_empty() {
                                                let cur_ip = obj
                                                    .get("ip")
                                                    .and_then(|v| v.as_str())
                                                    .unwrap_or("");
                                                if cur_ip.is_empty() || cur_ip == "-" {
                                                    obj.insert("ip".into(), json!(remembered_ip));
                                                    obj.insert("ipAddress".into(), json!(remembered_ip));
                                                }
                                            }
                                        }
                                    }
                                }
                                if matched {
                                    updated_players_broadcast = Some((snap.players.clone(), snap.players.len()));
                                }
                            }
                        }
                        if let Some((players_now, count_now)) = updated_players_broadcast {
                            st.broadcast_event(
                                "server:players_updated",
                                json!({
                                    "serverId": srv_clone.id,
                                    "serverName": srv_clone.name,
                                    "players": players_now,
                                    "playersOnline": count_now,
                                    "isOnline": true,
                                }),
                                json!({ "serverId": srv_clone.id }),
                            )
                            .await;
                        }
                        continue;
                    }

                    if let Some(c) = re_disconnect.captures(text) {
                        let slot_id = c[1].parse::<u32>().unwrap_or(0);
                        let name = c[2].trim().to_string();
                        if let Some(m) = st.rcon_slot_ips.write().await.get_mut(&srv_clone.id) {
                            m.remove(&slot_id);
                        }
                        st.broadcast_event(
                            "player:disconnect",
                            json!({
                                "serverId": srv_clone.id,
                                "serverName": srv_clone.name,
                                "slotId": slot_id,
                                "playerName": name,
                                "timestampMs": now_ms,
                            }),
                            json!({ "serverId": srv_clone.id }),
                        )
                        .await;
                        continue;
                    }

                    if let Some(c) = re_kick.captures(text) {
                        let slot_id = c[1].parse::<u32>().unwrap_or(0);
                        let name = c[2].trim().to_string();
                        if let Some(m) = st.rcon_slot_ips.write().await.get_mut(&srv_clone.id) {
                            m.remove(&slot_id);
                        }
                        st.broadcast_event(
                            "player:kick",
                            json!({
                                "serverId": srv_clone.id,
                                "serverName": srv_clone.name,
                                "slotId": slot_id,
                                "playerName": name,
                                "raw": text,
                                "timestampMs": now_ms,
                            }),
                            json!({ "serverId": srv_clone.id }),
                        )
                        .await;
                        continue;
                    }

                    // 2. Skip ALL Arma Reforger broadcasts & RCON system noise from DB/chat
                    if is_reforger || is_reforger_or_system_noise_message(text) {
                        continue;
                    }

                    // 3. Parse real in-game chat message `(Side/Global/...) Nick: text`
                    let (channel, sender_name, message_body) =
                        if let Some(parsed) = parse_incoming_chat_line(text) {
                            (
                                parsed.channel.to_ascii_lowercase(),
                                parsed.sender,
                                parsed.message,
                            )
                        } else {
                            // Ignore noisy BattlEye status echoes
                            if text.starts_with("RCon admin #") || text.starts_with("Players on server") {
                                continue;
                            }
                            ("system".to_string(), "[BATTLEYE СЕРВЕР]".to_string(), text.to_string())
                        };

                    // Resolve sender GUID & slot from live session snapshot
                    let (sender_guid, sender_slot, online_count) = {
                        let sessions = st.live_sessions.read().await;
                        if let Some(snap) = sessions.get(&srv_clone.id) {
                            let found = snap.players.iter().find(|p| {
                                p.get("name")
                                    .and_then(|v| v.as_str())
                                    .map(|n| n.eq_ignore_ascii_case(&sender_name))
                                    .unwrap_or(false)
                            });
                            let g = found
                                .and_then(|p| p.get("guid"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let slot = found
                                .and_then(|p| p.get("slotId"))
                                .and_then(|v| v.as_u64())
                                .unwrap_or(0) as u32;
                            (g, slot, snap.players.len())
                        } else {
                            (String::new(), 0, 0)
                        }
                    };

                    let chat_id = format!("chat-{}-{now_ms}-{}", srv_clone.id, rand::random::<u16>());

                    // Persist to MariaDB game_chat_logs
                    if let Some(pool) = st.db_pool.read().await.clone() {
                        let _ = sqlx::query(
                            "INSERT IGNORE INTO `game_chat_logs`
                             (`id`, `server_id`, `server_name`, `channel`, `sender_name`, `sender_guid`, `message`, `timestamp_ms`)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                        )
                        .bind(&chat_id)
                        .bind(&srv_clone.id)
                        .bind(&srv_clone.name)
                        .bind(&channel)
                        .bind(&sender_name)
                        .bind(&sender_guid)
                        .bind(&message_body)
                        .bind(now_ms)
                        .execute(&pool)
                        .await;
                    }

                    // Update live session last_message_at so peek-events fallback sees new chat immediately
                    if let Some(snap) = st.live_sessions.write().await.get_mut(&srv_clone.id) {
                        snap.last_message_at = now_ms;
                        snap.pending_messages_count = snap.pending_messages_count.saturating_add(1);
                    }

                    // Broadcast live chat message to all connected clients via WebSocket/SSE
                    // (include timestamp, timestampMs & createdAt for full Desktop + Android compatibility)
                    let created_at_iso = Utc::now().to_rfc3339();
                    st.broadcast_event(
                        "chat:message",
                        json!({
                            "id": chat_id,
                            "serverId": srv_clone.id,
                            "serverName": srv_clone.name,
                            "channel": channel,
                            "senderName": sender_name,
                            "senderGuid": sender_guid,
                            "message": message_body,
                            "timestamp": now_ms,
                            "timestampMs": now_ms,
                            "createdAt": created_at_iso,
                        }),
                        json!({ "serverId": srv_clone.id }),
                    )
                    .await;

                    // 4. Real-time BattlEye chat moderation (bad words, flood, chat commands)
                    if channel != "system" && !sender_name.starts_with('[') {
                        let profile_opt = st.moderation_profiles.read().await.get(&srv_clone.id).cloned();
                        if let Some(profile) = profile_opt {
                            if profile.enabled {
                                let lp = LivePlayerState {
                                    slot_id: sender_slot,
                                    name: sender_name.clone(),
                                    guid: sender_guid.clone(),
                                    in_lobby: false,
                                    joined_at_ms: now_ms as u64,
                                };
                                let mut actions = Vec::new();
                                {
                                    let mut eng = st.moderation_engine.write().await;
                                    actions.extend(eng.evaluate_chat(
                                        &srv_clone.id,
                                        &profile,
                                        &lp,
                                        &message_body,
                                        now_ms as u64,
                                    ));
                                    if let Some(cmd_act) = eng.evaluate_chat_command(
                                        &srv_clone.id,
                                        &profile,
                                        &lp,
                                        &message_body,
                                        online_count,
                                        srv_clone.max_players.max(1) as usize,
                                        &srv_clone.current_map,
                                    ) {
                                        actions.push(cmd_act);
                                    }
                                }
                                if !actions.is_empty() {
                                    let action_summary = format!("Сработала BattlEye модерация ({} действ.) на игроке {}", actions.len(), sender_name);
                                    dispatch_moderation_actions(&sess_for_task, actions).await;
                                    st.broadcast_event("moderation:audit_entry", json!({ "serverId": srv_clone.id }), json!({})).await;
                                    crate::webhooks::dispatch_webhook_event(
                                        st.clone(),
                                        crate::webhooks::WebhookEventKind::Moderation,
                                        format!("🛡️ BattlEye модерация • {}", srv_clone.name),
                                        format!("{action_summary}\nСообщение: {message_body}"),
                                        0xF59E0B,
                                    );
                                }
                            }
                        }

                        // 5. Player report keyword detection (!report / !admin / !жалоба)
                        let msg_lower = message_body.to_lowercase();
                        let report_kws = st.webhook_config.read().await.report_keywords.clone();
                        if report_kws.iter().any(|kw| !kw.trim().is_empty() && msg_lower.contains(&kw.trim().to_lowercase())) {
                            let ticket = crate::team_ops::create_report_ticket_internal(
                                &st,
                                &srv_clone.id,
                                &srv_clone.name,
                                &sender_name,
                                &sender_guid,
                                sender_slot as i32,
                                &message_body,
                            )
                            .await;
                            st.broadcast_event(
                                "player:report",
                                json!({
                                    "id": ticket.id,
                                    "serverId": srv_clone.id,
                                    "serverName": srv_clone.name,
                                    "senderName": sender_name,
                                    "senderGuid": sender_guid,
                                    "message": message_body,
                                    "timestampMs": now_ms,
                                }),
                                json!({ "serverId": srv_clone.id }),
                            )
                            .await;
                            crate::webhooks::dispatch_webhook_event(
                                st.clone(),
                                crate::webhooks::WebhookEventKind::PlayerReport,
                                format!("🚨 Жалоба игрока на сервере {}", srv_clone.name),
                                format!("Игрок: {sender_name}\nСообщение: {message_body}"),
                                0xF97316,
                            );
                        }
                    }
                }
            }
        }
    });

    info!(
        "Persistent BattlEye UDP session established for [{}] ({}:{})",
        srv.name, srv.ip, connected_port
    );
    Ok(session_arc)
}

/// Formats multi-chunk RCON responses into clean Russian text without duplicating "Delivered".
fn format_rcon_responses(out: Vec<String>) -> String {
    let mut cleaned: Vec<String> = Vec::new();
    for raw in out {
        for line in raw.lines() {
            let t = line.trim();
            if t.is_empty() {
                continue;
            }
            let normalized = if t.eq_ignore_ascii_case("delivered") {
                "Доставлено".to_string()
            } else {
                t.to_string()
            };
            if normalized == "Доставлено" && cleaned.iter().any(|x| x == "Доставлено") {
                continue;
            }
            cleaned.push(normalized);
        }
    }
    if cleaned.is_empty() {
        "Доставлено".to_string()
    } else {
        cleaned.join("\n")
    }
}

/// Executes an RCON command on `srv`, reusing its persistent session if open (faster & zero extra login overhead)
/// or falling back to a one-shot `BattlEyeClient`.
pub async fn execute_rcon_on_server(
    state: &AppState,
    srv: &FullServerRecord,
    command: &str,
) -> Result<String, String> {
    let is_reforger = is_reforger_server_descriptor(Some(&srv.game_type), Some(&srv.name));
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err("Пустая RCON-команда отклонена".to_string());
    }
    if is_reforger && trimmed.to_ascii_lowercase().starts_with("say ") {
        return Ok("Arma Reforger: say -1 пропущен".to_string());
    }

    let chunks = split_battleye_say_command(trimmed, BATTLEYE_RCON_MAX_PAYLOAD_BYTES);

    // 0. On HA Hot Standby with MySQL connected: relay the command to the single Active Leader first
    // so ONLY ONE Control Server ever touches BattlEye RCON (zero duplicate admin slots, zero RConIP conflicts).
    let pool_opt = state.db_pool.read().await.clone();
    let is_standby = pool_opt.is_some() && !state.is_ha_leader().await;
    if is_standby {
        if let Some(pool) = &pool_opt {
            if let Some(relayed) = relay_rcon_command_via_leader(pool, state, &srv.id, trimmed).await {
                return relayed;
            }
        }
    }

    // 1. On Active Leader (or standalone without MySQL), reuse or establish the persistent session first.
    // On Hot Standby (only if leader relay unavailable), use a clean one-shot client without spawning a 0x02 listener.
    let use_persistent = !is_standby;
    if use_persistent {
        if let Ok(sess) = ensure_persistent_session(state, srv).await {
            let mut out = Vec::new();
            let mut session_failed = false;
            for ch in &chunks {
                match sess.execute(ch, 3000).await {
                    Ok(s) => out.push(s),
                    Err(e) => {
                        warn!(
                            "Persistent RCON session failed for [{}] on command (will evict & reconnect): {e}",
                            srv.name
                        );
                        session_failed = true;
                        break;
                    }
                }
            }
            if !session_failed {
                return Ok(format_rcon_responses(out));
            }
            // Evict stale/dead persistent session immediately before clean reconnect retry
            state.persistent_rcon.write().await.remove(&srv.id);
        }
    }

    // 2. Clean fresh BattlEye RCON login + verified 0x01 <seq> ACK delivery
    let known_port = state.rcon_known_ports.read().await.get(&srv.id).copied();
    let candidate_ports = build_rcon_candidate_ports_with_hint(srv, known_port);
    let mut last_err = "BattlEye RCON недоступен".to_string();
    let mut tried_ports = Vec::new();
    let mut auth_failed_ports = Vec::new();
    for rport in candidate_ports {
        let Ok(addr) = format!("{}:{}", srv.ip.trim(), rport).parse::<SocketAddr>() else {
            last_err = "Некорректный IP:RCON порт".to_string();
            continue;
        };
        tried_ports.push(rport.to_string());
        match BattlEyeClient::connect(addr, &srv.rcon_password, 2600).await {
            Ok(mut client) => {
                state.rcon_known_ports.write().await.insert(srv.id.clone(), rport);
                let mut out = Vec::new();
                let mut ok = true;
                for ch in &chunks {
                    match client.execute(ch, 3000).await {
                        Ok(s) => out.push(s),
                        Err(e) => {
                            last_err = format!("BattlEye RCON не подтвердил доставку ({e})");
                            ok = false;
                            break;
                        }
                    }
                }
                if ok {
                    return Ok(format_rcon_responses(out));
                }
            }
            Err(e) => {
                if matches!(e, RconError::AuthFailed) {
                    auth_failed_ports.push(rport);
                }
                last_err = format_rcon_connect_error(addr, &e);
            }
        }
    }
    Err(summarize_multi_port_rcon_failure(
        srv.ip.trim(),
        &tried_ports,
        &auth_failed_ports,
        last_err,
    ))
}

fn live_rcon_snapshot_kv_key(server_id: &str) -> String {
    format!("live_rcon_snapshot:{server_id}")
}

/// Relays an RCON command from a Hot Standby node to the Active Leader via MySQL (`arma_rcon_command_relay`).
/// Returns `Some(Ok(output))` or `Some(Err(err))` when handled by the Active Leader, or `None` if the relay
/// table is unavailable / leader did not respond within 4.5s (allowing caller to fall back cleanly).
async fn relay_rcon_command_via_leader(
    pool: &sqlx::MySqlPool,
    state: &AppState,
    server_id: &str,
    command: &str,
) -> Option<Result<String, String>> {
    use sqlx::Row;
    let relay_id = format!("rly-{}-{}", Utc::now().timestamp_millis(), rand::random::<u32>());
    let now_ms = Utc::now().timestamp_millis();
    let ins = sqlx::query(
        "INSERT INTO `arma_rcon_command_relay`
         (`id`, `server_id`, `command_text`, `requested_by`, `status`, `created_at_ms`)
         VALUES (?, ?, ?, ?, 'pending', ?)",
    )
    .bind(&relay_id)
    .bind(server_id)
    .bind(command)
    .bind(state.host_label.as_str())
    .bind(now_ms)
    .execute(pool)
    .await;

    if ins.is_err() {
        return None;
    }

    // Poll up to ~4.5s (every 120ms) for the Active Leader to complete execution
    for _ in 0..38 {
        tokio::time::sleep(Duration::from_millis(120)).await;
        if let Ok(Some(row)) = sqlx::query(
            "SELECT `status`, `result_text` FROM `arma_rcon_command_relay` WHERE `id` = ? LIMIT 1",
        )
        .bind(&relay_id)
        .fetch_optional(pool)
        .await
        {
            let status: String = row.try_get("status").unwrap_or_default();
            let result_text: String = row
                .try_get::<Option<String>, _>("result_text")
                .ok()
                .flatten()
                .unwrap_or_default();
            if status == "done" {
                return Some(Ok(if result_text.is_empty() {
                    "Доставлено".into()
                } else {
                    result_text
                }));
            }
            if status == "error" {
                return Some(Err(if result_text.is_empty() {
                    "Ошибка выполнения RCON на активном лидере".into()
                } else {
                    result_text
                }));
            }
        }
    }

    // Leader did not pick it up in time — cancel pending row so it won't execute late after fallback
    let _ = sqlx::query(
        "UPDATE `arma_rcon_command_relay` SET `status` = 'timeout' WHERE `id` = ? AND `status` = 'pending'",
    )
    .bind(&relay_id)
    .execute(pool)
    .await;
    None
}

/// Spawns the HA cluster coordination workers:
/// - On ACTIVE LEADER: executes relayed RCON commands from Standby nodes every 250ms using the
///   already-open persistent BattlEye sessions (zero extra logins, zero MaxRConAdmins exhaustion).
/// - On HOT STANDBY: mirrors new chat rows from MySQL into Standby's SSE/WebSocket stream every 3s
///   and hydrates `live_sessions` from the Active Leader's MySQL snapshots.
pub fn spawn_ha_relay_and_chat_sync(state: AppState) {
    // 1. Active Leader command relay worker (250ms tick)
    let st_relay = state.clone();
    tokio::spawn(async move {
        use sqlx::Row;
        let mut ticker = tokio::time::interval(Duration::from_millis(250));
        let mut prune_counter: u32 = 0;
        loop {
            ticker.tick().await;
            if !st_relay.is_ha_leader().await {
                continue;
            }
            let Some(pool) = st_relay.db_pool.read().await.clone() else {
                continue;
            };
            let cutoff_ms = Utc::now().timestamp_millis() - 15_000;
            let Ok(rows) = sqlx::query(
                "SELECT `id`, `server_id`, `command_text` FROM `arma_rcon_command_relay`
                 WHERE `status` = 'pending' AND `created_at_ms` >= ?
                 ORDER BY `created_at_ms` ASC LIMIT 10",
            )
            .bind(cutoff_ms)
            .fetch_all(&pool)
            .await
            else {
                continue;
            };

            if !rows.is_empty() {
                let servers = load_servers_from_sql(&pool).await.unwrap_or_default();
                for r in rows {
                    let id: String = r.try_get("id").unwrap_or_default();
                    let server_id: String = r.try_get("server_id").unwrap_or_default();
                    let cmd: String = r.try_get("command_text").unwrap_or_default();
                    // Atomically claim row so even during failover no command runs twice
                    let claimed = sqlx::query(
                        "UPDATE `arma_rcon_command_relay` SET `status` = 'running' WHERE `id` = ? AND `status` = 'pending'",
                    )
                    .bind(&id)
                    .execute(&pool)
                    .await
                    .map(|res| res.rows_affected() > 0)
                    .unwrap_or(false);
                    if !claimed {
                        continue;
                    }
                    let res = if let Some(srv) = servers.iter().find(|s| s.id == server_id) {
                        execute_rcon_on_server(&st_relay, srv, &cmd).await
                    } else {
                        Err(format!("Сервер {server_id} не найден в БД"))
                    };
                    let (final_status, final_text) = match res {
                        Ok(out) => ("done", out),
                        Err(err) => ("error", err),
                    };
                    let _ = sqlx::query(
                        "UPDATE `arma_rcon_command_relay`
                         SET `status` = ?, `result_text` = ?, `completed_at_ms` = ?
                         WHERE `id` = ?",
                    )
                    .bind(final_status)
                    .bind(&final_text)
                    .bind(Utc::now().timestamp_millis())
                    .bind(&id)
                    .execute(&pool)
                    .await;
                }
            }

            prune_counter = prune_counter.wrapping_add(1);
            if prune_counter % 240 == 0 {
                let old_ms = Utc::now().timestamp_millis() - 300_000;
                let _ = sqlx::query("DELETE FROM `arma_rcon_command_relay` WHERE `created_at_ms` < ?")
                    .bind(old_ms)
                    .execute(&pool)
                    .await;
            }
        }
    });

    // 2. Hot Standby live chat & live_sessions mirror (3s tick)
    let st_sync = state;
    tokio::spawn(async move {
        use sqlx::Row;
        let mut ticker = tokio::time::interval(Duration::from_secs(3));
        let mut last_chat_ts_ms: i64 = Utc::now().timestamp_millis();
        let mut seen_chat_ids: std::collections::VecDeque<String> = std::collections::VecDeque::with_capacity(200);
        let mut snap_tick: u32 = 0;

        loop {
            ticker.tick().await;
            if st_sync.is_ha_leader().await {
                last_chat_ts_ms = Utc::now().timestamp_millis();
                continue;
            }
            let Some(pool) = st_sync.db_pool.read().await.clone() else {
                continue;
            };

            // Tail new game_chat_logs rows written by the Active Leader and push to Standby SSE/WS clients
            if let Ok(rows) = sqlx::query(
                "SELECT `id`, `server_id`, `server_name`, `channel`, `sender_name`, `sender_guid`, `message`, `timestamp_ms`
                 FROM `game_chat_logs`
                 WHERE `timestamp_ms` >= ? AND `channel` NOT IN ('admin_team', 'admin_dm')
                 ORDER BY `timestamp_ms` ASC LIMIT 60",
            )
            .bind(last_chat_ts_ms.saturating_sub(1500))
            .fetch_all(&pool)
            .await
            {
                for r in rows {
                    let cid: String = r.try_get("id").unwrap_or_default();
                    let ts_ms: i64 = r.try_get("timestamp_ms").unwrap_or(0);
                    if ts_ms > last_chat_ts_ms {
                        last_chat_ts_ms = ts_ms;
                    }
                    if cid.is_empty() || seen_chat_ids.iter().any(|x| x == &cid) {
                        continue;
                    }
                    seen_chat_ids.push_back(cid.clone());
                    while seen_chat_ids.len() > 200 {
                        seen_chat_ids.pop_front();
                    }
                    let server_id: String = r.try_get::<Option<String>, _>("server_id").ok().flatten().unwrap_or_default();
                    let server_name: String = r.try_get::<Option<String>, _>("server_name").ok().flatten().unwrap_or_default();
                    let channel: String = r.try_get::<Option<String>, _>("channel").ok().flatten().unwrap_or_else(|| "global".into());
                    let sender_name: String = r.try_get::<Option<String>, _>("sender_name").ok().flatten().unwrap_or_default();
                    let sender_guid: String = r.try_get::<Option<String>, _>("sender_guid").ok().flatten().unwrap_or_default();
                    let message: String = r.try_get::<Option<String>, _>("message").ok().flatten().unwrap_or_default();
                    let created_at = chrono::DateTime::from_timestamp_millis(ts_ms)
                        .unwrap_or_else(Utc::now)
                        .to_rfc3339();
                    st_sync
                        .broadcast_event(
                            "chat:message",
                            json!({
                                "id": cid,
                                "serverId": server_id,
                                "serverName": server_name,
                                "channel": channel,
                                "senderName": sender_name,
                                "senderGuid": sender_guid,
                                "message": message,
                                "timestamp": ts_ms,
                                "timestampMs": ts_ms,
                                "createdAt": created_at,
                            }),
                            json!({ "serverId": server_id }),
                        )
                        .await;
                }
            }

            // Every ~9s refresh Standby's live_sessions mirror from the Active Leader's MySQL snapshots
            snap_tick = snap_tick.wrapping_add(1);
            if snap_tick % 3 == 1 {
                if let Ok(servers) = load_servers_from_sql(&pool).await {
                    let now_ms = Utc::now().timestamp_millis();
                    for srv in servers {
                        if !srv.enabled {
                            continue;
                        }
                        if let Some(snap) = load_kv_json(&pool, &live_rcon_snapshot_kv_key(&srv.id)).await {
                            let updated_ms = snap.get("updatedAtMs").and_then(|v| v.as_i64()).unwrap_or(0);
                            if now_ms.saturating_sub(updated_ms) <= 60_000 {
                                let players = snap
                                    .get("players")
                                    .and_then(|v| v.as_array())
                                    .cloned()
                                    .unwrap_or_default();
                                let auth = snap
                                    .get("rconAuthenticated")
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(false);
                                st_sync.live_sessions.write().await.insert(
                                    srv.id.clone(),
                                    LiveRconSessionSnapshot {
                                        key: srv.id.clone(),
                                        server_id: srv.id.clone(),
                                        server_name: srv.name.clone(),
                                        ip: srv.ip.clone(),
                                        rcon_port: 0,
                                        has_rcon_port: srv.rcon_port > 0,
                                        authenticated: auth,
                                        last_player_event_at: updated_ms,
                                        last_message_at: last_chat_ts_ms,
                                        last_players_updated_at: updated_ms,
                                        pending_player_events_count: 0,
                                        pending_messages_count: 0,
                                        known_players_count: players.len(),
                                        players,
                                    },
                                );
                            }
                        }
                    }
                }
            }
        }
    });
}

/// Inspects a single configured Arma server via Steam A2S + persistent BattlEye UDP RCON,
/// enforcing Arma Reforger "status and players only" mode, strict `serverId` isolation,
/// live dossier upsert, telemetry recording, HA Leader->Standby live snapshot sharing, and BattlEye enforcement.
pub async fn inspect_server_once(state: &AppState, srv: &FullServerRecord) -> Value {
    inspect_server_once_ext(state, srv, false).await
}

pub async fn inspect_server_once_ext(
    state: &AppState,
    srv: &FullServerRecord,
    manual_user_refresh: bool,
) -> Value {
    if !srv.enabled {
        state.persistent_rcon.write().await.remove(&srv.id);
        state.rcon_inspect_cache.write().await.remove(&srv.id);
        return json!({
            "success": false,
            "rconAuthenticated": false,
            "a2sSuccess": false,
            "status": "disabled",
            "serverPersistedByServer": true,
            "serverVersion": env!("CARGO_PKG_VERSION"),
            "players": [],
            "serverMessages": [],
            "playerEvents": [],
            "availableMissions": [],
            "latencyMs": 0
        });
    }

    // Serialize concurrent polls for the same game server across all connected admin panels + 15s poller
    // so BattlEye RCON and Steam A2S are never hit by overlapping bursts.
    let inspect_lock = state.rcon_inspect_lock(&srv.id).await;
    let _inspect_guard = inspect_lock.lock().await;

    let now_ms = Utc::now().timestamp_millis();
    if !manual_user_refresh && !srv.id.is_empty() {
        if let Some((cached_ms, cached_val)) = state.rcon_inspect_cache.read().await.get(&srv.id).cloned() {
            let age_ms = now_ms.saturating_sub(cached_ms);
            let cached_auth = cached_val
                .get("isAuthoritativePlayers")
                .and_then(|v| v.as_bool())
                .or_else(|| cached_val.get("rconAuthenticated").and_then(|v| v.as_bool()))
                .unwrap_or(false);
            let max_ttl = if cached_auth { 2600 } else { 1400 };
            if age_ms >= 0 && age_ms <= max_ttl {
                let mut resp = cached_val;
                if let Some(obj) = resp.as_object_mut() {
                    obj.insert("coalescedCache".into(), json!(true));
                    obj.insert("serverPersistedByServer".into(), json!(true));
                }
                return resp;
            }
        }
    }

    let mut is_reforger = is_reforger_server_descriptor(Some(&srv.game_type), Some(&srv.name));
    let pool_opt_for_ha = state.db_pool.read().await.clone();
    let is_standby = pool_opt_for_ha.is_some() && !state.is_ha_leader().await;

    // HA Hot Standby fast-path:
    // Reuse the Active Leader's fresh (< 45s) authoritative RCON/Reforger-A2S snapshot from MySQL instead of
    // opening duplicate BattlEye RCON logins that exhaust MaxRConAdmins or get killed every 15s!
    if is_standby {
        if let Some(pool) = &pool_opt_for_ha {
            if let Some(snap) = load_kv_json(pool, &live_rcon_snapshot_kv_key(&srv.id)).await {
                let updated_ms = snap.get("updatedAtMs").and_then(|v| v.as_i64()).unwrap_or(0);
                let age_ms = now_ms.saturating_sub(updated_ms);
                let snap_rcon_ok = snap
                    .get("rconAuthenticated")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let snap_a2s_ok = snap
                    .get("a2sSuccess")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if age_ms >= 0 && age_ms <= 45_000 && (snap_rcon_ok || (is_reforger && snap_a2s_ok)) {
                    let mut resp = snap.clone();
                    if let Some(obj) = resp.as_object_mut() {
                        obj.insert("servedFromHaLeader".into(), json!(true));
                    }
                    return resp;
                }
            }
        }
    }

    let known_a2s_port = state.a2s_known_ports.read().await.get(&srv.id).copied();
    let a2s_candidates = build_a2s_candidate_ports_with_hint(srv, is_reforger, known_a2s_port);
    let mut a2s_info = None;
    let mut winning_a2s_addr: Option<SocketAddr> = None;
    let mut winning_a2s_port: u16 = 0;
    let mut a2s_players = Vec::new();
    let mut latency_ms: u64 = 0;

    if let Some(&primary_a2s_port) = a2s_candidates.first() {
        if let Ok(addr) = format!("{}:{}", srv.ip.trim(), primary_a2s_port).parse::<SocketAddr>() {
            if let Ok(info_res) = query_a2s_info(addr, 2000).await {
                latency_ms = info_res.ping_ms;
                a2s_info = Some(info_res);
                winning_a2s_addr = Some(addr);
                winning_a2s_port = primary_a2s_port;
            }
        }
    }

    // If primary A2S port did not respond and there are fallback ports (e.g. Arma Reforger 17777 / custom port),
    // probe all remaining A2S candidate ports concurrently so discovery finishes in < 1.6s total.
    if a2s_info.is_none() && a2s_candidates.len() > 1 {
        let mut join_set = tokio::task::JoinSet::new();
        let ip_trimmed = srv.ip.trim().to_string();
        for &cand_port in &a2s_candidates[1..] {
            if let Ok(addr) = format!("{ip_trimmed}:{cand_port}").parse::<SocketAddr>() {
                join_set.spawn(async move {
                    query_a2s_info(addr, 1600)
                        .await
                        .ok()
                        .map(|info| (cand_port, addr, info))
                });
            }
        }
        while let Some(joined) = join_set.join_next().await {
            if let Ok(Some((found_port, found_addr, info_res))) = joined {
                latency_ms = info_res.ping_ms;
                a2s_info = Some(info_res);
                winning_a2s_addr = Some(found_addr);
                winning_a2s_port = found_port;
                join_set.abort_all();
                break;
            }
        }
    }

    if let (Some(addr), Some(info_res)) = (winning_a2s_addr, a2s_info.as_ref()) {
        if winning_a2s_port > 0 && !srv.id.is_empty() {
            state
                .a2s_known_ports
                .write()
                .await
                .insert(srv.id.clone(), winning_a2s_port);
        }
        if info_res.folder.to_ascii_lowercase().contains("reforger")
            || info_res.game.to_ascii_lowercase().contains("reforger")
        {
            is_reforger = true;
        }
        if is_reforger || info_res.players > 0 {
            match query_a2s_players(addr, 2400).await {
                Ok(pl) => {
                    a2s_players = pl;
                }
                Err(_) if is_reforger && info_res.players > 0 => {
                    // Single quick UDP retry on Arma Reforger when A2S_INFO reports active players
                    if let Ok(pl_retry) = query_a2s_players(addr, 2400).await {
                        a2s_players = pl_retry;
                    }
                }
                Err(_) => {}
            }
        }
    }

    let mut rcon_authenticated = false;
    let mut rcon_error: Option<String> = None;
    let mut players_json: Vec<Value> = Vec::new();
    let mut live_states: Vec<LivePlayerState> = Vec::new();

    if !srv.rcon_password.trim().is_empty() {
        let mut raw_players_opt: Option<String> = None;
        let mut active_sess_opt: Option<Arc<PersistentBattlEyeSession>> = None;

        if is_standby {
            // Standby fallback (only when leader snapshot is missing/stale): use one-shot BattlEyeClient
            // without spawning a duplicate 0x02 chat/moderation listener
            let known_port = state.rcon_known_ports.read().await.get(&srv.id).copied();
            let mut last_err = "BattlEye RCON недоступен".to_string();
            let mut tried_ports = Vec::new();
            let mut auth_failed_ports = Vec::new();
            for rport in build_rcon_candidate_ports_with_hint(srv, known_port) {
                let Ok(addr) = format!("{}:{}", srv.ip.trim(), rport).parse::<SocketAddr>() else {
                    continue;
                };
                tried_ports.push(rport.to_string());
                match BattlEyeClient::connect(addr, &srv.rcon_password, 2400).await {
                    Ok(mut client) => match client.execute("players", 2800).await {
                        Ok(raw) => {
                            state.rcon_known_ports.write().await.insert(srv.id.clone(), rport);
                            rcon_authenticated = true;
                            raw_players_opt = Some(raw);
                            break;
                        }
                        Err(e) => {
                            last_err = format!("Ошибка чтения списка игроков RCON ({addr}): {e}");
                        }
                    },
                    Err(e) => {
                        if matches!(e, RconError::AuthFailed) {
                            auth_failed_ports.push(rport);
                        }
                        last_err = format_rcon_connect_error(addr, &e);
                    }
                }
            }
            if !rcon_authenticated {
                rcon_error = Some(summarize_multi_port_rcon_failure(
                    srv.ip.trim(),
                    &tried_ports,
                    &auth_failed_ports,
                    last_err,
                ));
            }
        } else {
            // Active Leader (or standalone): use persistent DaRT-style serialized session (4500ms timeout
            // to tolerate Arma 3 AI/mission freezes); only evict & reconnect if the session itself died.
            match ensure_persistent_session(state, srv).await {
                Ok(sess) => match sess.execute("players", 4500).await {
                    Ok(raw) => {
                        rcon_authenticated = true;
                        raw_players_opt = Some(raw);
                        active_sess_opt = Some(sess);
                    }
                    Err(first_err) => {
                        if sess.is_alive() {
                            // Session is still alive (single transient Arma 3 lag spike) — retry on the SAME socket
                            // instead of burning a new RCon admin slot!
                            warn!(
                                "Transient RCON `players` timeout for [{}] ({first_err}) — retrying on existing session",
                                srv.name
                            );
                            match sess.execute("players", 4500).await {
                                Ok(raw) => {
                                    rcon_authenticated = true;
                                    raw_players_opt = Some(raw);
                                    active_sess_opt = Some(sess);
                                }
                                Err(retry_err) => {
                                    rcon_error = Some(format!(
                                        "Сервер временно не ответил на `players` ({retry_err})"
                                    ));
                                }
                            }
                        } else {
                            warn!(
                                "Persistent RCON session died for [{}] ({first_err}) — reconnecting once",
                                srv.name
                            );
                            state.persistent_rcon.write().await.remove(&srv.id);
                            match ensure_persistent_session(state, srv).await {
                                Ok(fresh_sess) => match fresh_sess.execute("players", 4500).await {
                                    Ok(raw) => {
                                        rcon_authenticated = true;
                                        raw_players_opt = Some(raw);
                                        active_sess_opt = Some(fresh_sess);
                                    }
                                    Err(retry_err) => {
                                        rcon_error = Some(format!(
                                            "Команда `players` не ответила после переподключения ({retry_err})"
                                        ));
                                    }
                                },
                                Err(e) => {
                                    rcon_error = Some(e);
                                }
                            }
                        }
                    }
                },
                Err(e) => {
                    rcon_error = Some(e);
                }
            }
        }

        if let Some(mut raw_players) = raw_players_opt {
            let mut parsed = parse_players_output(&raw_players);
            // Some Enfusion / Arma Reforger builds respond to `#players` when `players` returns empty or unknown command
            if is_reforger
                && parsed.is_empty()
                && (raw_players.to_ascii_lowercase().contains("unknown")
                    || a2s_info.as_ref().map(|a| a.players > 0).unwrap_or(false))
            {
                if let Some(ref sess) = active_sess_opt {
                    if let Ok(alt_raw) = sess.execute("#players", 3000).await {
                        let alt_parsed = parse_players_output(&alt_raw);
                        if !alt_parsed.is_empty() {
                            raw_players = alt_raw;
                            parsed = alt_parsed;
                        }
                    }
                }
            }
            let _ = &raw_players;
            let a2s_meta_by_name: std::collections::HashMap<String, (i32, f32)> = a2s_players
                .iter()
                .filter(|ap| !ap.name.trim().is_empty())
                .map(|ap| (ap.name.trim().to_lowercase(), (ap.score, ap.duration_secs)))
                .collect();
            let pool_opt = state.db_pool.read().await.clone();
            let prev_live_players = state
                .live_sessions
                .read()
                .await
                .get(&srv.id)
                .map(|s| s.players.clone())
                .unwrap_or_default();

            for p in parsed {
                if !p.ip.is_empty() && p.ip != "-" {
                    state
                        .rcon_slot_ips
                        .write()
                        .await
                        .entry(srv.id.clone())
                        .or_default()
                        .insert(p.slot_id, (p.ip.clone(), p.name.clone(), now_ms));
                }

                // Resolve GUID when BattlEye still shows `-` during initial BE Master handshake:
                // 1) check if `Verified GUID` 0x02 broadcast already arrived in `live_sessions`
                // 2) otherwise check exact (current_nickname + last_ip) match in `arma_player_dossiers`
                let mut resolved_guid = if p.guid == "-" {
                    String::new()
                } else {
                    p.guid.clone()
                };
                if resolved_guid.is_empty() {
                    if let Some(prev) = prev_live_players.iter().find(| item | {
                        let same_slot = item.get("slotId").and_then(|v| v.as_u64()) == Some(p.slot_id as u64);
                        let same_name = item
                            .get("name")
                            .and_then(|v| v.as_str())
                            .map(|n| n.eq_ignore_ascii_case(&p.name))
                            .unwrap_or(false);
                        same_slot && same_name
                    }) {
                        if let Some(g) = prev.get("guid").and_then(|v| v.as_str()) {
                            if crate::db::is_valid_battleye_guid(g) {
                                resolved_guid = g.to_ascii_lowercase();
                            }
                        }
                    }
                }
                if resolved_guid.is_empty() && !p.ip.is_empty() {
                    if let Some(pool) = &pool_opt {
                        if let Ok(Some(db_guid)) = sqlx::query_scalar::<_, String>(
                            "SELECT `player_guid` FROM `arma_player_dossiers`
                             WHERE `last_ip` = ? AND LOWER(`current_nickname`) = LOWER(?)
                             ORDER BY `last_seen` DESC LIMIT 1",
                        )
                        .bind(&p.ip)
                        .bind(&p.name)
                        .fetch_optional(pool)
                        .await
                        {
                            if crate::db::is_valid_battleye_guid(&db_guid) {
                                resolved_guid = db_guid.to_ascii_lowercase();
                            }
                        }
                    }
                }

                if let Some(pool) = &pool_opt {
                    if !resolved_guid.is_empty() {
                        let _ = upsert_live_player_dossier(
                            pool,
                            &resolved_guid,
                            &p.name,
                            &p.ip,
                            &srv.id,
                            &srv.name,
                            p.slot_id as i32,
                            p.ping as i32,
                            true,
                        )
                        .await;
                    }
                }
                live_states.push(LivePlayerState {
                    slot_id: p.slot_id,
                    name: p.name.clone(),
                    guid: if resolved_guid.is_empty() {
                        p.guid.clone()
                    } else {
                        resolved_guid.clone()
                    },
                    in_lobby: p.in_lobby,
                    joined_at_ms: now_ms as u64,
                });
                let unique_id = if !resolved_guid.is_empty() {
                    format!("{}:{}", srv.id, resolved_guid)
                } else {
                    format!("{}:slot-{}:{}", srv.id, p.slot_id, p.name)
                };
                let (a2s_score, a2s_dur_secs) = a2s_meta_by_name
                    .get(&p.name.trim().to_lowercase())
                    .copied()
                    .unwrap_or((0, 0.0));
                let dur_mins = if a2s_dur_secs > 0.0 {
                    ((a2s_dur_secs / 60.0).round() as i32).max(1)
                } else {
                    1
                };
                players_json.push(json!({
                    "id": unique_id,
                    "slotId": p.slot_id,
                    "name": p.name,
                    "ip": p.ip.clone(),
                    "ipAddress": p.ip,
                    "ping": p.ping,
                    "guid": resolved_guid,
                    "verified": p.verified,
                    "inLobby": p.in_lobby,
                    "status": if p.in_lobby { "Lobby" } else { "In Game" },
                    "connectionState": if p.in_lobby { "lobby" } else { "in_game" },
                    "isAlive": !p.in_lobby,
                    "score": a2s_score,
                    "durationSecs": a2s_dur_secs,
                    "durationMinutes": dur_mins,
                    "serverId": srv.id,
                }));
            }

            // BattlEye periodic enforcement (nickValidation, whitelist, reservedSlots, lobbyIdle) — Active Leader only
            if let Some(sess) = active_sess_opt {
                if !is_reforger && !live_states.is_empty() {
                    let profile_opt = state.moderation_profiles.read().await.get(&srv.id).cloned();
                    if let Some(profile) = profile_opt {
                        if profile.enabled {
                            let mut actions = Vec::new();
                            {
                                let mut eng = state.moderation_engine.write().await;
                                for p in &live_states {
                                    if let Some(act) = eng.evaluate_nick(&srv.id, &profile, p) {
                                        actions.push(act);
                                    }
                                    if let Some(act) = eng.evaluate_whitelist(&srv.id, &profile, p) {
                                        actions.push(act);
                                    }
                                }
                                actions.extend(eng.evaluate_reserved_slots(&srv.id, &profile, &live_states));
                                actions.extend(eng.evaluate_lobby_idle(
                                    &srv.id,
                                    &profile,
                                    &live_states,
                                    now_ms as u64,
                                ));
                            }
                            if !actions.is_empty() {
                                dispatch_moderation_actions(&sess, actions).await;
                            }
                        }
                    }
                }
            }
        }
    } else if !is_reforger {
        rcon_error = Some("Не задан RCON-пароль в настройках сервера".into());
    }

    // On Arma Reforger, many dedicated servers do not enable `"rcon"` in `config.json` (only Steam A2S on UDP 17777).
    // Suppress UDP timeout banners when A2S succeeded unless an active RCON port explicitly rejected the password.
    if is_reforger && !rcon_authenticated && a2s_info.is_some() {
        let is_explicit_bad_pass = rcon_error
            .as_deref()
            .map(|msg| msg.contains("Неверный RCON-пароль"))
            .unwrap_or(false);
        if !is_explicit_bad_pass {
            rcon_error = None;
        }
    }

    // Fallback / merge Steam A2S_PLAYER list if BattlEye/Enfusion RCON did not return all players
    // (primary live player list source for Arma Reforger servers without Enfusion RCON, and fallback on temporary BE errors),
    // preserving any recently captured live IP/GUID/slot/ping from `live_sessions` or `rcon_slot_ips`.
    if !a2s_players.is_empty() && (players_json.is_empty() && !rcon_authenticated || is_reforger) {
        let recent_live = state
            .live_sessions
            .read()
            .await
            .get(&srv.id)
            .filter(|s| now_ms.saturating_sub(s.last_players_updated_at) <= 180_000)
            .map(|s| s.players.clone())
            .unwrap_or_default();
        let recent_slot_ips = state
            .rcon_slot_ips
            .read()
            .await
            .get(&srv.id)
            .cloned()
            .unwrap_or_default();

        let mut seen_a2s_names: std::collections::HashSet<String> = players_json
            .iter()
            .filter_map(|item| item.get("name").and_then(|v| v.as_str()))
            .map(|n| n.trim().to_lowercase())
            .collect();
        for (idx, p) in a2s_players.iter().enumerate() {
            let trimmed_name = p.name.trim();
            if trimmed_name.is_empty() {
                continue;
            }
            let name_key = trimmed_name.to_lowercase();
            if !seen_a2s_names.insert(name_key) {
                continue;
            }
            let prev_p = recent_live.iter().find(|item| {
                item.get("name")
                    .and_then(|v| v.as_str())
                    .map(|n| n.eq_ignore_ascii_case(trimmed_name))
                    .unwrap_or(false)
            });
            let mut preserved_ip = prev_p
                .and_then(|item| item.get("ip"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let preserved_guid = prev_p
                .and_then(|item| item.get("guid"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let preserved_ping = prev_p
                .and_then(|item| item.get("ping"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let mut preserved_slot = prev_p
                .and_then(|item| item.get("slotId"))
                .and_then(|v| v.as_u64())
                .map(|v| v as usize)
                .unwrap_or_else(|| {
                    if p.index > 0 {
                        p.index as usize
                    } else {
                        players_json.len() + 1
                    }
                });
            if preserved_ip.is_empty() {
                if let Some((slot_num, (ip_str, _, ts_ms))) = recent_slot_ips
                    .iter()
                    .find(|(_, (_, n, ts))| n.eq_ignore_ascii_case(trimmed_name) && now_ms.saturating_sub(*ts) <= 180_000)
                {
                    if *ts_ms > 0 {
                        preserved_ip = ip_str.clone();
                        preserved_slot = *slot_num as usize;
                    }
                }
            }
            let dur_mins = if p.duration_secs > 0.0 {
                ((p.duration_secs / 60.0).round() as i32).max(1)
            } else {
                1
            };

            players_json.push(json!({
                "id": if !preserved_guid.is_empty() {
                    format!("{}:{}", srv.id, preserved_guid)
                } else {
                    format!("a2s:{}:{}:{}", srv.id, idx, trimmed_name)
                },
                "slotId": preserved_slot,
                "name": trimmed_name,
                "ip": preserved_ip.clone(),
                "ipAddress": preserved_ip,
                "ping": preserved_ping,
                "guid": preserved_guid,
                "verified": !preserved_guid.is_empty(),
                "inLobby": false,
                "status": "In Game",
                "connectionState": "in_game",
                "isAlive": true,
                "score": p.score,
                "durationSecs": p.duration_secs,
                "durationMinutes": dur_mins,
                "serverId": srv.id,
            }));
        }
    }

    let is_online = rcon_authenticated || a2s_info.is_some();
    let is_authoritative_players = rcon_authenticated || (is_reforger && a2s_info.is_some());
    let a2s_reported_players = a2s_info.as_ref().map(|a| a.players as i32).unwrap_or(0);
    let players_count = if rcon_authenticated && !is_reforger {
        players_json.len() as i32
    } else {
        (players_json.len() as i32).max(a2s_reported_players)
    };
    let max_players = a2s_info
        .as_ref()
        .map(|a| a.max_players as i32)
        .filter(|&m| m > 0)
        .unwrap_or(srv.max_players);
    let (current_map, mission) = if is_reforger {
        if let Some(a) = &a2s_info {
            parse_reforger_map_and_scenario(&a.map, &a.game, &a.keywords, &srv.name)
        } else {
            let clean_prev_map = srv.current_map.trim();
            let clean_prev_mis = srv.mission.trim();
            let stale_non_reforger_map = matches!(
                clean_prev_map.to_ascii_lowercase().as_str(),
                "" | "stratis" | "altis" | "takistan" | "malden" | "arma reforger"
            );
            let stale_generic_mis = clean_prev_mis.eq_ignore_ascii_case("arma reforger");
            if clean_prev_map.ends_with(".conf") {
                parse_reforger_map_and_scenario(clean_prev_map, clean_prev_mis, "", &srv.name)
            } else if clean_prev_mis.ends_with(".conf") {
                parse_reforger_map_and_scenario(clean_prev_mis, clean_prev_map, "", &srv.name)
            } else {
                (
                    if stale_non_reforger_map {
                        "Everon".to_string()
                    } else {
                        clean_prev_map.to_string()
                    },
                    if stale_generic_mis {
                        String::new()
                    } else {
                        clean_prev_mis.to_string()
                    },
                )
            }
        }
    } else {
        (
            a2s_info
                .as_ref()
                .map(|a| a.map.clone())
                .filter(|m| !m.is_empty())
                .unwrap_or_else(|| srv.current_map.clone()),
            a2s_info
                .as_ref()
                .map(|a| a.game.clone())
                .filter(|m| !m.is_empty())
                .unwrap_or_else(|| srv.mission.clone()),
        )
    };

    let active_rcon_port = state
        .rcon_known_ports
        .read()
        .await
        .get(&srv.id)
        .copied()
        .unwrap_or(srv.rcon_port);
    let snapshot = LiveRconSessionSnapshot {
        key: srv.id.clone(),
        server_id: srv.id.clone(),
        server_name: srv.name.clone(),
        ip: srv.ip.clone(),
        rcon_port: active_rcon_port,
        has_rcon_port: active_rcon_port > 0 || srv.rcon_port > 0,
        authenticated: rcon_authenticated,
        last_player_event_at: now_ms,
        last_message_at: 0,
        last_players_updated_at: now_ms,
        pending_player_events_count: 0,
        pending_messages_count: 0,
        known_players_count: players_json.len(),
        players: players_json.clone(),
    };
    state
        .live_sessions
        .write()
        .await
        .insert(srv.id.clone(), snapshot);

    if let Some(pool) = state.db_pool.read().await.clone() {
        let now_str = Utc::now().to_rfc3339();
        let _ = sqlx::query(
            "UPDATE `arma_servers`
             SET `is_online` = ?, `players_online` = ?, `max_players` = ?, `current_map` = ?,
                 `mission` = ?, `query_latency_ms` = ?, `last_query_time` = ?
             WHERE `id` = ?",
        )
        .bind(if is_online { 1i8 } else { 0i8 })
        .bind(players_count)
        .bind(max_players)
        .bind(&current_map)
        .bind(&mission)
        .bind(latency_ms as i32)
        .bind(&now_str)
        .bind(&srv.id)
        .execute(&pool)
        .await;
    }

    // Anti-flap debounced online/offline status filter for VK/Telegram/Discord + Android Push alerts:
    // Prevents false-alarm spam on brief 1-2s UDP packet loss; fires ONLY on sustained server outage.
    let mut confirmed_status_broadcast: Option<(bool, String)> = None;
    {
        let wh_cfg = state.webhook_config.read().await.clone();
        let fail_threshold = wh_cfg.server_down_fail_threshold.clamp(2, 30);
        let min_down_ms = (wh_cfg.server_down_min_sec.clamp(10, 1800) as i64) * 1000;
        let cooldown_ms = (wh_cfg.server_status_cooldown_sec.min(7200) as i64) * 1000;

        let mut status_map = state.last_online_state.write().await;
        let tracker = status_map.entry(srv.id.clone()).or_default();

        if is_online {
            tracker.consecutive_failures = 0;
            tracker.first_failure_at_ms = None;
            tracker.consecutive_successes = tracker.consecutive_successes.saturating_add(1);

            match tracker.confirmed_online {
                None => {
                    tracker.confirmed_online = Some(true);
                }
                Some(false) => {
                    // Confirm recovery after 2 consecutive healthy polls (anti-flap)
                    if tracker.consecutive_successes >= 2
                        && (cooldown_ms == 0 || now_ms - tracker.last_up_alert_at_ms >= cooldown_ms)
                    {
                        tracker.confirmed_online = Some(true);
                        tracker.last_up_alert_at_ms = now_ms;
                        let body = format!(
                            "Сервер {} ({}:{}) снова ОНЛАЙН. Карта: {}, игроков: {}/{}.",
                            srv.name, srv.ip, srv.port, current_map, players_count, max_players
                        );
                        confirmed_status_broadcast = Some((true, body.clone()));
                        crate::webhooks::dispatch_webhook_event(
                            state.clone(),
                            crate::webhooks::WebhookEventKind::ServerUp,
                            format!("🟢 Сервер восстановлен: {}", srv.name),
                            body,
                            0x10B981,
                        );
                    }
                }
                Some(true) => {}
            }
        } else {
            tracker.consecutive_successes = 0;
            match tracker.confirmed_online {
                None => {
                    // On initial startup, remember offline servers without firing false outage alerts
                    tracker.confirmed_online = Some(false);
                }
                Some(true) => {
                    tracker.consecutive_failures = tracker.consecutive_failures.saturating_add(1);
                    let first_fail = *tracker.first_failure_at_ms.get_or_insert(now_ms);
                    let elapsed_ms = now_ms.saturating_sub(first_fail);
                    if tracker.consecutive_failures >= fail_threshold
                        && elapsed_ms >= min_down_ms
                        && (cooldown_ms == 0 || now_ms - tracker.last_down_alert_at_ms >= cooldown_ms)
                    {
                        tracker.confirmed_online = Some(false);
                        tracker.last_down_alert_at_ms = now_ms;
                        let down_sec = (elapsed_ms / 1000).max(1);
                        let body = format!(
                            "Сервер {} ({}:{}) не отвечает {} сек ({} проверок подряд) — подтверждённый ОФФЛАЙН.",
                            srv.name, srv.ip, srv.port, down_sec, tracker.consecutive_failures
                        );
                        confirmed_status_broadcast = Some((false, body.clone()));
                        crate::webhooks::dispatch_webhook_event(
                            state.clone(),
                            crate::webhooks::WebhookEventKind::ServerDown,
                            format!("🔴 Сервер недоступен: {}", srv.name),
                            body,
                            0xEF4444,
                        );
                    }
                }
                Some(false) => {}
            }
        }
    }
    if let Some((online_now, details)) = confirmed_status_broadcast {
        state
            .broadcast_event(
                "server:status_changed",
                json!({
                    "serverId": srv.id,
                    "serverName": srv.name,
                    "online": online_now,
                    "details": details,
                    "playersOnline": players_count,
                    "maxPlayers": max_players,
                    "currentMap": current_map,
                    "timestampMs": now_ms,
                }),
                json!({ "serverId": srv.id }),
            )
            .await;
    }

    // FPS Watchdog: detect sustained low server FPS (< 12 FPS for 3 consecutive polls, 10-min cooldown)
    if is_online && srv.server_fps > 0 && srv.server_fps < 12 {
        let mut fps_map = state.low_fps_tracker.write().await;
        let entry = fps_map.entry(srv.id.clone()).or_insert((0, 0));
        entry.0 = entry.0.saturating_add(1);
        if entry.0 >= 3 && now_ms - entry.1 >= 600_000 {
            entry.1 = now_ms;
            crate::webhooks::dispatch_webhook_event(
                state.clone(),
                crate::webhooks::WebhookEventKind::FpsDrop,
                format!("⚠️ Просадка FPS (Watchdog): {}", srv.name),
                format!(
                    "Сервер {} держит низкий FPS ({} FPS) при {} игроках. Рекомендуется проверка или рестарт.",
                    srv.name, srv.server_fps, players_count
                ),
                0xF59E0B,
            );
            state
                .broadcast_event(
                    "server:fps_watchdog",
                    json!({ "serverId": srv.id, "serverName": srv.name, "fps": srv.server_fps }),
                    json!({ "serverId": srv.id }),
                )
                .await;
        }
    } else if is_online && srv.server_fps >= 15 {
        state.low_fps_tracker.write().await.remove(&srv.id);
    }

    state
        .broadcast_event(
            "server:players_updated",
            json!({
                "serverId": srv.id,
                "serverName": srv.name,
                "players": players_json,
                "playersOnline": players_count,
                "maxPlayers": max_players,
                "isOnline": is_online,
                "currentMap": current_map,
                "mission": mission,
                "latencyMs": latency_ms,
            }),
            json!({ "serverId": srv.id }),
        )
        .await;

    let result_payload = json!({
        "success": is_online,
        "rconAuthenticated": rcon_authenticated,
        "isAuthoritativePlayers": is_authoritative_players,
        "a2sSuccess": a2s_info.is_some(),
        "a2sPort": winning_a2s_port,
        "rconError": rcon_error,
        "serverId": srv.id,
        "isReforger": is_reforger,
        "serverPersistedByServer": true,
        "serverVersion": env!("CARGO_PKG_VERSION"),
        "players": players_json,
        "playersOnline": players_count,
        "maxPlayers": max_players,
        "currentMap": current_map,
        "mission": mission,
        "latencyMs": latency_ms,
        "updatedAtMs": now_ms,
        "serverMessages": [],
        "playerEvents": [],
        "availableMissions": [],
    });

    if !srv.id.is_empty() {
        state
            .rcon_inspect_cache
            .write()
            .await
            .insert(srv.id.clone(), (now_ms, result_payload.clone()));
    }

    // Publish authoritative live RCON / Arma Reforger A2S snapshot to MySQL when Active Leader succeeds so Hot Standby
    // Control Servers can serve live player lists instantly with zero duplicate RCON logins.
    if is_authoritative_players && state.is_ha_leader().await {
        if let Some(pool) = state.db_pool.read().await.clone() {
            let _ = save_kv_json(&pool, &live_rcon_snapshot_kv_key(&srv.id), &result_payload).await;
        }
    }

    result_payload
}

pub fn spawn_background_poller(state: AppState) {
    tokio::spawn(async move {
        info!("Background 24/7 persistent RCON/A2S/Moderation poller started (interval: 15s)");
        let mut ticker = tokio::time::interval(Duration::from_secs(15));
        let mut tick_count: u64 = 0;
        loop {
            ticker.tick().await;
            tick_count += 1;
            let pool_opt = state.db_pool.read().await.clone();
            let Some(pool) = pool_opt else {
                continue;
            };
            // HA Active/Standby guard: ONLY the single elected Active Leader holds 24/7 persistent RCON
            // sessions, captures live chat into MySQL, runs automated BattlEye moderation, and sends webhooks.
            // Hot Standby servers remain ready to take over automatically within seconds on leader failure.
            if !state.is_ha_leader().await {
                if !state.persistent_rcon.read().await.is_empty() {
                    state.persistent_rcon.write().await.clear();
                }
                continue;
            }
            match load_servers_from_sql(&pool).await {
                Ok(servers) => {
                    for srv in servers {
                        if !srv.enabled {
                            state.persistent_rcon.write().await.remove(&srv.id);
                            continue;
                        }
                        let st = state.clone();
                        let should_record_telemetry = tick_count % 4 == 1; // every ~60s
                        tokio::spawn(async move {
                            let res = inspect_server_once(&st, &srv).await;
                            if should_record_telemetry {
                                if let Some(p) = st.db_pool.read().await.clone() {
                                    let now_ms = Utc::now().timestamp_millis();
                                    let tid = format!("tel-{}-{now_ms}", srv.id);
                                    let _ = sqlx::query(
                                        "INSERT IGNORE INTO `arma_server_telemetry`
                                         (`id`, `server_id`, `timestamp_ms`, `players_online`, `max_players`, `server_fps`, `latency_ms`, `is_online`, `current_map`)
                                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                    )
                                    .bind(&tid)
                                    .bind(&srv.id)
                                    .bind(now_ms)
                                    .bind(res.get("playersOnline").and_then(|v| v.as_i64()).unwrap_or(0) as i32)
                                    .bind(res.get("maxPlayers").and_then(|v| v.as_i64()).unwrap_or(64) as i32)
                                    .bind(srv.server_fps)
                                    .bind(res.get("latencyMs").and_then(|v| v.as_i64()).unwrap_or(0) as i32)
                                    .bind(if res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) { 1i8 } else { 0i8 })
                                    .bind(res.get("currentMap").and_then(|v| v.as_str()).unwrap_or(""))
                                    .execute(&p)
                                    .await;
                                }
                            }
                        });
                    }
                }
                Err(e) => {
                    warn!("Background poller failed to read arma_servers: {e}");
                }
            }
        }
    });
}
