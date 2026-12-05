//! Read replicas: copies of the read model in other regions, so prices, quotes, charts, portfolios
//! and the live stream are served close to users. Orders, withdrawals and relays still go to the one
//! engine (the primary): there is exactly one sequencer.
//!
//! **Primary side.** `GET /v1/log/stream?from=N` (WebSocket): the saved log from record N (read
//! from the segments), then every new record as it is saved, as binary messages of log frames
//! (byte-identical to the log). A `{"type":"head","seq":…}` text message every 2 s says how far the
//! primary is, so an idle replica still knows it is current. Records leave only after they're on
//! disk. Optional `REPLICA_TOKEN` (header `x-replica-token`).
//!
//! **Replica side** (`score-node replica`, `SCORE_PRIMARY=https://…`). On an empty disk it pulls the
//! latest snapshots and the log after them from the archive (read-only), then follows the primary:
//! every record is checked (order, hash chain, user signature) before it's saved locally and fed to
//! the read model. It holds no keys and has no write routes. Its read routes answer 503 while it is
//! out of touch with the primary (> 6 s) or behind it (> 50 records), so the app falls back to the
//! primary. It also relays the primary's "tx" events (a relayed transaction finalized) to its own
//! stream.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, ensure, Context, Result};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use score_engine::auth;
use score_engine::wal::{chain_hash, decode_all, encode_frames, segments, Hash, Record, SegReader, SegWal};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message as WsMessage;

use crate::api::{App, Reads};
#[cfg(test)]
use crate::core::Core;
use crate::core::{segment_bytes, Paths};

/// Records per catch-up message.
const CATCH_UP: usize = 5_000;
/// A replica stops serving reads when it hasn't heard from the primary for this long…
const STALE_MS: u64 = 6_000;
/// …or is this many records behind it.
const MAX_BEHIND: u64 = 50;

// ------------------------------------------------------------------ primary: the log feed

#[derive(Deserialize)]
pub struct LogQ {
    from: Option<u64>,
}

/// What the log feed needs from the primary: new records, how far the disk goes, and where it is.
#[derive(Clone)]
pub struct LogFeed {
    pub records: broadcast::Sender<Arc<Record>>,
    pub durable: Arc<AtomicU64>,
    pub log: std::path::PathBuf,
}

impl axum::extract::FromRef<Arc<App>> for LogFeed {
    fn from_ref(a: &Arc<App>) -> LogFeed {
        LogFeed { records: a.core.records.clone(), durable: a.core.durable.clone(), log: a.paths.log.clone() }
    }
}

pub async fn log_stream(State(a): State<LogFeed>, Query(q): Query<LogQ>, headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    if let Some(token) = std::env::var("REPLICA_TOKEN").ok().filter(|t| !t.is_empty()) {
        if headers.get("x-replica-token").and_then(|v| v.to_str().ok()) != Some(token.as_str()) {
            return (StatusCode::UNAUTHORIZED, Json(json!({"error": "bad replica token"}))).into_response();
        }
    }
    // Subscribe before reading the disk, so nothing saved in between is missed.
    let rx = a.records.subscribe();
    let (log, durable) = (a.log.clone(), a.durable.clone());
    let from = q.from.unwrap_or(1).max(1);
    ws.on_upgrade(move |socket| pump(socket, rx, log, durable, from))
}

/// Send the saved log from `*next` up to `upto` in chunks. Err if the socket closed or the records
/// aren't on disk any more (pruned: the replica must restore from the archive).
async fn send_disk(socket: &mut WebSocket, log: &Path, next: &mut u64, upto: u64) -> Result<(), ()> {
    while *next <= upto {
        let (from, dir) = (*next, log.to_path_buf());
        let recs = tokio::task::spawn_blocking(move || -> std::io::Result<Vec<Record>> {
            let mut v = Vec::new();
            for r in SegReader::from(&dir, from)? {
                let r = r?;
                if r.seq > upto || v.len() >= CATCH_UP {
                    break;
                }
                v.push(r);
            }
            Ok(v)
        })
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or_default();
        if recs.first().map(|r| r.seq) != Some(*next) {
            let _ = socket.send(Message::Text(json!({"type": "error", "error": format!("record #{} is not on the primary's disk; restore from the archive", *next)}).to_string().into())).await;
            return Err(());
        }
        *next = recs.last().unwrap().seq + 1;
        let frames = encode_frames(&recs).map_err(|_| ())?;
        socket.send(Message::Binary(frames.into())).await.map_err(|_| ())?;
    }
    Ok(())
}

