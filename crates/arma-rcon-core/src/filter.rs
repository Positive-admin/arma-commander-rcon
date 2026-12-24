use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedChatLine {
    pub channel: String,
    pub sender: String,
    pub message: String,
}

pub fn is_reforger_server_descriptor(game_type: Option<&str>, name: Option<&str>) -> bool {
    let g = game_type.unwrap_or("").to_ascii_lowercase();
    let n = name.unwrap_or("").to_ascii_lowercase();
    g.contains("reforger") || n.contains("reforger")
}

/// Filters Arma Reforger technical RCON spam (`unknown command 'say -1 ...'`,
/// `Found N mission(s) matching filter`, `{HEX}Missions/*.conf` dumps) while
/// preserving legitimate player chat messages.
pub fn is_reforger_or_system_noise_message(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return true;
    }

    static RE_NOISE: OnceLock<Regex> = OnceLock::new();
    let re = RE_NOISE.get_or_init(|| {
        Regex::new(
            r"(?im)(^\s*unknown command\b|^\s*invalid command\b|^\s*command not found\b|^\s*found\s+\d+\s+mission\(s\)\s+matching\s+filter\b|\{[0-9A-F]{12,24}\}\s*missions/|\bmissions/[A-Za-z0-9_.\-/]+\.conf\b|^\s*processing command:|^\s*no players connected\b)",
        )
        .expect("valid noise regex")
    });

    re.is_match(trimmed)
}

pub fn parse_incoming_chat_line(raw: &str) -> Option<ParsedChatLine> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    static RE_CHAT: OnceLock<Regex> = OnceLock::new();
    let re = RE_CHAT.get_or_init(|| {
        Regex::new(r"(?is)^\((Global|Side|Command|Group|Vehicle|Direct|System|RCon|Unknown)\)\s+([^:]+):\s*(.+)$")
            .expect("valid chat regex")
    });
    let caps = re.captures(trimmed)?;
    let raw_ch = caps[1].to_ascii_lowercase();
    let normalized_ch = if raw_ch == "unknown" {
        "Global".to_string()
    } else {
        caps[1].to_string()
    };
    Some(ParsedChatLine {
        channel: normalized_ch,
        sender: caps[2].trim().to_string(),
        message: caps[3].trim().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_reforger_rcon_spam_and_preserves_chat() {
        assert!(is_reforger_server_descriptor(Some("Arma Reforger"), None));
        assert!(is_reforger_server_descriptor(None, Some("#5 Arma Reforger")));
        assert!(!is_reforger_server_descriptor(Some("Arma 3"), Some("#3 Arma 3 CUP&RHS")));

        assert!(is_reforger_or_system_noise_message(
            "unknown command 'say -1 Test announcement'"
        ));
        assert!(is_reforger_or_system_noise_message(
            "Found 37 mission(s) matching filter \"\":"
        ));
        assert!(is_reforger_or_system_noise_message(
            "{C47A1A6245A13B26}Missions/SP01_ReginaV2.conf\n{0648CDB32D6B02B3}Missions/SP02_AirSupport.conf"
        ));
        assert!(!is_reforger_or_system_noise_message(
            "(Side) PlayerOne: нужна помощь на точке"
        ));
    }

    #[test]
    fn parses_multiline_chat() {
        let parsed = parse_incoming_chat_line("(Side) PlayerOne: первая строка\nвторая строка").unwrap();
        assert_eq!(parsed.channel, "Side");
        assert_eq!(parsed.sender, "PlayerOne");
        assert_eq!(parsed.message, "первая строка\nвторая строка");
    }
}
