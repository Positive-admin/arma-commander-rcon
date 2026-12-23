use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NickValidationConfig {
    pub enabled: bool,
    pub min_length: usize,
    pub max_length: usize,
    pub allowed_chars_only: bool,
    pub forbidden_names: Vec<String>,
    pub kick_message: String,
}

impl Default for NickValidationConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            min_length: 2,
            max_length: 32,
            allowed_chars_only: false,
            forbidden_names: vec!["admin".into(), "server".into()],
            kick_message: "Недопустимый никнейм".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BadWordsConfig {
    pub enabled: bool,
    pub words: Vec<String>,
    pub max_warnings: u32,
    pub action: String, // "kick" | "ban"
    pub ban_minutes: u32,
    pub warning_message: String,
    pub kick_message: String,
}

impl Default for BadWordsConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            words: Vec::new(),
            max_warnings: 3,
            action: "kick".into(),
            ban_minutes: 60,
            warning_message: "Предупреждение ({current}/{max}): соблюдайте культуру речи!".into(),
            kick_message: "Превышен лимит предупреждений за нарушения в чате".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FloodControlConfig {
    pub enabled: bool,
    pub max_messages: usize,
    pub window_seconds: u64,
    pub kick_message: String,
}

impl Default for FloodControlConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            max_messages: 5,
            window_seconds: 10,
            kick_message: "Кик за флуд в чате".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReservedSlotsConfig {
    pub enabled: bool,
    pub public_cap: usize,
    pub vip_guids: Vec<String>,
    pub kick_message: String,
}

impl Default for ReservedSlotsConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            public_cap: 30,
            vip_guids: Vec::new(),
            kick_message: "Слот зарезервирован для VIP / Администрации".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LobbyIdleConfig {
    pub enabled: bool,
    pub max_idle_seconds: u64,
    pub warn_before_seconds: u64,
    pub kick_message: String,
}

impl Default for LobbyIdleConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            max_idle_seconds: 300,
            warn_before_seconds: 60,
            kick_message: "Кик за длительный простой в лобби".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatCommandsConfig {
    pub enabled: bool,
    pub prefix: String,
    #[serde(default)]
    pub custom_replies: HashMap<String, String>,
}

impl Default for ChatCommandsConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            prefix: "!".into(),
            custom_replies: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhitelistConfig {
    pub enabled: bool,
    pub allowed_guids: Vec<String>,
    pub kick_message: String,
}