async fn pump(mut socket: WebSocket, mut rx: broadcast::Receiver<Arc<Record>>, log: std::path::PathBuf, durable: Arc<AtomicU64>, mut next: u64) {
    if send_disk(&mut socket, &log, &mut next, durable.load(Ordering::Acquire)).await.is_err() {
        return;
    }
    let mut beat = tokio::time::interval(Duration::from_secs(2));
    loop {
        tokio::select! {
            r = rx.recv() => match r {
                Ok(first) => {
                    // This record and whatever else is already queued, as one message.
                    let mut batch = vec![first];
                    while let Ok(x) = rx.try_recv() {
                        batch.push(x);
                    }
                    batch.retain(|r| r.seq >= next);
                    let Some(head) = batch.first().map(|r| r.seq) else { continue };
                    let contiguous = batch.iter().enumerate().all(|(i, r)| r.seq == head + i as u64);
                    if head != next || !contiguous {
                        // Something in between was missed: the disk has it.
                        let upto = batch.last().unwrap().seq;
                        if send_disk(&mut socket, &log, &mut next, upto).await.is_err() {
                            return;
                        }
                        continue;
                    }
                    let recs: Vec<Record> = batch.iter().map(|r| (**r).clone()).collect();
                    let Ok(frames) = encode_frames(&recs) else { return };
                    if socket.send(Message::Binary(frames.into())).await.is_err() {
                        return;
                    }
                    next = recs.last().unwrap().seq + 1;
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    if send_disk(&mut socket, &log, &mut next, durable.load(Ordering::Acquire)).await.is_err() {
                        return;
                    }
                }
                Err(broadcast::error::RecvError::Closed) => return,
            },
            _ = beat.tick() => {
                let head = json!({"type": "head", "seq": durable.load(Ordering::Acquire)}).to_string();
                if socket.send(Message::Text(head.into())).await.is_err() {
                    return;
                }
            }
        }
    }
}

// ------------------------------------------------------------------ replica

#[derive(Default)]
pub(crate) struct Health {
    /// Last record this replica has (checked and saved).
    seq: AtomicU64,
    /// The primary's last reported head.
    primary: AtomicU64,
    /// When we last heard from the primary (unix ms).
    contact: AtomicU64,
    reconnects: AtomicU64,
}

