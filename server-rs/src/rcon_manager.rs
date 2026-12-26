use crate::db::{
    load_kv_json, load_servers_from_sql, save_kv_json, upsert_live_player_dossier, FullServerRecord,
};
use crate::state::{AppState, LiveRconSessionSnapshot};
use arma_moderation_core::{LivePlayerState, ModerationAction};
use arma_rcon_core::{
    is_reforger_or_system_noise_message, is_reforger_server_descriptor, parse_incoming_chat_line,
    parse_players_output, query_a2s_info, query_a2s_players, split_battleye_say_command,
    BattlEyeClient, LiveRconBroadcast, PersistentBattlEyeSession, RconError,
    BATTLEYE_RCON_MAX_PAYLOAD_BYTES,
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

/// Builds deduplicated BattlEye RCON candidate ports in priority order:
/// 1) configured `rcon_port`
/// 2) game `port` (some Arma 2 / Arma 3 servers listen on the game port)
/// 3) `port - 1` (standard Arma 3 `RConPort`, e.g. 2601 for game port 2602 or 2301 for 2302)
/// 4) `port + 4` (classic BattlEye default, e.g. 2306 for game port 2302)
pub fn build_rcon_candidate_ports(srv: &FullServerRecord) -> Vec<u16> {
    let mut ports = Vec::with_capacity(4);
    let mut push_unique = |p: u16| {
        if p > 0 && !ports.contains(&p) {
            ports.push(p);
        }
    };
    push_unique(srv.rcon_port);
    push_unique(srv.port);
    if srv.port > 1 {
        push_unique(srv.port - 1);
    }
    if srv.port > 0 && srv.port <= u16::MAX - 4 {
        push_unique(srv.port + 4);
    }
    ports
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

    let candidate_ports = build_rcon_candidate_ports(srv);
    if candidate_ports.is_empty() {
        return Err("Не задан RCON-порт сервера".into());
    }

    let mut connected_pair = None;
    let mut connected_port = srv.rcon_port;
    let mut last_err = "BattlEye RCON недоступен".to_string();
    let mut tried_ports = Vec::new();

    for rport in candidate_ports {
        let Ok(addr) = format!("{}:{}", srv.ip.trim(), rport).parse::<SocketAddr>() else {
            last_err = format!("Некорректный адрес {}:{}", srv.ip.trim(), rport);
            continue;
        };
        tried_ports.push(rport.to_string());
        match PersistentBattlEyeSession::connect(addr, &srv.rcon_password, 2600).await {
            Ok(pair) => {
                connected_pair = Some(pair);
                connected_port = rport;
                break;
            }
            Err(e) => {
                let is_auth_failed = matches!(e, RconError::AuthFailed);
                let msg = format_rcon_connect_error(addr, &e);
                warn!("BattlEye RCON connect failed for [{}] ({addr}): {e}", srv.name);
                last_err = msg;
                // Wrong password on an actively responding BattlEye port — fail fast without trying other ports
                if is_auth_failed {
                    return Err(last_err);
                }
            }
        }
    }

    let Some((session, mut rx)) = connected_pair else {
        return Err(if tried_ports.len() > 1 {
            format!(
                "Нет ответа BattlEye RCON от {} (порты: {}) — проверьте RConPort, RConIP, MaxRConAdmins и файрвол",
                srv.ip.trim(),
                tried_ports.join(", ")
            )
        } else {
            last_err
        });
    };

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
                        if let Some(pool) = st.db_pool.read().await.clone() {
                            let _ = upsert_live_player_dossier(
                                &pool,
                                &guid,
                                &name,
                                "",
                                &srv_clone.id,
                                &srv_clone.name,
                                slot_id as i32,
                                0,
                                true,
                            )
                            .await;
                        }
                        continue;
                    }

                    if let Some(c) = re_disconnect.captures(text) {
                        let slot_id = c[1].parse::<u32>().unwrap_or(0);
                        let name = c[2].trim().to_string();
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

    // 1. On Active Leader (or standalone without MySQL), reuse or establish the persistent session first.
    // On Hot Standby, NEVER spawn a duplicate persistent 0x02 chat/moderation listener — use a clean one-shot client.
    let use_persistent = state.is_ha_leader().await || state.db_pool.read().await.is_none();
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

    // 2. Clean fresh BattlEye RCON login + verified 0x01 <seq> ACK delivery (tries rcon_port, game port, port-1, port+4)
    let candidate_ports = build_rcon_candidate_ports(srv);
    let mut last_err = "BattlEye RCON недоступен".to_string();
    for rport in candidate_ports {
        let Ok(addr) = format!("{}:{}", srv.ip.trim(), rport).parse::<SocketAddr>() else {
            last_err = "Некорректный IP:RCON порт".to_string();
            continue;
        };
        match BattlEyeClient::connect(addr, &srv.rcon_password, 3000).await {
            Ok(mut client) => {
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
                let is_auth = matches!(e, RconError::AuthFailed);
                last_err = format_rcon_connect_error(addr, &e);
                if is_auth {
                    break;
                }
            }
        }
    }
    Err(last_err)
}

fn live_rcon_snapshot_kv_key(server_id: &str) -> String {
    format!("live_rcon_snapshot:{server_id}")
}

/// Inspects a single configured Arma server via Steam A2S + persistent BattlEye UDP RCON,
/// enforcing Arma Reforger "status and players only" mode, strict `serverId` isolation,
/// live dossier upsert, telemetry recording, HA Leader->Standby live snapshot sharing, and BattlEye enforcement.
pub async fn inspect_server_once(state: &AppState, srv: &FullServerRecord) -> Value {
    if !srv.enabled {
        state.persistent_rcon.write().await.remove(&srv.id);
        return json!({
            "success": false,
            "rconAuthenticated": false,
            "a2sSuccess": false,
            "status": "disabled",
            "players": [],
            "serverMessages": [],
            "playerEvents": [],
            "availableMissions": [],
            "latencyMs": 0
        });
    }

    let now_ms = Utc::now().timestamp_millis();
    let is_reforger = is_reforger_server_descriptor(Some(&srv.game_type), Some(&srv.name));
    let pool_opt_for_ha = state.db_pool.read().await.clone();
    let is_standby = pool_opt_for_ha.is_some() && !state.is_ha_leader().await;

    // HA Hot Standby fast-path:
    // Reuse the Active Leader's fresh (< 45s) authoritative RCON snapshot from MySQL instead of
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
                if age_ms >= 0 && age_ms <= 45_000 && snap_rcon_ok {
                    let mut resp = snap.clone();
                    if let Some(obj) = resp.as_object_mut() {
                        obj.insert("servedFromHaLeader".into(), json!(true));
                    }
                    return resp;
                }
            }
        }
    }

    let query_port = srv.port.saturating_add(1);
    let mut a2s_info = None;
    let mut a2s_players = Vec::new();
    let mut latency_ms: u64 = 0;

    for candidate_port in [query_port, srv.port] {
        if let Ok(addr) = format!("{}:{}", srv.ip.trim(), candidate_port).parse::<SocketAddr>() {
            if let Ok(info_res) = query_a2s_info(addr, 2200).await {
                latency_ms = info_res.ping_ms;
                if is_reforger || info_res.players > 0 {
                    if let Ok(pl) = query_a2s_players(addr, 2200).await {
                        a2s_players = pl;
                    }
                }
                a2s_info = Some(info_res);
                break;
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
            let mut last_err = "BattlEye RCON недоступен".to_string();
            for rport in build_rcon_candidate_ports(srv) {
                let Ok(addr) = format!("{}:{}", srv.ip.trim(), rport).parse::<SocketAddr>() else {
                    continue;
                };
                match BattlEyeClient::connect(addr, &srv.rcon_password, 2600).await {
                    Ok(mut client) => match client.execute("players", 2800).await {
                        Ok(raw) => {
                            rcon_authenticated = true;
                            raw_players_opt = Some(raw);
                            break;
                        }
                        Err(e) => {
                            last_err = format!("Ошибка чтения списка игроков RCON ({addr}): {e}");
                        }
                    },
                    Err(e) => {
                        let is_auth = matches!(e, RconError::AuthFailed);
                        last_err = format_rcon_connect_error(addr, &e);
                        if is_auth {
                            break;
                        }
                    }
                }
            }
            if !rcon_authenticated {
                rcon_error = Some(last_err);
            }
        } else {
            // Active Leader (or standalone): use persistent session with auto-evict + single clean reconnect retry
            match ensure_persistent_session(state, srv).await {
                Ok(sess) => match sess.execute("players", 3000).await {
                    Ok(raw) => {
                        rcon_authenticated = true;
                        raw_players_opt = Some(raw);
                        active_sess_opt = Some(sess);
                    }
                    Err(first_err) => {
                        warn!(
                            "Persistent RCON `players` failed for [{}] ({first_err}) — evicting stale session and reconnecting once",
                            srv.name
                        );
                        state.persistent_rcon.write().await.remove(&srv.id);
                        match ensure_persistent_session(state, srv).await {
                            Ok(fresh_sess) => match fresh_sess.execute("players", 3000).await {
                                Ok(raw) => {
                                    rcon_authenticated = true;
                                    raw_players_opt = Some(raw);
                                    active_sess_opt = Some(fresh_sess);
                                }
                                Err(retry_err) => {
                                    state.persistent_rcon.write().await.remove(&srv.id);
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
                },
                Err(e) => {
                    rcon_error = Some(e);
                }
            }
        }

        if let Some(raw_players) = raw_players_opt {
            let parsed = parse_players_output(&raw_players);
            let pool_opt = state.db_pool.read().await.clone();
            for p in parsed {
                if let Some(pool) = &pool_opt {
                    if !p.guid.is_empty() && p.guid != "-" {
                        let _ = upsert_live_player_dossier(
                            pool,
                            &p.guid,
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
                    guid: p.guid.clone(),
                    in_lobby: p.in_lobby,
                    joined_at_ms: now_ms as u64,
                });
                let clean_guid = if p.guid == "-" { "" } else { p.guid.as_str() };
                let unique_id = if !clean_guid.is_empty() {
                    format!("{}:{}", srv.id, clean_guid)
                } else {
                    format!("{}:slot-{}:{}", srv.id, p.slot_id, p.name)
                };
                players_json.push(json!({
                    "id": unique_id,
                    "slotId": p.slot_id,
                    "name": p.name,
                    "ip": p.ip.clone(),
                    "ipAddress": p.ip,
                    "ping": p.ping,
                    "guid": clean_guid,
                    "verified": p.verified,
                    "inLobby": p.in_lobby,
                    "status": if p.in_lobby { "Lobby" } else { "In Game" },
                    "connectionState": if p.in_lobby { "lobby" } else { "in_game" },
                    "isAlive": !p.in_lobby,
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

    // Fallback to Steam A2S_PLAYER list if BattlEye RCON did not return players (Reforger or temporary RCON error)
    if players_json.is_empty() && !a2s_players.is_empty() && (!rcon_authenticated || is_reforger) {
        let mut seen_a2s_names = std::collections::HashSet::new();
        for (idx, p) in a2s_players.iter().enumerate() {
            let trimmed_name = p.name.trim();
            if trimmed_name.is_empty() {
                continue;
            }
            let name_key = trimmed_name.to_lowercase();
            if !seen_a2s_names.insert(name_key) {
                continue;
            }
            players_json.push(json!({
                "id": format!("a2s:{}:{}:{}", srv.id, idx, trimmed_name),
                "slotId": if p.index > 0 { p.index as usize } else { idx + 1 },
                "name": trimmed_name,
                "ip": "",
                "ipAddress": "",
                "ping": 0,
                "guid": "",
                "verified": false,
                "inLobby": false,
                "status": "In Game",
                "connectionState": "in_game",
                "isAlive": true,
                "serverId": srv.id,
            }));
        }
    }

    let is_online = rcon_authenticated || a2s_info.is_some();
    let players_count = if !players_json.is_empty() {
        players_json.len() as i32
    } else {
        a2s_info.as_ref().map(|a| a.players as i32).unwrap_or(0)
    };
    let max_players = a2s_info
        .as_ref()
        .map(|a| a.max_players as i32)
        .unwrap_or(srv.max_players);
    let current_map = a2s_info
        .as_ref()
        .map(|a| a.map.clone())
        .filter(|m| !m.is_empty())
        .unwrap_or_else(|| srv.current_map.clone());
    let mission = a2s_info
        .as_ref()
        .map(|a| a.game.clone())
        .filter(|m| !m.is_empty())
        .unwrap_or_else(|| srv.mission.clone());

    let snapshot = LiveRconSessionSnapshot {
        key: srv.id.clone(),
        server_id: srv.id.clone(),
        server_name: srv.name.clone(),
        ip: srv.ip.clone(),
        rcon_port: 0,
        has_rcon_port: srv.rcon_port > 0,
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
        "isAuthoritativePlayers": rcon_authenticated,
        "a2sSuccess": a2s_info.is_some(),
        "rconError": rcon_error,
        "serverId": srv.id,
        "isReforger": is_reforger,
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

    // Publish authoritative live RCON snapshot to MySQL when Active Leader succeeds so Hot Standby
    // Control Servers can serve live player IPs/GUIDs/pings instantly with zero duplicate RCON logins.
    if rcon_authenticated && state.is_ha_leader().await {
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
