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

/// Normalizes Arma Reforger `A2S_INFO` fields (`map`, `game`, `keywords`, `server_name`) into
/// `(clean_terrain_map, clean_scenario_title)`.
///
/// In Arma Reforger (Enfusion):
/// - `A2S_INFO.game` is usually the literal game title `"Arma Reforger"` (NOT the mission!).
/// - `A2S_INFO.map` holds the active scenario header (`"Conflict - Everon"`), a raw `.conf`
///   resource path (`"{ECC61978EDCC2B5A}Missions/23_Campaign.conf"`), a `#AR-*` localization key
///   (`"#AR-Campaign_ScenarioName_Everon"`), or an internal terrain name (`"Eden"` -> `"Everon"`).
pub fn parse_reforger_map_and_scenario(
    a2s_map: &str,
    a2s_game: &str,
    a2s_keywords: &str,
    server_name: &str,
) -> (String, String) {
    let raw_map = a2s_map.trim();
    let raw_game = a2s_game.trim();
    let game_is_generic = raw_game.is_empty()
        || raw_game.eq_ignore_ascii_case("arma reforger")
        || raw_game.eq_ignore_ascii_case("armareforger");

    // 1. Strip `{GUID}Missions/` prefix and `.conf` extension if present
    let cleaned_conf = {
        let mut s = raw_map.to_string();
        if let Some(brace_end) = s.find('}') {
            if s.starts_with('{') {
                s = s[brace_end + 1..].to_string();
            }
        }
        if let Some(slash_idx) = s.rfind('/') {
            s = s[slash_idx + 1..].to_string();
        } else if let Some(bslash_idx) = s.rfind('\\') {
            s = s[bslash_idx + 1..].to_string();
        }
        if s.len() > 5
            && s.as_bytes()[s.len() - 5..].eq_ignore_ascii_case(b".conf")
            && s.is_char_boundary(s.len() - 5)
        {
            s.truncate(s.len() - 5);
        }
        s.trim().to_string()
    };

    let lower_conf = cleaned_conf.to_ascii_lowercase();

    // 2. Official Bohemia Interactive vanilla Reforger scenarios & `#AR-*` localization keys
    let official_match: Option<(&str, &str)> = match lower_conf.as_str() {
        "23_campaign" | "#ar-campaign_scenarioname_everon" | "mp_campaign_eden" => {
            Some(("Everon", "Conflict — Everon"))
        }
        "23_campaign_northcentral" => Some(("Everon", "Conflict (North & Central) — Everon")),
        "23_campaign_swcoast" | "23_campaign_southwest" => {
            Some(("Everon", "Conflict (SW Coast) — Everon"))
        }
        "23_campaign_hqc_everon" => Some(("Everon", "Conflict HQ Commander — Everon")),
        "23_campaign_arland" | "mp_campaign_arland" | "#ar-campaign_scenarioname_arland" => {
            Some(("Arland", "Conflict — Arland"))
        }
        "23_campaign_kolguyev" | "23_campaign_cain" | "#ar-campaign_scenarioname_kolguyev" => {
            Some(("Kolguyev", "Conflict — Kolguyev"))
        }
        "24_combatops" | "#ar-combatscenario_arland" => Some(("Arland", "Combat Ops — Arland")),
        "26_combatopseveron" | "#ar-combatscenario_everon" => {
            Some(("Everon", "Combat Ops — Everon"))
        }
        "21_gm_eden" | "#ar-scenario_gm_everon" | "gm_eden" => {
            Some(("Everon", "Game Master — Everon"))
        }
        "22_gm_arland" | "#ar-scenario_gm_arland" | "gm_arland" => {
            Some(("Arland", "Game Master — Arland"))
        }
        "gm_cain" | "gm_kolguyev" | "#ar-scenario_gm_kolguyev" => {
            Some(("Kolguyev", "Game Master — Kolguyev"))
        }
        "tutorial" | "00_tutorial" => Some(("Everon", "Training — Everon")),
        "sp01_reginav2" | "sp01_regina" => Some(("Everon", "Elimination: Regina — Everon")),
        "sp02_airsupport" => Some(("Everon", "Air Support — Everon")),
        _ => None,
    };

    if let Some((m, scen)) = official_match {
        return (m.to_string(), scen.to_string());
    }

    // 3. Detect terrain from scenario string, keywords, or server title
    let detect_terrain = |haystack: &str| -> Option<&'static str> {
        let h = haystack.to_ascii_lowercase();
        let known_terrains: &[(&[&str], &str)] = &[
            (&["serhiivka", "сергиевка"], "Serhiivka"),
            (&["zarichne", "заречное"], "Zarichne"),
            (&["gogland", "гогланд"], "Gogland"),
            (&["kunar"], "Kunar Province"),
            (&["kolguyev", "cain", "колгуев"], "Kolguyev"),
            (&["arland", "арланд"], "Arland"),
            (&["everon", "eden", "эверон"], "Everon"),
            (&["zimnitrita"], "Zimnitrita"),
            (&["rostov", "ростов"], "Rostov"),
            (&["novka", "новка"], "Novka"),
            (&["anizay"], "Anizay"),
            (&["takistan", "такистан"], "Takistan"),
            (&["chernarus", "чернорусь"], "Chernarus"),
            (&["fallujah"], "Fallujah"),
            (&["khanh trung", "khanhtrung"], "Khanh Trung"),
            (&["ruha"], "Ruha"),
            (&["malden", "abel"], "Malden"),
            (&["livonia"], "Livonia"),
        ];
        for (needles, canonical) in known_terrains {
            if needles.iter().any(|n| h.contains(n)) {
                return Some(*canonical);
            }
        }
        None
    };

    let humanize_identifier = |s: &str| -> String {
        let mut out = s.trim().trim_start_matches("#AR-").replace('_', " ");
        while out.contains("  ") {
            out = out.replace("  ", " ");
        }
        out.trim().to_string()
    };

    let human_conf = humanize_identifier(&cleaned_conf);
    let combined_probe = format!("{raw_map} {raw_game} {a2s_keywords} {server_name}");
    let detected_terrain = detect_terrain(&raw_map)
        .or_else(|| detect_terrain(&combined_probe))
        .unwrap_or("Everon");

    // Determine clean scenario title:
    // - If `raw_map` was more descriptive than just a bare terrain name (e.g. "Conflict - Everon",
    //   "WCS_Serhiivka_AAS.conf"), use `human_conf` as the scenario!
    // - If `raw_map` was JUST a bare terrain name (e.g. "Everon" or "Eden") and `raw_game` is a custom
    //   non-generic string, use `raw_game`; otherwise build `"Conflict — <Terrain>"` or `<ServerName>`.
    let is_bare_terrain_only = human_conf.is_empty()
        || human_conf.eq_ignore_ascii_case(detected_terrain)
        || human_conf.eq_ignore_ascii_case("eden")
        || human_conf.eq_ignore_ascii_case("cain")
        || human_conf.eq_ignore_ascii_case("stratis")
        || human_conf.eq_ignore_ascii_case("altis");

    let scenario = if !is_bare_terrain_only {
        human_conf
    } else if !game_is_generic {
        humanize_identifier(raw_game)
    } else if !server_name.trim().is_empty() && !server_name.to_ascii_lowercase().eq("arma reforger") {
        // Keep server's descriptive scenario title if `a2s_map` only gave terrain name
        format!("Сценарий ({detected_terrain})")
    } else {
        format!("Conflict — {detected_terrain}")
    };

    let terrain = detected_terrain.to_string();

    (terrain, scenario)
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

    #[test]
    fn normalizes_reforger_scenarios_and_terrains() {
        assert_eq!(
            parse_reforger_map_and_scenario(
                "{ECC61978EDCC2B5A}Missions/23_Campaign.conf",
                "Arma Reforger",
                "",
                "My Reforger Server"
            ),
            ("Everon".to_string(), "Conflict — Everon".to_string())
        );
        assert_eq!(
            parse_reforger_map_and_scenario(
                "{ABCD1234EF567890}Missions/WCS_Serhiivka_Conflict.conf",
                "Arma Reforger",
                "",
                "WCS #1"
            ),
            ("Serhiivka".to_string(), "WCS Serhiivka Conflict".to_string())
        );
        assert_eq!(
            parse_reforger_map_and_scenario("Conflict - Arland", "Arma Reforger", "", "RU #2"),
            ("Arland".to_string(), "Conflict - Arland".to_string())
        );
        // Cyrillic / multi-byte UTF-8 map strings must never panic on `.conf` suffix check
        let (t_ru, s_ru) = parse_reforger_map_and_scenario("Эверон", "Arma Reforger", "", "Сервер");
        assert!(!t_ru.is_empty());
        assert!(!s_ru.is_empty());
    }
}
