use serde::{Deserialize, Serialize};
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

/// Queries Steam A2S_INFO (including automatic S2C_CHALLENGE 0x41 retry used by Arma 3 & Arma Reforger).
pub async fn query_a2s_info(addr: SocketAddr, timeout_ms: u64) -> Result<A2sServerInfo, String> {
    let bind_addr = if addr.is_ipv6() { "[::]:0" } else { "0.0.0.0:0" };
    let socket = UdpSocket::bind(bind_addr).await.map_err(|e| e.to_string())?;
    socket.connect(addr).await.map_err(|e| e.to_string())?;

    let base_req: &[u8] = b"\xFF\xFF\xFF\xFFTSource Engine Query\0";
    let t0 = Instant::now();
    socket.send(base_req).await.map_err(|e| e.to_string())?;

    let mut buf = [0u8; 2048];
    let dur = Duration::from_millis(timeout_ms.max(800));
    let mut n = timeout(dur, socket.recv(&mut buf))
        .await
        .map_err(|_| "A2S_INFO timeout".to_string())?
        .map_err(|e| e.to_string())?;
    let ping_ms = t0.elapsed().as_millis() as u64;

    if n >= 9 && &buf[0..4] == b"\xFF\xFF\xFF\xFF" && buf[4] == 0x41 {
        let mut req_with_challenge = base_req.to_vec();
        req_with_challenge.extend_from_slice(&buf[5..9]);
        socket
            .send(&req_with_challenge)
            .await
            .map_err(|e| e.to_string())?;
        n = timeout(dur, socket.recv(&mut buf))
            .await
            .map_err(|_| "A2S_INFO challenge timeout".to_string())?
            .map_err(|e| e.to_string())?;
    }

    if n < 8 || &buf[0..4] != b"\xFF\xFF\xFF\xFF" || buf[4] != 0x49 {
        return Err("Invalid A2S_INFO response header".into());
    }

    let data = &buf[..n];
    let mut offset = 6; // skip header (4) + 'I' (1) + protocol (1)
    let name = read_cstring(data, &mut offset);
    let map = read_cstring(data, &mut offset);
    let folder = read_cstring(data, &mut offset);
    let game = read_cstring(data, &mut offset);

    if offset + 5 > data.len() {
        return Err("Truncated A2S_INFO payload".into());
    }
    offset += 2; // skip Steam AppID (i16)
    let players = data[offset];
    let max_players = data[offset + 1];
    let bots = data[offset + 2];

    Ok(A2sServerInfo {
        name,
        map,
        folder,
        game,
        players,
        max_players,
        bots,
        ping_ms,
    })
}

/// Queries Steam A2S_PLAYER (useful for Arma Reforger where standard BattlEye RCON is restricted).
pub async fn query_a2s_players(addr: SocketAddr, timeout_ms: u64) -> Result<Vec<A2sPlayer>, String> {
    let bind_addr = if addr.is_ipv6() { "[::]:0" } else { "0.0.0.0:0" };
    let socket = UdpSocket::bind(bind_addr).await.map_err(|e| e.to_string())?;
    socket.connect(addr).await.map_err(|e| e.to_string())?;

    let challenge_req: &[u8] = b"\xFF\xFF\xFF\xFF\x55\xFF\xFF\xFF\xFF";
    socket.send(challenge_req).await.map_err(|e| e.to_string())?;

    let mut buf = [0u8; 4096];
    let dur = Duration::from_millis(timeout_ms.max(800));
    let mut n = timeout(dur, socket.recv(&mut buf))
        .await
        .map_err(|_| "A2S_PLAYER challenge timeout".to_string())?
        .map_err(|e| e.to_string())?;

    if n >= 9 && &buf[0..4] == b"\xFF\xFF\xFF\xFF" && buf[4] == 0x41 {
        let mut req = b"\xFF\xFF\xFF\xFF\x55".to_vec();
        req.extend_from_slice(&buf[5..9]);
        socket.send(&req).await.map_err(|e| e.to_string())?;
        n = timeout(dur, socket.recv(&mut buf))
            .await
            .map_err(|_| "A2S_PLAYER response timeout".to_string())?
            .map_err(|e| e.to_string())?;
    }

    if n < 6 || &buf[0..4] != b"\xFF\xFF\xFF\xFF" || buf[4] != 0x44 {
        return Err("Invalid A2S_PLAYER response header".into());
    }

    let data = &buf[..n];
    let count = data[5] as usize;
    let mut offset = 6;
    let mut players = Vec::with_capacity(count);

    for _ in 0..count {
        if offset >= data.len() {
            break;
        }
        let index = data[offset];
        offset += 1;
        let name = read_cstring(data, &mut offset);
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

        if !name.trim().is_empty() {
            players.push(A2sPlayer {
                index,
                name,
                score,
                duration_secs,
            });
        }
    }

    Ok(players)
}
