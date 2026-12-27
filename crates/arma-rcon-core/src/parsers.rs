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
    // Handles all BattlEye `players` formats across Arma 2 / OA / DayZ / Arma 3:
    // - Verified GUID:      `14  198.51.100.10:2304   42   cf0e8f70000000000000000000000001(OK) PilotOne`
    // - Unverified GUID:    `15  203.0.113.20:2304    88   a619874a000000000000000000000002(?) CadetTwo (Lobby)`
    // - Pending/bare `-`:   `5   203.0.113.30:2304    -1   -                                NewPlayer (Lobby)`
    // - Bare hex GUID:      `6   203.0.113.31:2304    55   b729874a000000000000000000000003 Veteran`
    let re = RE_PLAYER.get_or_init(|| {
        Regex::new(
            r"^\s*(\d+)\s+([0-9.]+):(\d+)\s+(-?\d+)\s+(?:([0-9a-fA-F]{16,64})(?:\((OK|\?)\))?|-(?:\((OK|\?)\))?)\s+(.+?)\s*$",
        )
        .expect("valid players regex")
    });

    let mut out = Vec::new();
    for line in raw.lines() {
        let trimmed_line = line.trim();
        if trimmed_line.is_empty()
            || trimmed_line.starts_with("Players on server")
            || trimmed_line.starts_with("[#]")
            || trimmed_line.starts_with("---")
            || trimmed_line.ends_with("players in total)")
        {
            continue;
        }
        if let Some(c) = re.captures(trimmed_line) {
            let raw_name = c[8].trim();
            let in_lobby = raw_name.len() >= 7
                && raw_name[raw_name.len() - 7..].eq_ignore_ascii_case("(lobby)");
            let name = if in_lobby {
                raw_name[..raw_name.len() - 7].trim().to_string()
            } else {
                raw_name.to_string()
            };
            let ping_i32: i32 = c[4].parse().unwrap_or(0);
            let guid = c
                .get(5)
                .map(|m| m.as_str().to_ascii_lowercase())
                .unwrap_or_else(|| "-".to_string());
            let status_tag = c.get(6).or_else(|| c.get(7)).map(|m| m.as_str());
            out.push(ParsedPlayer {
                slot_id: c[1].parse().unwrap_or(0),
                ip: c[2].to_string(),
                port: c[3].parse().unwrap_or(0),
                ping: ping_i32.max(0) as u32,
                guid,
                verified: status_tag == Some("OK"),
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
        let sample = "Players on server:\n[#] [IP Address]:[Port] [Ping] [GUID] [Name]\n--------------------------------------------------\n14  198.51.100.10:2304   42   cf0e8f70000000000000000000000001(OK) PilotOne\n15  203.0.113.20:2304    88   a619874a000000000000000000000002(OK) CadetTwo (Lobby)\n16  203.0.113.30:2304    -1   -                                JoiningThree (Lobby)\n17  203.0.113.40:2304    65   b729874a000000000000000000000003(?) UnverifiedFour\n(4 players in total)\n";
        let players = parse_players_output(sample);
        assert_eq!(players.len(), 4);
        assert_eq!(players[0].slot_id, 14);
        assert_eq!(players[0].name, "PilotOne");
        assert!(!players[0].in_lobby);
        assert!(players[0].verified);
        assert_eq!(players[1].slot_id, 15);
        assert_eq!(players[1].name, "CadetTwo");
        assert!(players[1].in_lobby);
        assert_eq!(players[2].slot_id, 16);
        assert_eq!(players[2].ip, "203.0.113.30");
        assert_eq!(players[2].ping, 0);
        assert_eq!(players[2].guid, "-");
        assert!(!players[2].verified);
        assert_eq!(players[2].name, "JoiningThree");
        assert!(players[2].in_lobby);
        assert_eq!(players[3].slot_id, 17);
        assert_eq!(players[3].ip, "203.0.113.40");
        assert_eq!(players[3].guid, "b729874a000000000000000000000003");
        assert!(!players[3].verified);
        assert_eq!(players[3].name, "UnverifiedFour");
    }
}
