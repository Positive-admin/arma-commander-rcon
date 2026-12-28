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
    static RE_REFORGER_3COL: OnceLock<Regex> = OnceLock::new();
    static RE_REFORGER_2COL: OnceLock<Regex> = OnceLock::new();

    // 1. Standard BattlEye `players` formats across Arma 2 / OA / DayZ / Arma 3 / Reforger BE:
    // - Verified GUID:      `14  198.51.100.10:2304   42   cf0e8f70000000000000000000000001(OK) PilotOne`
    // - Unverified GUID:    `15  203.0.113.20:2304    88   a619874a000000000000000000000002(?) CadetTwo (Lobby)`
    // - Pending/bare `-`:   `5   203.0.113.30:2304    -1   -                                NewPlayer (Lobby)`
    // - Bare hex or UUID:   `6   203.0.113.31:2304    55   7a3f9c12-4b5e-4d8a-9c1e-0123456789ab Veteran`
    let re = RE_PLAYER.get_or_init(|| {
        Regex::new(
            r"^\s*(\d+)\s+([0-9.]+):(\d+)\s+(-?\d+)\s+(?:([0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}|[0-9a-fA-F]{16,64})(?:\((OK|\?)\))?|-(?:\((OK|\?)\))?)\s+(.+?)\s*$",
        )
        .expect("valid players regex")
    });

    // 2. Arma Reforger Enfusion RCON `players` / `#players` semicolon or pipe table:
    //    `[PlayerId] ; [PlayerUid] ; [PlayerName]`
    //    e.g. `1 ; 7a3f9c12-4b5e-4d8a-9c1e-0123456789ab ; Operator_Ivan`
    let re_ref3 = RE_REFORGER_3COL.get_or_init(|| {
        Regex::new(
            r"^\s*(\d+)\s*[;|]\s*([0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}|[0-9a-fA-F]{16,64}|-)\s*[;|]\s*(.+?)\s*$",
        )
        .expect("valid reforger 3-col players regex")
    });

    // 3. Arma Reforger 2-column `#players` output (`[PlayerId] ; [PlayerName]`):
    let re_ref2 = RE_REFORGER_2COL.get_or_init(|| {
        Regex::new(r"^\s*(\d+)\s*[;|]\s*([^;|]+?)\s*$").expect("valid reforger 2-col players regex")
    });

    let mut out = Vec::new();
    for line in raw.lines() {
        let trimmed_line = line.trim();
        if trimmed_line.is_empty()
            || trimmed_line.starts_with("Players on server")
            || trimmed_line.starts_with("[#]")
            || trimmed_line.starts_with("[PlayerId]")
            || trimmed_line.starts_with("---")
            || trimmed_line.eq_ignore_ascii_case("no players connected")
            || trimmed_line.ends_with("players in total)")
            || trimmed_line.ends_with("players in total")
            || trimmed_line.ends_with("player in total)")
            || trimmed_line.ends_with("player in total")
        {
            continue;
        }
        if let Some(c) = re.captures(trimmed_line) {
            let raw_name = c[8].trim();
            let in_lobby = raw_name.len() >= 7
                && raw_name.as_bytes()[raw_name.len() - 7..].eq_ignore_ascii_case(b"(lobby)")
                && raw_name.is_char_boundary(raw_name.len() - 7);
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
            continue;
        }
        if let Some(c) = re_ref3.captures(trimmed_line) {
            let name = c[3].trim().to_string();
            if !name.is_empty() && !name.eq_ignore_ascii_case("[PlayerName]") {
                let guid = c[2].trim().to_ascii_lowercase();
                let has_guid = guid != "-" && !guid.is_empty();
                out.push(ParsedPlayer {
                    slot_id: c[1].parse().unwrap_or(0),
                    ip: String::new(),
                    port: 0,
                    ping: 0,
                    guid: if has_guid { guid } else { "-".to_string() },
                    verified: has_guid,
                    name,
                    in_lobby: false,
                });
                continue;
            }
        }
        if let Some(c) = re_ref2.captures(trimmed_line) {
            let name = c[2].trim().to_string();
            if !name.is_empty() && !name.eq_ignore_ascii_case("[PlayerName]") {
                out.push(ParsedPlayer {
                    slot_id: c[1].parse().unwrap_or(0),
                    ip: String::new(),
                    port: 0,
                    ping: 0,
                    guid: "-".to_string(),
                    verified: false,
                    name,
                    in_lobby: false,
                });
            }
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

    #[test]
    fn parses_arma_reforger_enfusion_players_table() {
        let reforger_sample = "Players on server:\n[PlayerId] ; [PlayerUid] ; [PlayerName]\n1 ; 7a3f9c12-4b5e-4d8a-9c1e-0123456789ab ; Rifleman_One\n2 ; 9b1d4e23-1122-3344-5566-778899aabbcc ; Medic Two\n";
        let players = parse_players_output(reforger_sample);
        assert_eq!(players.len(), 2);
        assert_eq!(players[0].slot_id, 1);
        assert_eq!(players[0].guid, "7a3f9c12-4b5e-4d8a-9c1e-0123456789ab");
        assert_eq!(players[0].name, "Rifleman_One");
        assert!(players[0].verified);
        assert_eq!(players[1].slot_id, 2);
        assert_eq!(players[1].name, "Medic Two");
    }

    #[test]
    fn parses_cyrillic_and_utf8_nicknames_without_panic() {
        let raw = "\
Players on server:
[#] [IP Address]:[Port] [Ping] [GUID] [Name]
--------------------------------------------------
0   198.51.100.10:2304   35   cf0e8f70000000000000000000000001(OK) Иван
1   198.51.100.11:2304   42   cf0e8f70000000000000000000000002(OK) Вован
2   198.51.100.12:2304   55   cf0e8f70000000000000000000000003(OK) Сергей (Lobby)
3   198.51.100.13:2304   -1   - Снайпер_77 (Lobby)
(4 players in total)";
        let players = parse_players_output(raw);
        assert_eq!(players.len(), 4);
        assert_eq!(players[0].name, "Иван");
        assert!(!players[0].in_lobby);
        assert_eq!(players[1].name, "Вован");
        assert!(!players[1].in_lobby);
        assert_eq!(players[2].name, "Сергей");
        assert!(players[2].in_lobby);
        assert_eq!(players[3].name, "Снайпер_77");
        assert!(players[3].in_lobby);
    }
}