impl Default for WhitelistConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            allowed_guids: Vec::new(),
            kick_message: "Сервер работает в режиме Whitelist (нет доступа)".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModerationProfile {
    pub enabled: bool,
    #[serde(default)]
    pub admin_guids: Vec<String>,
    #[serde(default)]
    pub nick_validation: NickValidationConfig,
    #[serde(default)]
    pub bad_words: BadWordsConfig,
    #[serde(default)]
    pub flood_control: FloodControlConfig,
    #[serde(default)]
    pub whitelist: WhitelistConfig,
    #[serde(default)]
    pub reserved_slots: ReservedSlotsConfig,
    #[serde(default)]
    pub lobby_idle: LobbyIdleConfig,
    #[serde(default)]
    pub chat_commands: ChatCommandsConfig,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum ModerationAction {
    SayPlayer { slot_id: u32, text: String },
    SayGlobal { text: String },
    Kick { slot_id: u32, reason: String },
    Ban {
        guid: String,
        slot_id: u32,
        minutes: u32,
        reason: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationAuditEntry {
    pub id: String,
    pub timestamp: String,
    pub server_id: String,
    pub rule: String,
    pub player_name: String,
    pub player_guid: String,
    pub action: String,
    pub details: String,
}

#[derive(Debug, Clone)]
pub struct LivePlayerState {
    pub slot_id: u32,
    pub name: String,
    pub guid: String,
    pub in_lobby: bool,
    pub joined_at_ms: u64,
}

pub struct ModerationRuntimeEngine {
    warnings: HashMap<String, u32>,
    chat_timestamps: HashMap<String, VecDeque<u64>>,
    lobby_since: HashMap<String, u64>,
    lobby_warned: HashSet<String>,
    audit_logs: VecDeque<ModerationAuditEntry>,
}

impl Default for ModerationRuntimeEngine {
    fn default() -> Self {
        Self {
            warnings: HashMap::new(),
            chat_timestamps: HashMap::new(),
            lobby_since: HashMap::new(),
            lobby_warned: HashSet::new(),
            audit_logs: VecDeque::with_capacity(500),
        }
    }
}

impl ModerationRuntimeEngine {
    fn is_admin(profile: &ModerationProfile, guid: &str) -> bool {
        let g = guid.trim().to_ascii_lowercase();
        !g.is_empty()
            && profile
                .admin_guids
                .iter()
                .any(|a| a.trim().to_ascii_lowercase() == g)
    }

    fn push_audit(
        &mut self,
        server_id: &str,
        rule: &str,
        player_name: &str,
        player_guid: &str,
        action: &str,
        details: &str,
    ) {
        if self.audit_logs.len() >= 500 {
            self.audit_logs.pop_back();
        }
        self.audit_logs.push_front(ModerationAuditEntry {
            id: format!("mod-{}", Utc::now().timestamp_nanos_opt().unwrap_or(0)),
            timestamp: Utc::now().to_rfc3339(),
            server_id: server_id.to_string(),
            rule: rule.to_string(),
            player_name: player_name.to_string(),
            player_guid: player_guid.to_string(),
            action: action.to_string(),
            details: details.to_string(),
        });
    }

    pub fn audit_logs(&self) -> Vec<ModerationAuditEntry> {
        self.audit_logs.iter().cloned().collect()
    }

    pub fn clear_audit_logs(&mut self) {
        self.audit_logs.clear();
    }

    pub fn evaluate_nick(
        &mut self,
        server_id: &str,
        profile: &ModerationProfile,
        player: &LivePlayerState,
    ) -> Option<ModerationAction> {
        if !profile.enabled || !profile.nick_validation.enabled || Self::is_admin(profile, &player.guid)
        {
            return None;
        }
        let cfg = &profile.nick_validation;
        let name = player.name.trim();
        let char_len = name.chars().count();
        let lower = name.to_lowercase();

        let invalid_len = char_len < cfg.min_length || char_len > cfg.max_length;
        let forbidden = cfg
            .forbidden_names
            .iter()
            .any(|f| !f.trim().is_empty() && lower.contains(&f.trim().to_lowercase()));
        let bad_chars = cfg.allowed_chars_only
            && !name
                .chars()
                .all(|c| c.is_alphanumeric() || " _-[]().|".contains(c));

        if invalid_len || forbidden || bad_chars {
            self.push_audit(
                server_id,
                "nickValidation",
                &player.name,
                &player.guid,
                "kick",
                &cfg.kick_message,
            );
            return Some(ModerationAction::Kick {
                slot_id: player.slot_id,
                reason: cfg.kick_message.clone(),
            });
        }
        None
    }

    pub fn evaluate_whitelist(
        &mut self,
        server_id: &str,
        profile: &ModerationProfile,
        player: &LivePlayerState,
    ) -> Option<ModerationAction> {
        if !profile.enabled || !profile.whitelist.enabled || Self::is_admin(profile, &player.guid) {
            return None;
        }
        let g = player.guid.trim().to_ascii_lowercase();
        let allowed = !g.is_empty()
            && profile
                .whitelist
                .allowed_guids
                .iter()
                .any(|x| x.trim().to_ascii_lowercase() == g);
        if !allowed {
            self.push_audit(
                server_id,
                "whitelist",
                &player.name,
                &player.guid,
                "kick",
                &profile.whitelist.kick_message,
            );
            return Some(ModerationAction::Kick {
                slot_id: player.slot_id,
                reason: profile.whitelist.kick_message.clone(),
            });
        }
        None
    }

    pub fn evaluate_chat_command(
        &mut self,
        server_id: &str,
        profile: &ModerationProfile,
        player: &LivePlayerState,
        message: &str,
        online_count: usize,
        max_players: usize,
        current_map: &str,
    ) -> Option<ModerationAction> {
        if !profile.enabled || !profile.chat_commands.enabled {
            return None;
        }
        let prefix = if profile.chat_commands.prefix.trim().is_empty() {
            "!"
        } else {
            profile.chat_commands.prefix.trim()
        };
        let trimmed = message.trim();
        let rest = trimmed.strip_prefix(prefix)?;
        let cmd = rest.split_whitespace().next()?.to_ascii_lowercase();

        let reply = match cmd.as_str() {
            "players" | "online" => format!(
                "Онлайн: {online_count}/{max_players} | Карта: {}",
                if current_map.is_empty() { "—" } else { current_map }
            ),
            "time" | "msk" => {
                let msk = Utc::now() + chrono::Duration::hours(3);
                format!("Время сервера (МСК): {}", msk.format("%H:%M:%S"))
            }
            "help" => "Доступные команды: !players, !online, !time, !help".to_string(),
            other => profile
                .chat_commands
                .custom_replies
                .get(other)
                .cloned()?,
        };

        self.push_audit(
            server_id,
            "chatCommands",
            &player.name,
            &player.guid,
            "reply",
            &format!("{prefix}{cmd} -> {reply}"),
        );
        Some(ModerationAction::SayPlayer {
            slot_id: player.slot_id,
            text: reply,
        })
    }

    pub fn evaluate_chat(
        &mut self,
        server_id: &str,
        profile: &ModerationProfile,
        player: &LivePlayerState,
        message: &str,
        now_ms: u64,
    ) -> Vec<ModerationAction> {
        if !profile.enabled || Self::is_admin(profile, &player.guid) {
            return Vec::new();
        }
        let mut actions = Vec::new();
        let key = format!("{}:{}", server_id, player.guid.to_ascii_lowercase());

        // 1. Flood control
        if profile.flood_control.enabled && profile.flood_control.max_messages > 0 {
            let window_ms = profile.flood_control.window_seconds.max(1) * 1000;
            let q = self.chat_timestamps.entry(key.clone()).or_default();
            while let Some(&ts) = q.front() {
                if now_ms.saturating_sub(ts) > window_ms {
                    q.pop_front();
                } else {
                    break;
                }
            }
            q.push_back(now_ms);
            if q.len() > profile.flood_control.max_messages {
                q.clear();
                let reason = profile.flood_control.kick_message.clone();
                self.push_audit(
                    server_id,
                    "floodControl",
                    &player.name,
                    &player.guid,
                    "kick",
                    &reason,
                );
                actions.push(ModerationAction::Kick {
                    slot_id: player.slot_id,
                    reason,
                });
                return actions;
            }
        }

        // 2. Bad words + warning escalation
        if profile.bad_words.enabled && !profile.bad_words.words.is_empty() {
            let lower = message.to_lowercase();
            let matched = profile
                .bad_words
                .words
                .iter()
                .find(|w| !w.trim().is_empty() && lower.contains(&w.trim().to_lowercase()));
            if let Some(word) = matched {
                let count = self.warnings.entry(key).or_insert(0);
                *count += 1;
                let current = *count;
                let max_w = profile.bad_words.max_warnings.max(1);
                if current >= max_w {
                    if profile.bad_words.action.eq_ignore_ascii_case("ban") {
                        self.push_audit(
                            server_id,
                            "badWords",
                            &player.name,
                            &player.guid,
                            "ban",
                            &format!("Word '{word}' ({current}/{max_w})"),
                        );
                        actions.push(ModerationAction::Ban {
                            guid: player.guid.clone(),
                            slot_id: player.slot_id,
                            minutes: profile.bad_words.ban_minutes,
                            reason: profile.bad_words.kick_message.clone(),
                        });
                    } else {
                        self.push_audit(
                            server_id,
                            "badWords",
                            &player.name,
                            &player.guid,
                            "kick",
                            &format!("Word '{word}' ({current}/{max_w})"),
                        );
                        actions.push(ModerationAction::Kick {
                            slot_id: player.slot_id,
                            reason: profile.bad_words.kick_message.clone(),
                        });
                    }
                } else {
                    let warn_text = profile
                        .bad_words
                        .warning_message
                        .replace("{current}", &current.to_string())
                        .replace("{max}", &max_w.to_string());
                    self.push_audit(
                        server_id,
                        "badWords",
                        &player.name,
                        &player.guid,
                        "warn",
                        &format!("Word '{word}' ({current}/{max_w})"),
                    );
                    actions.push(ModerationAction::SayPlayer {
                        slot_id: player.slot_id,
                        text: warn_text,
                    });
                }
            }
        }

        actions
    }

    pub fn evaluate_reserved_slots(
        &mut self,
        server_id: &str,
        profile: &ModerationProfile,
        players: &[LivePlayerState],
    ) -> Vec<ModerationAction> {
        if !profile.enabled || !profile.reserved_slots.enabled {
            return Vec::new();
        }
        let cap = profile.reserved_slots.public_cap;
        if players.len() <= cap {
            return Vec::new();
        }

        let vips: HashSet<String> = profile
            .reserved_slots
            .vip_guids
            .iter()
            .map(|g| g.trim().to_ascii_lowercase())
            .collect();

        let mut candidates: Vec<&LivePlayerState> = players
            .iter()
            .filter(|p| {
                let g = p.guid.trim().to_ascii_lowercase();
                !Self::is_admin(profile, &g) && !vips.contains(&g)
            })
            .collect();

        // Kick newest non-VIP players first
        candidates.sort_by(|a, b| b.joined_at_ms.cmp(&a.joined_at_ms));

        let excess = players.len().saturating_sub(cap);
        let mut actions = Vec::new();
        for victim in candidates.into_iter().take(excess) {
            self.push_audit(
                server_id,
                "reservedSlots",
                &victim.name,
                &victim.guid,
                "kick",
                &profile.reserved_slots.kick_message,
            );
            actions.push(ModerationAction::Kick {
                slot_id: victim.slot_id,
                reason: profile.reserved_slots.kick_message.clone(),
            });
        }
        actions
    }

    pub fn evaluate_lobby_idle(
        &mut self,
        server_id: &str,
        profile: &ModerationProfile,
        players: &[LivePlayerState],
        now_ms: u64,
    ) -> Vec<ModerationAction> {
        if !profile.enabled || !profile.lobby_idle.enabled {
            return Vec::new();
        }

        let active_keys: HashSet<String> = players
            .iter()
            .filter(|p| p.in_lobby)
            .map(|p| format!("{}:{}", server_id, p.guid.to_ascii_lowercase()))
            .collect();
        self.lobby_since.retain(|k, _| active_keys.contains(k));
        self.lobby_warned.retain(|k| active_keys.contains(k));

        let max_ms = profile.lobby_idle.max_idle_seconds.max(15) * 1000;
        let warn_threshold_ms = max_ms.saturating_sub(profile.lobby_idle.warn_before_seconds * 1000);
        let mut actions = Vec::new();

        for p in players {
            if !p.in_lobby || Self::is_admin(profile, &p.guid) {
                continue;
            }
            let key = format!("{}:{}", server_id, p.guid.to_ascii_lowercase());
            let started = *self.lobby_since.entry(key.clone()).or_insert(now_ms);
            let elapsed = now_ms.saturating_sub(started);

            if elapsed >= max_ms {
                self.lobby_since.remove(&key);
                self.lobby_warned.remove(&key);
                self.push_audit(
                    server_id,
                    "lobbyIdle",
                    &p.name,
                    &p.guid,
                    "kick",
                    &profile.lobby_idle.kick_message,
                );
                actions.push(ModerationAction::Kick {
                    slot_id: p.slot_id,
                    reason: profile.lobby_idle.kick_message.clone(),
                });
            } else if elapsed >= warn_threshold_ms && !self.lobby_warned.contains(&key) {
                self.lobby_warned.insert(key);
                let left_sec = (max_ms.saturating_sub(elapsed)) / 1000;
                actions.push(ModerationAction::SayPlayer {
                    slot_id: p.slot_id,
                    text: format!(
                        "Вы находитесь в лобби слишком долго! Выберите слот в течение {left_sec} сек."
                    ),
                });
            }
        }
        actions
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn player(slot: u32, name: &str, guid: &str, in_lobby: bool, joined_at_ms: u64) -> LivePlayerState {
        LivePlayerState {
            slot_id: slot,
            name: name.into(),
            guid: guid.into(),
            in_lobby,
            joined_at_ms,
        }
    }

    #[test]
    fn bad_words_warns_then_kicks_and_protects_admin() {
        let mut engine = ModerationRuntimeEngine::default();
        let mut profile = ModerationProfile::default();
        profile.enabled = true;
        profile.admin_guids = vec!["admin-guid".into()];
        profile.bad_words.enabled = true;
        profile.bad_words.words = vec!["badword".into()];
        profile.bad_words.max_warnings = 2;

        let p = player(5, "Rookie", "player-guid", false, 1000);
        let a1 = engine.evaluate_chat("srv1", &profile, &p, "some badword here", 2000);
        assert!(matches!(a1.as_slice(), [ModerationAction::SayPlayer { slot_id: 5, .. }]));

        let a2 = engine.evaluate_chat("srv1", &profile, &p, "another badword", 3000);
        assert!(matches!(a2.as_slice(), [ModerationAction::Kick { slot_id: 5, .. }]));

        let adm = player(1, "Boss", "admin-guid", false, 500);
        assert!(engine.evaluate_chat("srv1", &profile, &adm, "badword", 4000).is_empty());
    }

    #[test]
    fn reserved_slots_kicks_newest_non_vip() {
        let mut engine = ModerationRuntimeEngine::default();
        let mut profile = ModerationProfile::default();
        profile.enabled = true;
        profile.reserved_slots.enabled = true;
        profile.reserved_slots.public_cap = 2;
        profile.reserved_slots.vip_guids = vec!["vip-1".into()];

        let list = vec![
            player(1, "VipPlayer", "vip-1", false, 3000),
            player(2, "OldRegular", "reg-1", false, 1000),
            player(3, "NewRegular", "reg-2", false, 2500),
        ];
        let actions = engine.evaluate_reserved_slots("srv1", &profile, &list);
        assert_eq!(actions.len(), 1);
        assert!(matches!(&actions[0], ModerationAction::Kick { slot_id: 3, .. }));
    }
}
