use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::time::{Duration, Instant};
use tokio::net::UdpSocket;
use tokio::time::timeout;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct A2sServerInfo {
    pub name: String,
    pub map: String,
    pub folder: String,
    pub game: String,
    pub players: u8,
    pub max_players: u8,
    pub bots: u8,
    pub ping_ms: u64,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub keywords: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct A2sPlayer {
    pub index: u8,
    pub name: String,
    pub score: i32,
    pub duration_secs: f32,
}

fn read_cstring(data: &[u8], offset: &mut usize) -> String {
    let start = *offset;
    while *offset < data.len() && data[*offset] != 0 {
        *offset += 1;
    }
    let text = String::from_utf8_lossy(&data[start..*offset]).to_string();
    if *offset < data.len() {
        *offset += 1;
    }
    text
}

/// Receives a complete single-packet (`0xFFFFFFFF`) or multi-packet (`0xFFFFFFFE`) Steam A2S UDP payload.
/// Crucial for Arma Reforger / Arma 3 servers with 40–128 online players whose `A2S_PLAYER` response
/// exceeds 1248 bytes and is split across multiple UDP datagrams by Steamworks / Enfusion.
async fn recv_a2s_payload(socket: &UdpSocket, dur: Duration) -> Result<Vec<u8>, String> {
    let mut buf = [0u8; 8192];
    let n = timeout(dur, socket.recv(&mut buf))
        .await
        .map_err(|_| "A2S UDP timeout".to_string())?
        .map_err(|e| e.to_string())?;

    if n >= 4 && &buf[0..4] == b"\xFF\xFF\xFF\xFF" {
        return Ok(buf[..n].to_vec());
    }

    // Multi-packet Source Engine A2S split header: 0xFE 0xFF 0xFF 0xFF
    if n >= 12 && &buf[0..4] == b"\xFE\xFF\xFF\xFF" {
        let req_id = u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]);
        // Compressed bzip2 split packets have bit 31 set (rare on modern Steamworks/Enfusion)
        if (req_id & 0x8000_0000) != 0 {
            return Err("Compressed A2S split packet unsupported".into());
        }
        let total = (buf[8] as usize).clamp(1, 32);
        let first_idx = buf[9] as usize;

        // Source A2S header is 12 bytes (4 magic + 4 id + 1 total + 1 idx + 2 split_size),
        // or 10 bytes on legacy GoldSrc without split_size.
        let mut header_len: Option<usize> = if first_idx == 0 {
            if n >= 16 && &buf[12..16] == b"\xFF\xFF\xFF\xFF" {
                Some(12)
            } else if n >= 14 && &buf[10..14] == b"\xFF\xFF\xFF\xFF" {
                Some(10)
            } else {
                Some(12)
            }
        } else {
            None
        };

        let mut raw_packets: BTreeMap<usize, Vec<u8>> = BTreeMap::new();
        raw_packets.insert(first_idx, buf[..n].to_vec());

        while raw_packets.len() < total {
            let Ok(Ok(m)) = timeout(dur.min(Duration::from_millis(900)), socket.recv(&mut buf)).await
            else {
                break;
            };
            if m < 12 || &buf[0..4] != b"\xFE\xFF\xFF\xFF" {
                continue;
            }
            let pid = u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]);
            if pid != req_id {
                continue;
            }
            let idx = buf[9] as usize;
            if idx == 0 && header_len.is_none() {
                header_len = if m >= 16 && &buf[12..16] == b"\xFF\xFF\xFF\xFF" {
                    Some(12)
                } else if m >= 14 && &buf[10..14] == b"\xFF\xFF\xFF\xFF" {
                    Some(10)
                } else {
                    Some(12)
                };
            }
            raw_packets.insert(idx, buf[..m].to_vec());
        }

        let hdr = header_len.unwrap_or(12);
        let mut combined = Vec::with_capacity(total * 1248);
        for (_, pkt) in raw_packets {
            if pkt.len() > hdr {
                let slice = &pkt[hdr..];
                // Some engines repeat 0xFFFFFFFF at the start of every split fragment; strip duplicates after fragment 0
                if !combined.is_empty() && slice.len() >= 4 && &slice[0..4] == b"\xFF\xFF\xFF\xFF" {
                    let skip = if slice.len() >= 5 && slice[4] == 0x44 { 5 } else { 4 };
                    combined.extend_from_slice(&slice[skip..]);
                } else {
                    combined.extend_from_slice(slice);
                }
            }
        }
        if combined.len() >= 5 && &combined[0..4] == b"\xFF\xFF\xFF\xFF" {
            return Ok(combined);
        }
    }

    Err("Invalid A2S packet header".into())
}

