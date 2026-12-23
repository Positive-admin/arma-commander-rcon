use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedPlayer {
    pub slot_id: u32,
    pub ip: String,
    pub port: u16,
    pub ping: u32,
    pub guid: String,
    pub verified: bool,
    pub name: String,
    pub in_lobby: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedBan {
    pub index: u32,
    pub target: String,
    pub minutes_left: String,
    pub reason: String,
}

pub fn parse_players_output(raw: &str) -> Vec<ParsedPlayer> {
    static RE_PLAYER: OnceLock<Regex> = OnceLock::new();
    let re = RE_PLAYER.get_or_init(|| {
        Regex::new(
            r"^\s*(\d+)\s+([0-9.]+):(\d+)\s+(\d+)\s+([0-9a-fA-F]{32}|-)\((OK|\?)\)\s+(.+?)\s*$",
        )
        .expect("valid players regex")
    });

    let mut out = Vec::new();
    for line in raw.lines() {
        if let Some(c) = re.captures(line) {
            let raw_name = c[7].trim();
            let in_lobby = raw_name.ends_with("(Lobby)");
            let name = raw_name
                .strip_suffix("(Lobby)")
                .unwrap_or(raw_name)
                .trim()
                .to_string();
            out.push(ParsedPlayer {
                slot_id: c[1].parse().unwrap_or(0),
                ip: c[2].to_string(),
                port: c[3].parse().unwrap_or(0),
                ping: c[4].parse().unwrap_or(0),
                guid: c[5].to_ascii_lowercase(),
                verified: &c[6] == "OK",
                name,
                in_lobby,
            });
        }
    }
    out
}

pub fn parse_bans_output(raw: &str) -> Vec<ParsedBan> {
    static RE_BAN: OnceLock<Regex> = OnceLock::new();
    let re = RE_BAN.get_or_init(|| {
        Regex::new(r"^\s*(\d+)\s+([0-9a-fA-F]{32}|[0-9.]+)\s+(perm|\d+)\s*(.*)$")
            .expect("valid bans regex")
    });

    let mut out = Vec::new();
    for line in raw.lines() {
        if let Some(c) = re.captures(line) {
            out.push(ParsedBan {
                index: c[1].parse().unwrap_or(0),
                target: c[2].to_string(),
                minutes_left: c[3].to_string(),
                reason: c[4].trim().to_string(),
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_battleye_players_table() {
        let sample = "Players on server:\n[#] [IP Address]:[Port] [Ping] [GUID] [Name]\n--------------------------------------------------\n14  198.51.100.10:2304   42   cf0e8f70000000000000000000000001(OK) PilotOne\n15  203.0.113.20:2304    88   a619874a000000000000000000000002(OK) CadetTwo (Lobby)\n";
        let players = parse_players_output(sample);
        assert_eq!(players.len(), 2);
        assert_eq!(players[0].slot_id, 14);
        assert_eq!(players[0].name, "PilotOne");
        assert!(!players[0].in_lobby);
        assert_eq!(players[1].slot_id, 15);
        assert_eq!(players[1].name, "CadetTwo");
        assert!(players[1].in_lobby);
    }
}
