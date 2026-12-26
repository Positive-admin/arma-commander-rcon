use crc32fast::Hasher;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::time::{Duration, Instant};
use thiserror::Error;
use tokio::net::UdpSocket;
use tokio::time::timeout;

#[derive(Debug, Error)]
pub enum RconError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("RCON timeout")]
    Timeout,
    #[error("RCON authentication failed (invalid password)")]
    AuthFailed,
    #[error("Invalid BattlEye packet: {0}")]
    InvalidPacket(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BattlEyePacket {
    LoginResponse { success: bool },
    CommandResponse {
        seq: u8,
        multi: Option<(u8, u8)>, // (total_packets, index)
        payload: Vec<u8>,
    },
    ServerMessage {
        seq: u8,
        multi: Option<(u8, u8)>,
        payload: Vec<u8>,
    },
}

/// Build a BattlEye UDP packet: 'B' 'E' + CRC32(LE) + 0xFF + payload
pub fn build_be_packet(payload: &[u8]) -> Vec<u8> {
    let mut crc_input = Vec::with_capacity(1 + payload.len());
    crc_input.push(0xFF);
    crc_input.extend_from_slice(payload);

    let mut hasher = Hasher::new();
    hasher.update(&crc_input);
    let crc = hasher.finalize();

    let mut out = Vec::with_capacity(6 + crc_input.len());
    out.extend_from_slice(b"BE");
    out.extend_from_slice(&crc.to_le_bytes());
    out.extend_from_slice(&crc_input);
    out
}

/// Parse an incoming BattlEye UDP packet with CRC32 verification.
pub fn parse_be_packet(buf: &[u8]) -> Result<BattlEyePacket, RconError> {
    if buf.len() < 8 || &buf[0..2] != b"BE" || buf[6] != 0xFF {
        return Err(RconError::InvalidPacket("Bad BE header".into()));
    }
    let expected_crc = u32::from_le_bytes([buf[2], buf[3], buf[4], buf[5]]);
    let mut hasher = Hasher::new();
    hasher.update(&buf[6..]);
    let actual_crc = hasher.finalize();
    if expected_crc != actual_crc {
        return Err(RconError::InvalidPacket("CRC32 mismatch".into()));
    }

    let pkt_type = buf[7];
    match pkt_type {
        0x00 => {
            if buf.len() < 9 {
                return Err(RconError::InvalidPacket("Truncated login response".into()));
            }
            Ok(BattlEyePacket::LoginResponse {
                success: buf[8] == 0x01,
            })
        }
        0x01 => {
            if buf.len() < 9 {
                return Err(RconError::InvalidPacket("Truncated command response".into()));
            }
            let seq = buf[8];
            let rest = &buf[9..];
            if rest.len() >= 3 && rest[0] == 0x00 && rest[1] >= 1 && rest[2] < rest[1] {
                Ok(BattlEyePacket::CommandResponse {
                    seq,
                    multi: Some((rest[1], rest[2])),
                    payload: rest[3..].to_vec(),
                })
            } else {
                Ok(BattlEyePacket::CommandResponse {
                    seq,
                    multi: None,
                    payload: rest.to_vec(),
                })
            }
        }
        0x02 => {
            if buf.len() < 9 {
                return Err(RconError::InvalidPacket("Truncated server message".into()));
            }
            let seq = buf[8];
            let rest = &buf[9..];
            if rest.len() >= 3 && rest[0] == 0x00 && rest[1] >= 1 && rest[2] < rest[1] {
                Ok(BattlEyePacket::ServerMessage {
                    seq,
                    multi: Some((rest[1], rest[2])),
                    payload: rest[3..].to_vec(),
                })
            } else {
                Ok(BattlEyePacket::ServerMessage {
                    seq,
                    multi: None,
                    payload: rest.to_vec(),
                })
            }
        }
        other => Err(RconError::InvalidPacket(format!("Unknown type 0x{other:02X}"))),
    }
}

/// Decodes UTF-8 bytes cleanly, trimming an incomplete trailing multi-byte UTF-8 sequence
/// (which BattlEye sometimes truncates at packet boundaries) instead of emitting U+FFFD.
pub fn decode_utf8_lossy_clean(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    let mut end = bytes.len();
    // Trim incomplete trailing UTF-8 sequence (at most 3 trailing bytes)
    let start_check = end.saturating_sub(4);
    for idx in (start_check..end).rev() {
        let b = bytes[idx];
        if b & 0x80 == 0 {
            break;
        }
        if (b & 0xC0) != 0x80 {
            let expected_len = if (b & 0xE0) == 0xC0 {
                2
            } else if (b & 0xF0) == 0xE0 {
                3
            } else if (b & 0xF8) == 0xF0 {
                4
            } else {
                1
            };
            if idx + expected_len > end {
                end = idx;
            }
            break;
        }
    }
    String::from_utf8_lossy(&bytes[..end])
        .replace('\0', "")
        .trim_end_matches('\u{FFFD}')
        .to_string()
}

/// Reassembles multi-packet 0x02 broadcast messages even if fragments arrive out of order.
#[derive(Default)]
pub struct BroadcastReassembler {
    pending: HashMap<u8, (u8, HashMap<u8, Vec<u8>>, Instant)>,
}

impl BroadcastReassembler {
    pub fn push(
        &mut self,
        seq: u8,
        multi: Option<(u8, u8)>,
        payload: Vec<u8>,
    ) -> Option<String> {
        let now = Instant::now();
        self.pending
            .retain(|_, (_, _, ts)| now.duration_since(*ts) < Duration::from_secs(10));

        match multi {
            None => Some(decode_utf8_lossy_clean(&payload)),
            Some((total, index)) => {
                if total <= 1 {
                    return Some(decode_utf8_lossy_clean(&payload));
                }
                let entry = self
                    .pending
                    .entry(seq)
                    .or_insert_with(|| (total, HashMap::new(), now));
                entry.1.insert(index, payload);
                entry.2 = now;

                if entry.1.len() >= total as usize {
                    let (_, parts, _) = self.pending.remove(&seq)?;
                    let mut combined = Vec::new();
                    for i in 0..total {
                        if let Some(chunk) = parts.get(&i) {
                            combined.extend_from_slice(chunk);
                        }
                    }
                    Some(decode_utf8_lossy_clean(&combined))
                } else {
                    None
                }
            }
        }
    }
}

/// Maximum safe BattlEye RCON single-packet UTF-8 command payload size in bytes.
/// Matches standard RCON payload limits (1446 bytes ≈ 715 Cyrillic characters in UTF-8,
/// safely fitting inside a single Ethernet UDP datagram without fragmentation).
/// Messages within this limit are NEVER split; longer messages are split cleanly on
/// word & UTF-8 char boundaries so Arma 3 never rejects oversized packets.
pub const BATTLEYE_RCON_MAX_PAYLOAD_BYTES: usize = 1446;

/// Splits long BattlEye `say <target> <text>` commands into <= max_payload_bytes UTF-8 safe chunks
/// on word boundaries ONLY when the command exceeds the BattlEye RCON payload limit (1446 bytes).
pub fn split_battleye_say_command(cmd: &str, max_payload_bytes: usize) -> Vec<String> {
    let trimmed = cmd.trim();
    if trimmed.len() <= max_payload_bytes {
        return vec![trimmed.to_string()];
    }

    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("say ") {
        return vec![trimmed.to_string()];
    }

    let rest = trimmed[4..].trim_start();
    let Some(space_idx) = rest.find(char::is_whitespace) else {
        return vec![trimmed.to_string()];
    };
    let target = &rest[..space_idx];
    let message = rest[space_idx..].trim();
    let prefix = format!("say {target} ");
    let budget = max_payload_bytes.saturating_sub(prefix.len()).max(24);

    let mut chunks = Vec::new();
    let mut current = String::new();

    for word in message.split_whitespace() {
        let sep_len = if current.is_empty() { 0 } else { 1 };
        if current.len() + sep_len + word.len() <= budget {
            if !current.is_empty() {
                current.push(' ');
            }
            current.push_str(word);
        } else {
            if !current.is_empty() {
                chunks.push(format!("{prefix}{current}"));
                current.clear();
            }
            if word.len() <= budget {
                current.push_str(word);
            } else {
                // Split very long single word safely on UTF-8 char boundaries
                let mut part = String::new();
                for ch in word.chars() {
                    if part.len() + ch.len_utf8() > budget && !part.is_empty() {
                        chunks.push(format!("{prefix}{part}"));
                        part.clear();
                    }
                    part.push(ch);
                }
                if !part.is_empty() {
                    current = part;
                }
            }
        }
    }
    if !current.is_empty() {
        chunks.push(format!("{prefix}{current}"));
    }
    if chunks.is_empty() {
        chunks.push(trimmed.to_string());
    }
    chunks
}

/// Performs a resilient BattlEye UDP RCON `0x00` login handshake:
/// - Retransmits the login datagram once if the first UDP packet is dropped in transit
/// - ACKs and skips stray `0x02` server broadcasts or non-login packets while waiting for `0x00`
/// - Fails immediately on `AuthFailed` (`0x00 0x00`) without waiting out the full timeout
async fn perform_be_login_handshake(
    socket: &UdpSocket,
    password: &str,
    timeout_ms: u64,
) -> Result<(), RconError> {
    let mut login_payload = Vec::with_capacity(1 + password.len());
    login_payload.push(0x00);
    login_payload.extend_from_slice(password.as_bytes());
    let pkt = build_be_packet(&login_payload);
    socket.send(&pkt).await?;

    let mut buf = [0u8; 8192];
    let total_budget = Duration::from_millis(timeout_ms.max(1500));
    let retry_after = Duration::from_millis((timeout_ms.max(1500) / 2).clamp(600, 1800));
    let start = Instant::now();
    let mut resent_once = false;

    loop {
        let elapsed = start.elapsed();
        if elapsed >= total_budget {
            return Err(RconError::Timeout);
        }
        let remaining = total_budget - elapsed;
        let wait_slice = if !resent_once {
            remaining.min(retry_after)
        } else {
            remaining
        };

        match timeout(wait_slice, socket.recv(&mut buf)).await {
            Ok(Ok(n)) => {
                let Ok(parsed) = parse_be_packet(&buf[..n]) else {
                    continue;
                };
                match parsed {
                    BattlEyePacket::LoginResponse { success: true } => return Ok(()),
                    BattlEyePacket::LoginResponse { success: false } => {
                        return Err(RconError::AuthFailed)
                    }
                    BattlEyePacket::ServerMessage { seq: msg_seq, .. } => {
                        // ACK any 0x02 broadcast that arrived during login and keep waiting for 0x00
                        let ack = build_be_packet(&[0x02, msg_seq]);
                        let _ = socket.send(&ack).await;
                    }
                    BattlEyePacket::CommandResponse { .. } => {
                        // Ignore stale command responses and continue waiting for 0x00
                    }
                }
            }
            Ok(Err(e)) => return Err(RconError::Io(e)),
            Err(_) => {
                if !resent_once && start.elapsed() < total_budget {
                    resent_once = true;
                    let _ = socket.send(&pkt).await;
                } else {
                    return Err(RconError::Timeout);
                }
            }
        }
    }
}

/// One-shot / session BattlEye UDP RCON client built on Tokio.
pub struct BattlEyeClient {
    socket: UdpSocket,
    seq: u8,
}

impl BattlEyeClient {
    pub async fn connect(addr: SocketAddr, password: &str, timeout_ms: u64) -> Result<Self, RconError> {
        let bind_addr = if addr.is_ipv6() { "[::]:0" } else { "0.0.0.0:0" };
        let socket = UdpSocket::bind(bind_addr).await?;
        socket.connect(addr).await?;
        perform_be_login_handshake(&socket, password, timeout_ms).await?;
        Ok(Self { socket, seq: 0 })
    }

    pub async fn execute(&mut self, command: &str, timeout_ms: u64) -> Result<String, RconError> {
        let seq = self.seq;
        self.seq = self.seq.wrapping_add(1);

        let mut payload = Vec::with_capacity(2 + command.len());
        payload.push(0x01);
        payload.push(seq);
        payload.extend_from_slice(command.as_bytes());

        let pkt = build_be_packet(&payload);
        self.socket.send(&pkt).await?;

        let mut buf = [0u8; 8192];
        let mut multi_parts: HashMap<u8, Vec<u8>> = HashMap::new();
        let mut expected_total: Option<u8> = None;
        let mut ack_received = false;
        let mut resent_once = false;
        let start = Instant::now();
        let total_budget = Duration::from_millis(timeout_ms.max(1500));

        loop {
            let elapsed = start.elapsed();
            if elapsed >= total_budget {
                break;
            }
            let remaining = total_budget - elapsed;
            let recv_res = timeout(remaining.min(Duration::from_millis(900)), self.socket.recv(&mut buf)).await;
            let Ok(Ok(n)) = recv_res else {
                // Retry UDP send once if no 0x01 <seq> ACK has arrived yet (handles single UDP packet drop)
                if !ack_received && !resent_once && start.elapsed() < total_budget {
                    resent_once = true;
                    let _ = self.socket.send(&pkt).await;
                    continue;
                }
                break;
            };
            let Ok(parsed) = parse_be_packet(&buf[..n]) else {
                continue;
            };
            match parsed {
                BattlEyePacket::ServerMessage { seq: msg_seq, .. } => {
                    // Always ACK 0x02 broadcasts so server doesn't retransmit
                    let ack = build_be_packet(&[0x02, msg_seq]);
                    let _ = self.socket.send(&ack).await;
                }
                BattlEyePacket::CommandResponse {
                    seq: resp_seq,
                    multi,
                    payload,
                } if resp_seq == seq => {
                    ack_received = true;
                    match multi {
                        None => return Ok(decode_utf8_lossy_clean(&payload)),
                        Some((total, idx)) => {
                            expected_total = Some(total);
                            multi_parts.insert(idx, payload);
                            if multi_parts.len() >= total as usize {
                                let mut combined = Vec::new();
                                for i in 0..total {
                                    if let Some(part) = multi_parts.get(&i) {
                                        combined.extend_from_slice(part);
                                    }
                                }
                                return Ok(decode_utf8_lossy_clean(&combined));
                            }
                        }
                    }
                }
                _ => {}
            }
        }

        if let Some(total) = expected_total {
            let mut combined = Vec::new();
            for i in 0..total {
                if let Some(part) = multi_parts.get(&i) {
                    combined.extend_from_slice(part);
                }
            }
            return Ok(decode_utf8_lossy_clean(&combined));
        }

        if ack_received {
            Ok(String::new())
        } else {
            Err(RconError::Timeout)
        }
    }
}

use std::sync::Arc;
use tokio::sync::{mpsc, oneshot, Mutex};

/// Events pushed in real time from a persistent BattlEye UDP RCON session (`0x02` broadcasts).
#[derive(Debug, Clone)]
pub enum LiveRconBroadcast {
    Message(String),
    Disconnected(String),
}

/// Persistent full-duplex BattlEye UDP RCON session (DaRT / BattleNET-grade stability).
/// Holds a single UDP socket per game server with:
/// - strict command serialization (`cmd_lock`) so only ONE `0x01 <seq>` command is in flight at a time
/// - automatic `0x02` ACK + out-of-order multi-packet UTF-8 reassembly
/// - idle-only keepalive (`0x01 <seq>`) that never collides with active commands
/// - resilience to brief Arma 3 lag spikes & transient Windows `WSAECONNRESET` bounces
pub struct PersistentBattlEyeSession {
    socket: Arc<UdpSocket>,
    cmd_lock: Arc<Mutex<()>>,
    seq: Arc<Mutex<u8>>,
    pending_cmds: Arc<Mutex<HashMap<u8, oneshot::Sender<String>>>>,
    alive: Arc<std::sync::atomic::AtomicBool>,
    consecutive_timeouts: Arc<std::sync::atomic::AtomicU32>,
    last_tx_epoch_ms: Arc<std::sync::atomic::AtomicU64>,
    task_handles: Vec<tokio::task::JoinHandle<()>>,
}

fn epoch_ms_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl PersistentBattlEyeSession {
    pub async fn connect(
        addr: SocketAddr,
        password: &str,
        timeout_ms: u64,
    ) -> Result<(Self, mpsc::UnboundedReceiver<LiveRconBroadcast>), RconError> {
        let bind_addr = if addr.is_ipv6() { "[::]:0" } else { "0.0.0.0:0" };
        let socket = Arc::new(UdpSocket::bind(bind_addr).await?);
        socket.connect(addr).await?;
        perform_be_login_handshake(&socket, password, timeout_ms).await?;

        let (tx, rx) = mpsc::unbounded_channel();
        let cmd_lock = Arc::new(Mutex::new(()));
        let pending_cmds: Arc<Mutex<HashMap<u8, oneshot::Sender<String>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let seq = Arc::new(Mutex::new(0u8));
        let alive = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let consecutive_timeouts = Arc::new(std::sync::atomic::AtomicU32::new(0));
        let last_tx_epoch_ms = Arc::new(std::sync::atomic::AtomicU64::new(epoch_ms_now()));

        // Reader task: receives 0x02 broadcasts + 0x01 command responses continuously
        let recv_sock = socket.clone();
        let recv_pending = pending_cmds.clone();
        let recv_alive = alive.clone();
        let recv_timeouts = consecutive_timeouts.clone();
        let recv_tx = tx.clone();
        let reader_handle = tokio::spawn(async move {
            let mut buf = [0u8; 8192];
            let mut broadcast_reassembler = BroadcastReassembler::default();
            let mut cmd_multi: HashMap<u8, (u8, HashMap<u8, Vec<u8>>, Instant)> = HashMap::new();
            let mut last_activity = Instant::now();
            let mut conn_reset_streak: u32 = 0;

            loop {
                match timeout(Duration::from_secs(45), recv_sock.recv(&mut buf)).await {
                    Ok(Ok(n)) => {
                        last_activity = Instant::now();
                        conn_reset_streak = 0;
                        recv_timeouts.store(0, std::sync::atomic::Ordering::SeqCst);
                        let Ok(pkt) = parse_be_packet(&buf[..n]) else {
                            continue;
                        };
                        match pkt {
                            BattlEyePacket::ServerMessage {
                                seq: msg_seq,
                                multi,
                                payload,
                            } => {
                                // Always ACK immediately so BattlEye stops retransmitting
                                let ack = build_be_packet(&[0x02, msg_seq]);
                                let _ = recv_sock.send(&ack).await;
                                if let Some(text) = broadcast_reassembler.push(msg_seq, multi, payload)
                                {
                                    if !text.trim().is_empty() {
                                        let _ = recv_tx.send(LiveRconBroadcast::Message(text));
                                    }
                                }
                            }
                            BattlEyePacket::CommandResponse {
                                seq: resp_seq,
                                multi,
                                payload,
                            } => {
                                let now = Instant::now();
                                cmd_multi.retain(|_, (_, _, ts)| now.duration_since(*ts) < Duration::from_secs(10));
                                let assembled = match multi {
                                    None => Some(decode_utf8_lossy_clean(&payload)),
                                    Some((total, idx)) => {
                                        let entry = cmd_multi
                                            .entry(resp_seq)
                                            .or_insert_with(|| (total, HashMap::new(), now));
                                        entry.1.insert(idx, payload);
                                        entry.2 = now;
                                        if entry.1.len() >= total as usize {
                                            if let Some((_, parts, _)) = cmd_multi.remove(&resp_seq) {
                                                let mut combined = Vec::new();
                                                for i in 0..total {
                                                    if let Some(chunk) = parts.get(&i) {
                                                        combined.extend_from_slice(chunk);
                                                    }
                                                }
                                                Some(decode_utf8_lossy_clean(&combined))
                                            } else {
                                                None
                                            }
                                        } else {
                                            None
                                        }
                                    }
                                };
                                if let Some(text) = assembled {
                                    if let Some(waiter) = recv_pending.lock().await.remove(&resp_seq) {
                                        let _ = waiter.send(text);
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    Ok(Err(e)) => {
                        // On Windows, connected UDP sockets can emit transient WSAECONNRESET (10054)
                        // on brief ICMP bounces. Ignore up to 3 consecutive bounces like DaRT/BattleNET.
                        if e.kind() == std::io::ErrorKind::ConnectionReset && conn_reset_streak < 3 {
                            conn_reset_streak += 1;
                            tokio::time::sleep(Duration::from_millis(150)).await;
                            continue;
                        }
                        recv_alive.store(false, std::sync::atomic::Ordering::SeqCst);
                        let _ = recv_tx.send(LiveRconBroadcast::Disconnected(e.to_string()));
                        break;
                    }
                    Err(_) => {
                        // Silence for >50s despite 20s keepalives -> connection dead
                        if last_activity.elapsed() > Duration::from_secs(50) {
                            recv_alive.store(false, std::sync::atomic::Ordering::SeqCst);
                            let _ = recv_tx.send(LiveRconBroadcast::Disconnected("RCON keepalive timeout".into()));
                            break;
                        }
                    }
                }
            }
        });

        // Idle-only Keepalive task: sends empty 0x01 command packet every 20s ONLY if no command
        // was sent recently and no command is currently in flight (strict DaRT serialization).
        let ka_sock = socket.clone();
        let ka_cmd_lock = cmd_lock.clone();
        let ka_seq = seq.clone();
        let ka_alive = alive.clone();
        let ka_last_tx = last_tx_epoch_ms.clone();
        let ka_handle = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(10));
            ticker.tick().await;
            loop {
                ticker.tick().await;
                if !ka_alive.load(std::sync::atomic::Ordering::SeqCst) {
                    break;
                }
                let now_ms = epoch_ms_now();
                let last_ms = ka_last_tx.load(std::sync::atomic::Ordering::SeqCst);
                if now_ms.saturating_sub(last_ms) < 18_000 {
                    continue;
                }
                let Ok(_guard) = ka_cmd_lock.try_lock() else {
                    continue;
                };
                let s = {
                    let mut g = ka_seq.lock().await;
                    let cur = *g;
                    *g = g.wrapping_add(1);
                    cur
                };
                let pkt = build_be_packet(&[0x01, s]);
                ka_last_tx.store(epoch_ms_now(), std::sync::atomic::Ordering::SeqCst);
                if ka_sock.send(&pkt).await.is_err() {
                    ka_alive.store(false, std::sync::atomic::Ordering::SeqCst);
                    break;
                }
            }
        });

        Ok((
            Self {
                socket,
                cmd_lock,
                seq,
                pending_cmds,
                alive,
                consecutive_timeouts,
                last_tx_epoch_ms,
                task_handles: vec![reader_handle, ka_handle],
            },
            rx,
        ))
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub async fn execute(&self, command: &str, timeout_ms: u64) -> Result<String, RconError> {
        if !self.is_alive() {
            return Err(RconError::Timeout);
        }
        // Strictly serialize 0x01 commands on this UDP socket (DaRT / BattleNET discipline)
        let _cmd_guard = self.cmd_lock.lock().await;
        if !self.is_alive() {
            return Err(RconError::Timeout);
        }

        let s = {
            let mut g = self.seq.lock().await;
            let cur = *g;
            *g = g.wrapping_add(1);
            cur
        };
        let (tx, mut rx) = oneshot::channel();
        self.pending_cmds.lock().await.insert(s, tx);

        let mut payload = Vec::with_capacity(2 + command.len());
        payload.push(0x01);
        payload.push(s);
        payload.extend_from_slice(command.as_bytes());
        let pkt = build_be_packet(&payload);
        self.last_tx_epoch_ms
            .store(epoch_ms_now(), std::sync::atomic::Ordering::SeqCst);
        if let Err(e) = self.socket.send(&pkt).await {
            self.pending_cmds.lock().await.remove(&s);
            self.alive.store(false, std::sync::atomic::Ordering::SeqCst);
            return Err(RconError::Io(e));
        }

        // Wait up to half budget for BattlEye 0x01 <seq> ACK; if lost on UDP, resend once
        let total_ms = timeout_ms.max(2500);
        let first_wait = Duration::from_millis(total_ms / 2);
        match timeout(first_wait, &mut rx).await {
            Ok(Ok(text)) => {
                self.consecutive_timeouts
                    .store(0, std::sync::atomic::Ordering::SeqCst);
                return Ok(text);
            }
            Ok(Err(_)) => {
                self.pending_cmds.lock().await.remove(&s);
                self.alive.store(false, std::sync::atomic::Ordering::SeqCst);
                return Err(RconError::Timeout);
            }
            Err(_) => {
                // Single UDP retransmit with identical seq number
                self.last_tx_epoch_ms
                    .store(epoch_ms_now(), std::sync::atomic::Ordering::SeqCst);
                let _ = self.socket.send(&pkt).await;
            }
        }

        match timeout(Duration::from_millis(total_ms - total_ms / 2), rx).await {
            Ok(Ok(text)) => {
                self.consecutive_timeouts
                    .store(0, std::sync::atomic::Ordering::SeqCst);
                Ok(text)
            }
            _ => {
                self.pending_cmds.lock().await.remove(&s);
                // Tolerate up to 2 transient timeouts (e.g. Arma 3 AI spawn/mission load freeze)
                // before declaring the persistent session dead — prevents reconnect storms!
                let streak = self
                    .consecutive_timeouts
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                    + 1;
                if streak >= 3 {
                    self.alive.store(false, std::sync::atomic::Ordering::SeqCst);
                }
                Err(RconError::Timeout)
            }
        }
    }
}

impl Drop for PersistentBattlEyeSession {
    fn drop(&mut self) {
        self.alive.store(false, std::sync::atomic::Ordering::SeqCst);
        for h in &self.task_handles {
            h.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn be_packet_roundtrip_and_crc_verification() {
        let raw = build_be_packet(&[0x00, 0x01]);
        assert_eq!(
            parse_be_packet(&raw).unwrap(),
            BattlEyePacket::LoginResponse { success: true }
        );
        let mut corrupted = raw.clone();
        corrupted[8] ^= 0xFF;
        assert!(parse_be_packet(&corrupted).is_err());

        // Empty CommandResponse 0x01 <seq> is BattlEye's real ACK for `say -1` / `kick`
        let ack_raw = build_be_packet(&[0x01, 0x07]);
        assert_eq!(
            parse_be_packet(&ack_raw).unwrap(),
            BattlEyePacket::CommandResponse {
                seq: 7,
                multi: None,
                payload: vec![]
            }
        );
    }

    #[test]
    fn decode_utf8_clean_trims_broken_trailing_cyrillic() {
        let mut bytes = "Привет".as_bytes().to_vec();
        bytes.push(0xD0); // Incomplete first byte of a 2-byte Cyrillic char
        assert_eq!(decode_utf8_lossy_clean(&bytes), "Привет");
    }

    #[test]
    fn broadcast_reassembler_handles_out_of_order_utf8_split() {
        let mut reassembler = BroadcastReassembler::default();
        let full = "(Global) Администратор: Привет всем на сервере!".as_bytes();
        let mid = 19; // intentionally split inside multi-byte UTF-8 sequence
        let part2 = full[mid..].to_vec();
        let part1 = full[..mid].to_vec();

        assert!(reassembler.push(7, Some((2, 1)), part2).is_none());
        let assembled = reassembler.push(7, Some((2, 0)), part1).unwrap();
        assert_eq!(assembled, "(Global) Администратор: Привет всем на сервере!");
    }

    #[test]
    fn split_say_command_keeps_normal_messages_whole_and_splits_above_1446_bytes_utf8() {
        let normal_cmd = "say -1 Уважаемые игроки! Напоминаем правила сервера: соблюдайте дисциплину, не стреляйте на базе и уважайте других участников игры.";
        let whole = split_battleye_say_command(normal_cmd, BATTLEYE_RCON_MAX_PAYLOAD_BYTES);
        assert_eq!(whole.len(), 1, "Normal Russian message under 1446 UTF-8 bytes must NOT be split");
        assert_eq!(whole[0], normal_cmd);

        // ~900 Cyrillic chars (~1800 UTF-8 bytes) must split cleanly into <= 1446 byte chunks
        let long_body = "Уважаемые игроки, соблюдайте правила сервера и уважайте товарищей по команде! ".repeat(14);
        let long_cmd = format!("say -1 {long_body}");
        assert!(long_cmd.len() > BATTLEYE_RCON_MAX_PAYLOAD_BYTES);
        let chunks = split_battleye_say_command(&long_cmd, BATTLEYE_RCON_MAX_PAYLOAD_BYTES);
        assert!(chunks.len() >= 2);
        for chunk in &chunks {
            assert!(chunk.starts_with("say -1 "));
            assert!(
                chunk.len() <= BATTLEYE_RCON_MAX_PAYLOAD_BYTES,
                "Chunk exceeded 1446 bytes: {}",
                chunk.len()
            );
        }
    }

    #[tokio::test]
    async fn login_handshake_acks_stray_broadcast_before_login_response() {
        let server_sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let server_addr = server_sock.local_addr().unwrap();

        let server_task = tokio::spawn(async move {
            let mut buf = [0u8; 2048];
            let (_n, client_addr) = server_sock.recv_from(&mut buf).await.unwrap();
            // Send a stray 0x02 broadcast BEFORE the 0x00 login response
            let stray = build_be_packet(&[0x02, 0x00, b'H', b'i']);
            server_sock.send_to(&stray, client_addr).await.unwrap();
            // Expect client to ACK the 0x02 broadcast, then send 0x00 login success
            let (ack_n, _) = server_sock.recv_from(&mut buf).await.unwrap();
            assert_eq!(&buf[7..ack_n], &[0x02, 0x00]);
            let login_ok = build_be_packet(&[0x00, 0x01]);
            server_sock.send_to(&login_ok, client_addr).await.unwrap();
        });

        let client = BattlEyeClient::connect(server_addr, "secret123", 2000).await;
        assert!(client.is_ok(), "Login handshake must tolerate stray 0x02 packets");
        server_task.await.unwrap();
    }
}