/// Queries Steam A2S_INFO (including automatic S2C_CHALLENGE 0x41 retry & EDF keywords used by Arma 3 & Arma Reforger).
pub async fn query_a2s_info(addr: SocketAddr, timeout_ms: u64) -> Result<A2sServerInfo, String> {
    let bind_addr = if addr.is_ipv6() { "[::]:0" } else { "0.0.0.0:0" };
    let socket = UdpSocket::bind(bind_addr).await.map_err(|e| e.to_string())?;
    socket.connect(addr).await.map_err(|e| e.to_string())?;

    let base_req: &[u8] = b"\xFF\xFF\xFF\xFFTSource Engine Query\0";
    let t0 = Instant::now();
    socket.send(base_req).await.map_err(|e| e.to_string())?;

    let dur = Duration::from_millis(timeout_ms.max(700));
    let mut data = recv_a2s_payload(&socket, dur).await?;
    let ping_ms = t0.elapsed().as_millis() as u64;

    if data.len() >= 9 && &data[0..4] == b"\xFF\xFF\xFF\xFF" && data[4] == 0x41 {
        let mut req_with_challenge = base_req.to_vec();
        req_with_challenge.extend_from_slice(&data[5..9]);
        socket
            .send(&req_with_challenge)
            .await
            .map_err(|e| e.to_string())?;
        data = recv_a2s_payload(&socket, dur).await?;
    }

    if data.len() < 8 || &data[0..4] != b"\xFF\xFF\xFF\xFF" || data[4] != 0x49 {
        return Err("Invalid A2S_INFO response header".into());
    }

    let mut offset = 6; // skip header (4) + 'I' (1) + protocol (1)
    let name = read_cstring(&data, &mut offset);
    let map = read_cstring(&data, &mut offset);
    let folder = read_cstring(&data, &mut offset);
    let game = read_cstring(&data, &mut offset);

    if offset + 5 > data.len() {
        return Err("Truncated A2S_INFO payload".into());
    }
    offset += 2; // skip Steam AppID (u16)
    let players = data[offset];
    let max_players = data[offset + 1];
    let bots = data[offset + 2];
    offset += 3;

    // Optional trailing fields: server_type (1), environment (1), visibility (1), vac (1), version (cstring), EDF
    let mut version = String::new();
    let mut keywords = String::new();
    if offset + 4 <= data.len() {
        offset += 4;
        if offset < data.len() {
            version = read_cstring(&data, &mut offset);
        }
        if offset < data.len() {
            let edf = data[offset];
            offset += 1;
            if (edf & 0x80) != 0 && offset + 2 <= data.len() {
                offset += 2; // Game port (u16)
            }
            if (edf & 0x10) != 0 && offset + 8 <= data.len() {
                offset += 8; // Server SteamID (u64)
            }
            if (edf & 0x40) != 0 && offset + 2 <= data.len() {
                offset += 2; // SourceTV port (u16)
                let _ = read_cstring(&data, &mut offset); // SourceTV name
            }
            if (edf & 0x20) != 0 && offset < data.len() {
                keywords = read_cstring(&data, &mut offset);
            }
        }
    }

    Ok(A2sServerInfo {
        name,
        map,
        folder,
        game,
        players,
        max_players,
        bots,
        ping_ms,
        version,
        keywords,
    })
}

/// Queries Steam A2S_PLAYER (supports both single-packet and multi-packet 64/128-player responses).
pub async fn query_a2s_players(addr: SocketAddr, timeout_ms: u64) -> Result<Vec<A2sPlayer>, String> {
    let bind_addr = if addr.is_ipv6() { "[::]:0" } else { "0.0.0.0:0" };
    let socket = UdpSocket::bind(bind_addr).await.map_err(|e| e.to_string())?;
    socket.connect(addr).await.map_err(|e| e.to_string())?;

    let challenge_req: &[u8] = b"\xFF\xFF\xFF\xFF\x55\xFF\xFF\xFF\xFF";
    socket.send(challenge_req).await.map_err(|e| e.to_string())?;

    let dur = Duration::from_millis(timeout_ms.max(700));
    let mut data = recv_a2s_payload(&socket, dur).await?;

    if data.len() >= 9 && &data[0..4] == b"\xFF\xFF\xFF\xFF" && data[4] == 0x41 {
        let mut req = b"\xFF\xFF\xFF\xFF\x55".to_vec();
        req.extend_from_slice(&data[5..9]);
        socket.send(&req).await.map_err(|e| e.to_string())?;
        data = recv_a2s_payload(&socket, dur).await?;
    }

    if data.len() < 6 || &data[0..4] != b"\xFF\xFF\xFF\xFF" || data[4] != 0x44 {
        return Err("Invalid A2S_PLAYER response header".into());
    }

    let declared_count = data[5] as usize;
    let mut offset = 6;
    let mut players = Vec::with_capacity(declared_count.max(16));

    // Read until end of reassembled payload (on >255 or multi-packet responses, read all valid entries)
    while offset < data.len() {
        let index = data[offset];
        offset += 1;
        if offset >= data.len() {
            break;
        }
        let name = read_cstring(&data, &mut offset);
        if offset + 8 > data.len() {
            break;
        }
        let score = i32::from_le_bytes([
            data[offset],
            data[offset + 1],
            data[offset + 2],
            data[offset + 3],
        ]);
        offset += 4;
        let duration_secs = f32::from_le_bytes([
            data[offset],
            data[offset + 1],
            data[offset + 2],
            data[offset + 3],
        ]);
        offset += 4;

        let clean_name = name.trim();
        if !clean_name.is_empty() {
            players.push(A2sPlayer {
                index,
                name: clean_name.to_string(),
                score,
                duration_secs: if duration_secs.is_finite() && duration_secs >= 0.0 {
                    duration_secs
                } else {
                    0.0
                },
            });
        }
        if declared_count > 0 && players.len() >= declared_count && offset >= data.len() {
            break;
        }
    }

    Ok(players)
}