impl Health {
    fn behind(&self) -> u64 {
        self.primary.load(Ordering::Relaxed).saturating_sub(self.seq.load(Ordering::Relaxed))
    }
    fn silent_ms(&self) -> u64 {
        now_ms().saturating_sub(self.contact.load(Ordering::Relaxed))
    }
    fn serving(&self) -> bool {
        self.silent_ms() <= STALE_MS && self.behind() <= MAX_BEHIND
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn ws_url(http: &str) -> String {
    http.trim_end_matches('/').replacen("https://", "wss://", 1).replacen("http://", "ws://", 1)
}

/// The last record saved locally: `(seq, hash)`, or `(0, zero)` for an empty log.
pub(crate) fn last_on_disk(log: &Path) -> Result<(u64, Hash)> {
    for seg in segments(log)?.iter().rev() {
        let mut last = None;
        for r in SegReader::from(log, seg.first)? {
            let r = r?;
            if r.seq >= seg.first {
                last = Some((r.seq, r.hash));
            }
        }
        if let Some(l) = last {
            return Ok(l);
        }
    }
    Ok((0, [0; 32]))
}

/// `score-node replica`: a read-only copy of the read model that follows `SCORE_PRIMARY`.
pub async fn run() -> Result<()> {
    let primary = std::env::var("SCORE_PRIMARY").context("set SCORE_PRIMARY to the primary's URL (https://…)")?;
    let wal = std::path::PathBuf::from(std::env::var("SCORE_WAL").unwrap_or_else(|_| ".devnet/replica/wal.log".into()));
    let paths = Paths::from_wal(&wal);
    std::fs::create_dir_all(&paths.data)?;
    // First start: snapshots and the recent log from the archive (only reads; nothing is uploaded).
    let archive = crate::archiver::Archive::from_env()?;
    crate::archiver::restore_if_empty(&archive, &paths, &wal).await.context("restoring from the archive")?;
    let log = SegWal::open(&paths.log, segment_bytes())?;
    let (seq, head) = last_on_disk(&paths.log)?;
    eprintln!("replica: local log up to #{seq}; following {primary}");

    let (tx, _) = broadcast::channel::<Arc<Record>>(16_384);
    let (views, events) = crate::views::spawn(paths.clone(), tx.subscribe());
    let health = Arc::new(Health { seq: AtomicU64::new(seq), ..Default::default() });
    tokio::spawn(follow_forever(primary.clone(), log, seq, head, tx, health.clone()));
    tokio::spawn(relay_tx_events(primary.clone(), events.clone()));

    let reads = Reads { views, events };
    let h = health.clone();
    let app = Router::new()
        .merge(crate::api::read_routes::<Reads>().route_layer(axum::middleware::from_fn_with_state(health.clone(), only_when_fresh)).with_state(reads))
        .route(
            "/v1/replica/status",
            get(move || {
                let h = h.clone();
                async move { Json(json!({"seq": h.seq.load(Ordering::Relaxed), "primary": h.primary.load(Ordering::Relaxed), "behind": h.behind(), "silentMs": h.silent_ms(), "serving": h.serving(), "reconnects": h.reconnects.load(Ordering::Relaxed)})) }
            }),
        )
        .fallback(|| async { (StatusCode::MISDIRECTED_REQUEST, Json(json!({"error": "read-only replica: send this to the primary"}))) })
        .layer(crate::api::cors());
    let port: u16 = std::env::var("SCORE_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(8789);
    let host = std::env::var("SCORE_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let listener = tokio::net::TcpListener::bind((host.as_str(), port)).await?;
    eprintln!("replica listening on http://{host}:{port}");
    axum::serve(listener, app).await?;
    Ok(())
}

/// Read routes answer only while this replica is current; otherwise 503 and the app reads from the
/// primary instead.
async fn only_when_fresh(State(h): State<Arc<Health>>, req: Request, next: Next) -> Response {
    if !h.serving() {
        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error": "replica behind the primary", "behind": h.behind(), "silentMs": h.silent_ms()}))).into_response();
    }
    next.run(req).await
}

pub(crate) async fn follow_forever(primary: String, mut log: SegWal, mut seq: u64, mut head: Hash, tx: broadcast::Sender<Arc<Record>>, health: Arc<Health>) {
    let mut wait = 1u64;
    loop {
        match follow(&primary, &mut log, &mut seq, &mut head, &tx, &health).await {
            Ok(()) => wait = 1,
            Err(e) => eprintln!("replica: {e:#} (reconnecting in {wait} s)"),
        }
        health.reconnects.fetch_add(1, Ordering::Relaxed);
        tokio::time::sleep(Duration::from_secs(wait)).await;
        wait = (wait * 2).min(10);
    }
}

/// One connection to the primary's log feed: check, save and publish every record.
async fn follow(primary: &str, log: &mut SegWal, seq: &mut u64, head: &mut Hash, tx: &broadcast::Sender<Arc<Record>>, health: &Health) -> Result<()> {
    let mut req = format!("{}/v1/log/stream?from={}", ws_url(primary), *seq + 1).into_client_request()?;
    if let Some(token) = std::env::var("REPLICA_TOKEN").ok().filter(|t| !t.is_empty()) {
        req.headers_mut().insert("x-replica-token", token.parse()?);
    }
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.context("connecting to the primary's log feed")?;
    health.contact.store(now_ms(), Ordering::Relaxed);
    while let Some(m) = ws.next().await {
        match m? {
            WsMessage::Binary(bytes) => {
                let recs = decode_all(&bytes)?;
                // Check everything before saving anything: order, hash chain, user signatures.
                let (mut s, mut h) = (*seq, *head);
                for r in &recs {
                    ensure!(r.seq == s + 1, "the primary sent #{} after #{s}", r.seq);
                    ensure!(chain_hash(&h, r.seq, r.ts, &r.cmd, &r.sig) == r.hash, "hash chain broken at #{}", r.seq);
                    auth::verify(&r.cmd, r.sig.as_ref()).map_err(|e| anyhow!("bad signature at #{}: {e:?}", r.seq))?;
                    (s, h) = (r.seq, r.hash);
                }
                log.append_batch(&recs)?;
                (*seq, *head) = (s, h);
                health.seq.store(s, Ordering::Relaxed);
                health.primary.fetch_max(s, Ordering::Relaxed);
                health.contact.store(now_ms(), Ordering::Relaxed);
                for r in recs {
                    let _ = tx.send(Arc::new(r));
                }
            }
            WsMessage::Text(t) => {
                let v: Value = serde_json::from_str(&t).unwrap_or_default();
                match v["type"].as_str() {
                    Some("head") => {
                        health.primary.store(v["seq"].as_u64().unwrap_or(0).max(*seq), Ordering::Relaxed);
                        health.contact.store(now_ms(), Ordering::Relaxed);
                    }
                    Some("error") => return Err(anyhow!("primary: {}", v["error"].as_str().unwrap_or("?"))),
                    _ => {}
                }
            }
            WsMessage::Ping(p) => ws.send(WsMessage::Pong(p)).await?,
            WsMessage::Close(_) => return Ok(()),
            _ => {}
        }
    }
    Ok(())
}

/// The primary pushes "a relayed transaction is final" on its own stream (it isn't a log record):
/// pass those on, so apps reading from this replica still get them.
async fn relay_tx_events(primary: String, events: broadcast::Sender<Value>) {
    loop {
        if let Ok((mut ws, _)) = tokio_tungstenite::connect_async(format!("{}/v1/view/stream", ws_url(&primary))).await {
            while let Some(Ok(m)) = ws.next().await {
                match m {
                    WsMessage::Text(t) => {
                        if let Ok(v) = serde_json::from_str::<Value>(&t) {
                            if v["type"] == "tx" {
                                let _ = events.send(v);
                            }
                        }
                    }
                    WsMessage::Ping(p) => {
                        let _ = ws.send(WsMessage::Pong(p)).await;
                    }
                    WsMessage::Close(_) => break,
                    _ => {}
                }
            }
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use score_engine::Cmd;

    /// A replica follows a primary's feed from an empty disk: it ends up with a byte-identical log,
    /// the same read model, keeps up with new records, and resumes after a restart.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn replica_follows_the_primary_byte_for_byte() {
        let seed = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../deploy/seed/wal.log");
        if !seed.exists() {
            return;
        }
        let tmp = |n: &str| {
            let d = std::env::temp_dir().join(format!("score-replica-{}-{n}", std::process::id()));
            let _ = std::fs::remove_dir_all(&d);
            std::fs::create_dir_all(&d).unwrap();
            d
        };
        let (a, b) = (tmp("primary"), tmp("replica"));
        std::fs::copy(&seed, a.join("wal.log")).unwrap();
        let pa = Paths::from_wal(&a.join("wal.log"));
        let (core, rec) = Core::start(&pa, &a.join("wal.log")).unwrap();
        let n = rec.records as u64;

        // The primary's feed on a local port.
        let feed = LogFeed { records: core.records.clone(), durable: core.durable.clone(), log: pa.log.clone() };
        let app = Router::new().route("/v1/log/stream", get(log_stream)).with_state(feed);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        // A replica from nothing, with its read model.
        let pb = Paths::from_wal(&b.join("wal.log"));
        let start = |health: Arc<Health>| {
            let log = SegWal::open(&pb.log, segment_bytes()).unwrap();
            let (seq, head) = last_on_disk(&pb.log).unwrap();
            let (tx, _) = broadcast::channel(16_384);
            let (views, _) = crate::views::spawn(pb.clone(), tx.subscribe());
            let task = tokio::spawn(follow_forever(url.clone(), log, seq, head, tx, health));
            (views, task)
        };
        let health = Arc::new(Health::default());
        let (views, task) = start(health.clone());
        let until = |what: &str, f: &dyn Fn() -> bool| {
            let t = std::time::Instant::now();
            while !f() {
                assert!(t.elapsed() < Duration::from_secs(60), "timed out: {what}");
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        until("catch-up", &|| health.seq.load(Ordering::Relaxed) == n);

        // New records stream through as they're saved.
        for _ in 0..5 {
            core.submit(Cmd::SetPaused { paused: false }, None).await.unwrap();
        }
        let (seq, head) = core.read(|s| (s.seq, s.head)).await;
        until("live", &|| health.seq.load(Ordering::Relaxed) == seq);
        until("views", &|| views.read().unwrap().seq == seq);
        assert_eq!(views.read().unwrap().head, head);
        let primary_root = core.read(|s| score_engine::state_root::state_root(&s.engine)).await;
        assert_eq!(score_engine::state_root::state_root(&views.read().unwrap().engine), primary_root);
        let cat = |d: &Path| segments(d).unwrap().iter().flat_map(|s| std::fs::read(&s.path).unwrap()).collect::<Vec<u8>>();
        assert_eq!(cat(&pb.log), cat(&pa.log), "replica log is byte-identical");

        // Restart: resumes from its own disk, and keeps following.
        task.abort();
        tokio::time::sleep(Duration::from_millis(100)).await;
        let health2 = Arc::new(Health::default());
        let (_views2, _task2) = start(health2.clone());
        core.submit(Cmd::SetPaused { paused: false }, None).await.unwrap();
        until("resume", &|| health2.seq.load(Ordering::Relaxed) == seq + 1);
        assert_eq!(cat(&pb.log), cat(&pa.log));
    }
}
