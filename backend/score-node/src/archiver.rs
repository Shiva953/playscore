//! Off-site copy of the log: the only place outside this machine the ledger lives.
//!
//! The archiver uploads the log, already on disk (fsynced), to object storage as zstd chunks:
//!
//! - `<prefix>wal/<first>-<last>.zst`: records `first..=last`, byte-identical log frames.
//! - `<prefix>snap/engine.bin.zst`, `<prefix>snap/views.bin.zst`: the latest restart snapshots.
//!
//! It runs every 10 s, and at once when a batch or a withdrawal is waiting for it. Two things wait
//! for it, so that anything Solana will ever reference can be rebuilt from the archive:
//!
//! - the batch committer, before posting a batch (its cut must be archived);
//! - the relayer, before sending a withdrawal (its permit's hold must be archived).
//!
//! `ARCHIVE_GATE=soft` (default, devnet) waits at most `ARCHIVE_GATE_MS` (2,000) and then goes on;
//! `strict` (mainnet) never goes on without the archive. Old local segments are removed only when
//! they are archived, covered by both a local and an archived snapshot, and the log folder is over
//! `WAL_DISK_BUDGET_MB`.
//!
//! Targets: `ARCHIVE_DIR=/path` (a folder: local runs and tests), or Cloudflare R2 with
//! `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (any S3 endpoint with
//! `S3_ENDPOINT` + `S3_REGION` instead of the account id). Keys go under `ARCHIVE_PREFIX`
//! (default `score/`). With none set, archiving is off and nothing waits.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, ensure, Context, Result};
use hmac::{Hmac, Mac};
use score_engine::wal::{decode_all, encode_frames, segment_name, segments, Record, SegReader, Sequencer};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{watch, Notify};

use crate::core::{Core, Paths};
use crate::snapshot::{self, NodeMeta};

/// At most this many records per chunk (and per upload), so a backlog goes up in pieces.
const CHUNK_RECORDS: usize = 20_000;
const EVERY: Duration = Duration::from_secs(10);
const ENGINE_SNAP_EVERY: Duration = Duration::from_secs(600);
const VIEWS_SNAP_EVERY: Duration = Duration::from_secs(3600);

// ------------------------------------------------------------------ handle

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gate {
    Soft(Duration),
    Strict,
}

#[derive(Debug, Default, Clone, Serialize)]
pub struct ArchiveStatus {
    pub enabled: bool,
    pub target: String,
    pub gate: String,
    /// Highest log record stored in the archive.
    pub archived_seq: u64,
    /// Highest log record on this machine's disk.
    pub durable_seq: u64,
    pub chunks: u64,
    pub last_put_ms: u64,
    /// Snapshots stored in the archive (log seq they were taken at).
    pub engine_snap: u64,
    pub views_snap: u64,
    pub pruned_segments: u64,
    pub local_log_bytes: u64,
    /// Gate waits that ran out in soft mode (went on without the archive).
    pub soft_skips: u64,
    pub last_error: Option<String>,
}

struct Inner {
    store: Option<Store>,
    gate: Gate,
    archived: watch::Sender<u64>,
    kick: Notify,
    last_lock: AtomicU64,
    healthy: AtomicBool,
    status: std::sync::Mutex<ArchiveStatus>,
}

#[derive(Clone)]
pub struct Archive(Arc<Inner>);

impl Archive {
    pub fn from_env() -> Result<Archive> {
        let store = Store::from_env()?;
        let gate = match std::env::var("ARCHIVE_GATE").as_deref() {
            Ok("strict") => Gate::Strict,
            Ok("soft") | Err(_) => Gate::Soft(Duration::from_millis(std::env::var("ARCHIVE_GATE_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(2_000))),
            Ok(other) => bail!("ARCHIVE_GATE must be soft or strict, not {other}"),
        };
        Ok(Archive::new(store, gate))
    }

    fn new(store: Option<Store>, gate: Gate) -> Archive {
        let status = ArchiveStatus {
            enabled: store.is_some(),
            target: store.as_ref().map_or("off".into(), |s| s.describe()),
            gate: match gate {
                Gate::Soft(d) => format!("soft ({} ms)", d.as_millis()),
                Gate::Strict => "strict".into(),
            },
            ..Default::default()
        };
        Archive(Arc::new(Inner {
            store,
            gate,
            archived: watch::channel(0).0,
            kick: Notify::new(),
            last_lock: AtomicU64::new(0),
            healthy: AtomicBool::new(false),
            status: std::sync::Mutex::new(status),
        }))
    }

    /// An archive in a local folder (tests).
    #[cfg(test)]
    pub fn in_dir(root: &Path) -> Archive {
        Archive::new(Some(Store::Dir { root: root.to_path_buf(), prefix: "t/".into() }), Gate::Soft(Duration::from_secs(5)))
    }

    pub fn enabled(&self) -> bool {
        self.0.store.is_some()
    }

    pub fn status(&self) -> ArchiveStatus {
        self.0.status.lock().unwrap().clone()
    }

    /// Upload now instead of at the next tick.
    pub fn kick(&self) {
        self.0.kick.notify_one();
    }

    /// A withdrawal hold was logged at `seq`: start uploading it while the user signs.
    pub fn note_lock(&self, seq: u64) {
        self.0.last_lock.fetch_max(seq, Ordering::Relaxed);
        self.kick();
    }

    /// Wait until the archive holds record `seq`. Returns whether the caller may go on: always in
    /// soft mode (after at most the soft timeout), only once archived in strict mode.
    pub async fn wait(&self, seq: u64) -> bool {
        let i = &self.0;
        if i.store.is_none() {
            return true;
        }
        let mut rx = i.archived.subscribe();
        if *rx.borrow() >= seq {
            return true;
        }
        let healthy = i.healthy.load(Ordering::Relaxed);
        if !healthy && i.gate != Gate::Strict {
            // Uploads are failing: soft mode doesn't make every withdrawal wait for a timeout.
            i.status.lock().unwrap().soft_skips += 1;
            return true;
        }
        self.kick();
        let limit = match i.gate {
            Gate::Soft(d) => d,
            Gate::Strict => Duration::from_secs(30),
        };
        let covered = tokio::time::timeout(limit, rx.wait_for(|a| *a >= seq)).await.is_ok_and(|r| r.is_ok());
        if covered {
            return true;
        }
        match i.gate {
            Gate::Soft(_) => {
                i.status.lock().unwrap().soft_skips += 1;
                eprintln!("archive: #{seq} not archived within {} ms; going on (ARCHIVE_GATE=soft)", limit.as_millis());
                true
            }
            Gate::Strict => false,
        }
    }

    /// Wait until every withdrawal hold logged so far is archived.
    pub async fn wait_locks(&self) -> bool {
        self.wait(self.0.last_lock.load(Ordering::Relaxed)).await
    }

    fn set_error(&self, e: Option<String>) {
        self.0.healthy.store(e.is_none(), Ordering::Relaxed);
        if let Some(msg) = &e {
            eprintln!("archive: {msg}");
        }
        self.0.status.lock().unwrap().last_error = e;
    }
}

// ------------------------------------------------------------------ local state

/// What the archive holds, remembered locally (a restart also checks it against the bucket).
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq)]
struct State {
    target: String,
    archived: u64,
    chunks: u64,
    engine_snap: u64,
    views_snap: u64,
    /// A chunk whose upload failed (it may still have landed): retried with the same records, so
    /// it overwrites itself instead of leaving an overlapping copy.
    #[serde(skip)]
    retry: Option<(u64, u64)>,
}

fn state_path(p: &Paths) -> PathBuf {
    p.data.join("archive.json")
}

fn load_state(p: &Paths) -> Option<State> {
    serde_json::from_slice(&std::fs::read(state_path(p)).ok()?).ok()
}

fn save_state(p: &Paths, s: &State) -> Result<()> {
    let path = state_path(p);
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(s)?)?;
    std::fs::File::open(&tmp)?.sync_all()?;
    std::fs::rename(&tmp, &path)?;
    Ok(())
}

// ------------------------------------------------------------------ the loop

pub fn spawn(archive: Archive, core: Core, paths: Paths) {
    if !archive.enabled() {
        return;
    }
    tokio::spawn(async move {
        let store = archive.0.store.as_ref().expect("enabled");
        let mut st = loop {
            match startup(store, &paths, &core).await {
                Ok(st) => break st,
                Err(e) => {
                    archive.set_error(Some(format!("{e:#} (retrying in 30 s)")));
                    tokio::time::sleep(Duration::from_secs(30)).await;
                }
            }
        };
        archive.0.archived.send_replace(st.archived);
        {
            let mut s = archive.0.status.lock().unwrap();
            (s.archived_seq, s.chunks, s.engine_snap, s.views_snap) = (st.archived, st.chunks, st.engine_snap, st.views_snap);
        }
        archive.set_error(None);
        println!("archive: {} holds the log up to #{}", store.describe(), st.archived);
        let (mut engine_at, mut views_at): (Option<Instant>, Option<Instant>) = (None, None);
        loop {
            match tick(store, &paths, &core, &archive, &mut st, &mut engine_at, &mut views_at).await {
                Ok(()) => archive.set_error(None),
                Err(e) => {
                    archive.set_error(Some(format!("{e:#}")));
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
            }
            tokio::select! {
                _ = tokio::time::sleep(EVERY) => {}
                _ = archive.0.kick.notified() => {}
            }
        }
    });
}

/// Find what the archive holds and check it is this machine's log (same hash at its last record).
/// The bucket listing decides how far the archive goes: an upload can land without `archive.json`
/// recording it (a crash in between), and starting from the stale number would upload those
/// records again as an overlapping chunk.
async fn startup(store: &Store, paths: &Paths, core: &Core) -> Result<State> {
    let target = store.describe();
    let chunks = list_chunks(store).await?;
    let listed = chunks.iter().map(|c| c.1).max().unwrap_or(0);
    let mut st = load_state(paths).filter(|s| s.target == target).unwrap_or_else(|| State { target, ..Default::default() });
    if st.archived != listed || st.chunks != chunks.len() as u64 {
        if st.archived > listed {
            eprintln!("archive: archive.json said #{} but the bucket holds the log up to #{listed}; uploading from there", st.archived);
        }
        (st.archived, st.chunks) = (listed, chunks.len() as u64);
        save_state(paths, &st)?;
    }
    if st.archived > 0 {
        let durable = core.durable.load(Ordering::Acquire);
        ensure!(st.archived <= durable, "the archive holds the log up to #{} but this machine only has #{durable}: refusing to archive (restore this machine from the archive)", st.archived);
        let last = chunks.iter().find(|c| c.1 == st.archived).ok_or_else(|| anyhow!("no archived chunk ends at #{}", st.archived))?;
        let theirs = fetch_chunk(store, last, last.0).await?;
        let theirs = theirs.last().ok_or_else(|| anyhow!("empty chunk"))?;
        let log = paths.log.clone();
        let at = st.archived;
        let mine = tokio::task::spawn_blocking(move || SegReader::from(&log, at).ok().and_then(|mut r| r.next()).and_then(|r| r.ok())).await?;
        ensure!(mine.as_ref().is_some_and(|m| m.seq == theirs.seq && m.hash == theirs.hash), "the archive's record #{} differs from this machine's log: it belongs to another log; refusing to archive", st.archived);
    }
    Ok(st)
}

async fn tick(store: &Store, paths: &Paths, core: &Core, archive: &Archive, st: &mut State, engine_at: &mut Option<Instant>, views_at: &mut Option<Instant>) -> Result<()> {
    // 1. New log records, in chunks of at most CHUNK_RECORDS. Only fsynced records leave the machine.
    let durable = core.durable.load(Ordering::Acquire);
    archive.0.status.lock().unwrap().durable_seq = durable;
    while st.archived < durable {
        let from = st.archived + 1;
        // After a failed upload, send exactly the same records again (same key).
        let upto = st.retry.filter(|r| r.0 == from).map_or(durable, |r| r.1.min(durable));
        let log = paths.log.clone();
        let (first, last, body, raw) = tokio::task::spawn_blocking(move || -> Result<(u64, u64, Vec<u8>, usize)> {
            let mut recs = Vec::new();
            for r in SegReader::from(&log, from)? {
                let r = r?;
                if r.seq > upto || recs.len() >= CHUNK_RECORDS {
                    break;
                }
                ensure!(r.seq == from + recs.len() as u64, "log jumps to #{} while archiving from #{from}", r.seq);
                recs.push(r);
            }
            ensure!(!recs.is_empty(), "record #{from} is not on disk");
            let raw = encode_frames(&recs)?;
            Ok((recs[0].seq, recs.last().unwrap().seq, zstd::bulk::compress(&raw, 3)?, raw.len()))
        })
        .await??;
        let t = Instant::now();
        st.retry = Some((first, last));
        store.put(&chunk_key(store, first, last), body.clone()).await.with_context(|| format!("upload #{first}-#{last}"))?;
        st.retry = None;
        st.archived = last;
        st.chunks += 1;
        save_state(paths, st)?;
        archive.0.archived.send_replace(last);
        let mut s = archive.0.status.lock().unwrap();
        (s.archived_seq, s.chunks, s.last_put_ms) = (last, st.chunks, t.elapsed().as_millis() as u64);
        if last - first > 1_000 {
            println!("archive: #{first}-#{last} uploaded ({:.1} MB → {:.1} MB zstd)", raw as f64 / 1e6, body.len() as f64 / 1e6);
        }
    }
    // 2. Snapshots, once the log they were taken at is archived (so the archive is always whole).
    for (magic, path, key, seen, at, every) in [
        (snapshot::ENGINE, paths.engine_snap(), "snap/engine.bin.zst", &mut st.engine_snap, engine_at, ENGINE_SNAP_EVERY),
        (snapshot::VIEWS, paths.views_snap(), "snap/views.bin.zst", &mut st.views_snap, views_at, VIEWS_SNAP_EVERY),
    ] {
        let Some((seq, _)) = snapshot::peek(&path, magic) else { continue };
        if seq <= *seen || seq > st.archived || at.is_some_and(|t| t.elapsed() < every) {
            continue;
        }
        let bytes = tokio::fs::read(&path).await?;
        // Re-check: the file may have been replaced between peek and read.
        let Some((seq, _, _)) = snapshot::parse(&bytes, magic) else { continue };
        if seq > st.archived {
            continue;
        }
        let body = tokio::task::spawn_blocking(move || zstd::bulk::compress(&bytes, 3)).await??;
        store.put(&format!("{}{key}", store.prefix()), body).await.with_context(|| format!("upload {key}"))?;
        *seen = seq;
        *at = Some(Instant::now());
    }
    save_state(paths, st)?;
    {
        let mut s = archive.0.status.lock().unwrap();
        (s.engine_snap, s.views_snap) = (st.engine_snap, st.views_snap);
    }
    // 3. Prune old local segments.
    let budget = std::env::var("WAL_DISK_BUDGET_MB").ok().and_then(|v| v.parse::<u64>().ok()).unwrap_or(2_048) << 20;
    let (local_engine, local_views) = (snapshot::peek(&paths.engine_snap(), snapshot::ENGINE).map_or(0, |s| s.0), snapshot::peek(&paths.views_snap(), snapshot::VIEWS).map_or(0, |s| s.0));
    let keep_from = [local_engine, local_views, st.engine_snap, st.views_snap].into_iter().min().unwrap_or(0);
    let (pruned, bytes) = prune(&paths.log, budget, keep_from, st.archived)?;
    let mut s = archive.0.status.lock().unwrap();
    s.pruned_segments += pruned;
    s.local_log_bytes = bytes;
    Ok(())
}

/// Remove the oldest segments while the log folder is over `budget`, but only segments whose every
/// record is archived and older than every snapshot (`< keep_from`, so the record each snapshot
/// was taken at stays on disk to check it against). Never the newest segment.
fn prune(log: &Path, budget: u64, keep_from: u64, archived: u64) -> Result<(u64, u64)> {
    let segs = segments(log)?;
    let mut total: u64 = segs.iter().map(|s| s.bytes).sum();
    let mut n = 0;
    for w in segs.windows(2) {
        let last_seq = w[1].first - 1;
        if total <= budget || last_seq >= keep_from || last_seq > archived {
            break;
        }
        std::fs::remove_file(&w[0].path)?;
        total -= w[0].bytes;
        n += 1;
        println!("archive: removed local segment #{}-#{last_seq} (archived, covered by snapshots)", w[0].first);
    }
    Ok((n, total))
}

// ------------------------------------------------------------------ chunks

fn chunk_key(store: &Store, first: u64, last: u64) -> String {
    format!("{}wal/{first:020}-{last:020}.zst", store.prefix())
}

/// Archived chunks `(first, last, key)`, in order.
async fn list_chunks(store: &Store) -> Result<Vec<(u64, u64, String)>> {
    let prefix = format!("{}wal/", store.prefix());
    let mut out: Vec<(u64, u64, String)> = store
        .list(&prefix)
        .await?
        .into_iter()
        .filter_map(|k| {
            let name = k.strip_prefix(&prefix)?.strip_suffix(".zst")?;
            let (a, b) = name.split_once('-')?;
            Some((a.parse().ok()?, b.parse().ok()?, k))
        })
        .collect();
    out.sort();
    Ok(out)
}

/// Records `from..=c.1` of chunk `c` (`from` ≥ its first record).
async fn fetch_chunk(store: &Store, c: &(u64, u64, String), from: u64) -> Result<Vec<Record>> {
    let body = store.get(&c.2).await?.ok_or_else(|| anyhow!("{} missing", c.2))?;
    let mut recs = decode_all(&zstd::stream::decode_all(&body[..])?)?;
    ensure!(recs.first().map(|r| r.seq) == Some(c.0) && recs.last().map(|r| r.seq) == Some(c.1), "{} doesn't hold #{}-#{}", c.2, c.0, c.1);
    recs.drain(..(from.saturating_sub(c.0) as usize).min(recs.len()));
    Ok(recs)
}

type Chunk = (u64, u64, String);

/// Which chunks to read, in order, for every archived record from `from` on, and the first record
/// to take from each. Chunks can overlap (an upload that landed without being recorded, sent again
/// with more records after a restart): every copy of a record is the same bytes, so the chunk that
/// reaches furthest is used and the rest are skipped. Fails on a gap. `chunks` must be sorted.
fn plan(chunks: &[Chunk], from: u64) -> Result<Vec<(u64, &Chunk)>> {
    let (mut out, mut next, mut i) = (Vec::new(), from, 0);
    loop {
        let mut best: Option<&Chunk> = None;
        while i < chunks.len() && chunks[i].0 <= next {
            if chunks[i].1 >= next && best.is_none_or(|b| chunks[i].1 > b.1) {
                best = Some(&chunks[i]);
            }
            i += 1;
        }
        match best {
            Some(c) => {
                out.push((next, c));
                next = c.1 + 1;
            }
            None if i < chunks.len() => bail!("the archive has a gap at #{next} (the next chunk is {})", chunks[i].2),
            None => return Ok(out),
        }
    }
}

// ------------------------------------------------------------------ restore

/// A machine with no log at all (new or lost disk): pull the latest snapshots and the log after
/// them from the archive, so the normal start-up checks and continues from there. Returns whether
/// anything was restored.
pub async fn restore_if_empty(archive: &Archive, paths: &Paths, old_wal: &Path) -> Result<bool> {
    let Some(store) = archive.0.store.as_ref() else { return Ok(false) };
    if !segments(&paths.log)?.is_empty() || old_wal.exists() || paths.engine_snap().exists() {
        return Ok(false);
    }
    let chunks = list_chunks(store).await?;
    if chunks.is_empty() {
        return Ok(false);
    }
    println!("archive: this machine has no log; restoring from {}", store.describe());
    std::fs::create_dir_all(&paths.log)?;
    let mut st = State { target: store.describe(), chunks: chunks.len() as u64, ..Default::default() };
    // Snapshots, each only if it is whole and its log is archived.
    let archived_to = chunks.last().map_or(0, |c| c.1);
    let mut need_from = 1u64;
    let mut have_both = true;
    for (magic, path, key, seen) in [(snapshot::ENGINE, paths.engine_snap(), "snap/engine.bin.zst", &mut st.engine_snap), (snapshot::VIEWS, paths.views_snap(), "snap/views.bin.zst", &mut st.views_snap)] {
        let got = match store.get(&format!("{}{key}", store.prefix())).await? {
            Some(z) => Some(zstd::stream::decode_all(&z[..])?),
            None => None,
        };
        match got.as_ref().and_then(|b| snapshot::parse(b, magic).map(|(seq, ..)| (seq, b))) {
            Some((seq, bytes)) if seq <= archived_to => {
                std::fs::write(&path, bytes)?;
                *seen = seq;
            }
            _ => have_both = false,
        }
    }
    if have_both {
        need_from = st.engine_snap.min(st.views_snap).max(1);
    }
    ensure!(chunks[0].0 <= need_from, "the archive's log starts at #{}, after the snapshots (#{need_from})", chunks[0].0);
    let wanted = plan(&chunks, need_from)?;
    let Some(&(first, _)) = wanted.first() else { bail!("no archived log after #{need_from}") };
    let tmp = paths.log.join("restoring.tmp");
    let mut out = std::fs::File::create(&tmp)?;
    for (from, c) in &wanted {
        let recs = fetch_chunk(store, c, *from).await?;
        std::io::Write::write_all(&mut out, &encode_frames(&recs)?)?;
    }
    out.sync_all()?;
    std::fs::rename(&tmp, paths.log.join(segment_name(first)))?;
    std::fs::File::open(&paths.log)?.sync_all()?;
    st.archived = archived_to;
    save_state(paths, &st)?;
    println!("archive: restored log #{first}-#{archived_to}{}", if have_both { format!(" and snapshots (engine #{}, views #{})", st.engine_snap, st.views_snap) } else { String::new() });
    Ok(true)
}

/// Refuse to start on a log that is behind the archive (a stale or partial disk): serving from it
/// would fork the ledger. Moving the local log away makes the next start restore from the archive.
pub async fn check_not_behind(archive: &Archive, local: u64) -> Result<()> {
    let Some(store) = archive.0.store.as_ref() else { return Ok(()) };
    let archived = list_chunks(store).await?.last().map_or(0, |c| c.1);
    ensure!(
        archived <= local,
        "this machine's log ends at #{local} but the archive ({}) holds #{archived}: move the local log folder away and restart to restore from the archive",
        store.describe()
    );
    Ok(())
}

/// Start serving from a log that ends at `local`: refuse if the archive is ahead of it, and make
/// withdrawals wait until the archive holds the whole restored log (B12). Holds logged before the
/// restart may still be relayed, so they wait for the archive as holds placed from now on do.
pub async fn resume(archive: &Archive, local: u64) -> Result<()> {
    check_not_behind(archive, local).await?;
    archive.note_lock(local);
    Ok(())
}

/// `score-node verify-archive`: download the whole archived log, check it is one unbroken run from
/// #1, and replay it with every signature and hash checked. Prints the last seq and head hash.
pub async fn verify_archive() -> Result<()> {
    let archive = Archive::from_env()?;
    let t0 = Instant::now();
    let v = archive.verify().await?;
    println!(
        "{}",
        serde_json::json!({"target": archive.status().target, "chunks": v.chunks, "bytes": v.bytes, "seq": v.seq.seq, "head": crate::committer::hex(&v.seq.head), "maxVoucherId": v.meta.max_voucher_id, "ms": t0.elapsed().as_millis() as u64})
    );
    Ok(())
}

pub struct Verified {
    pub seq: Sequencer,
    pub meta: NodeMeta,
    pub chunks: usize,
    pub bytes: usize,
}

impl Archive {
    /// Replay the whole archived log from #1 (every signature and hash checked).
    pub async fn verify(&self) -> Result<Verified> {
        let store = self.0.store.as_ref().ok_or_else(|| anyhow!("no archive configured (ARCHIVE_DIR or R2_*)"))?;
        let chunks = list_chunks(store).await?;
        ensure!(chunks.first().is_none_or(|c| c.0 == 1), "the archive's log starts at #{}, not #1", chunks[0].0);
        let used = plan(&chunks, 1)?;
        let (mut seq, mut meta, mut bytes) = (Sequencer::new(), NodeMeta::default(), 0usize);
        for (from, c) in &used {
            let recs = fetch_chunk(store, c, *from).await?;
            bytes += encode_frames(&recs)?.len();
            snapshot::apply_records(&mut seq, &mut meta, recs.into_iter().map(Ok))?;
        }
        if used.len() < chunks.len() {
            println!("archive: {} overlapping chunk(s) skipped (re-uploads after a crash)", chunks.len() - used.len());
        }
        Ok(Verified { seq, meta, chunks: used.len(), bytes })
    }
}

// ------------------------------------------------------------------ storage

enum Store {
    Dir { root: PathBuf, prefix: String },
    S3(S3),
}

impl Store {
    fn from_env() -> Result<Option<Store>> {
        let prefix = std::env::var("ARCHIVE_PREFIX").unwrap_or_else(|_| "score/".into());
        if let Ok(dir) = std::env::var("ARCHIVE_DIR") {
            if !dir.is_empty() {
                return Ok(Some(Store::Dir { root: PathBuf::from(dir), prefix }));
            }
        }
        let var = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
        let (Some(bucket), Some(key), Some(secret)) = (var("R2_BUCKET"), var("R2_ACCESS_KEY_ID"), var("R2_SECRET_ACCESS_KEY")) else { return Ok(None) };
        let (endpoint, region) = match (var("S3_ENDPOINT"), var("R2_ACCOUNT_ID")) {
            (Some(e), _) => (e, var("S3_REGION").unwrap_or_else(|| "auto".into())),
            (None, Some(acct)) => (format!("https://{acct}.r2.cloudflarestorage.com"), "auto".into()),
            (None, None) => bail!("set R2_ACCOUNT_ID (or S3_ENDPOINT) with the R2_* keys"),
        };
        let host = endpoint.trim_start_matches("https://").trim_start_matches("http://").trim_end_matches('/').to_string();
        Ok(Some(Store::S3(S3 { http: reqwest::Client::builder().timeout(Duration::from_secs(60)).build()?, endpoint: endpoint.trim_end_matches('/').to_string(), host, region, bucket, key, secret, prefix })))
    }

    fn prefix(&self) -> &str {
        match self {
            Store::Dir { prefix, .. } => prefix,
            Store::S3(s) => &s.prefix,
        }
    }

    fn describe(&self) -> String {
        match self {
            Store::Dir { root, prefix } => format!("dir:{}/{prefix}", root.display()),
            Store::S3(s) => format!("s3:{}/{}/{}", s.host, s.bucket, s.prefix),
        }
    }

    async fn put(&self, key: &str, body: Vec<u8>) -> Result<()> {
        match self {
            Store::Dir { root, .. } => {
                let path = root.join(key);
                let dir = path.parent().unwrap().to_path_buf();
                tokio::task::spawn_blocking(move || -> Result<()> {
                    std::fs::create_dir_all(&dir)?;
                    let tmp = path.with_extension("part");
                    std::fs::write(&tmp, &body)?;
                    std::fs::File::open(&tmp)?.sync_all()?;
                    std::fs::rename(&tmp, &path)?;
                    std::fs::File::open(&dir)?.sync_all()?;
                    Ok(())
                })
                .await?
            }
            Store::S3(s) => s.put(key, body).await,
        }
    }

    async fn get(&self, key: &str) -> Result<Option<Vec<u8>>> {
        match self {
            Store::Dir { root, .. } => match tokio::fs::read(root.join(key)).await {
                Ok(b) => Ok(Some(b)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(e.into()),
            },
            Store::S3(s) => s.get(key).await,
        }
    }

    async fn list(&self, prefix: &str) -> Result<Vec<String>> {
        match self {
            Store::Dir { root, .. } => {
                let dir = root.join(prefix);
                let mut out = Vec::new();
                if let Ok(rd) = std::fs::read_dir(&dir) {
                    for e in rd.flatten() {
                        if let Some(n) = e.file_name().to_str().filter(|n| !n.ends_with(".part")) {
                            out.push(format!("{prefix}{n}"));
                        }
                    }
                }
                Ok(out)
            }
            Store::S3(s) => s.list(prefix).await,
        }
    }
}

/// Minimal S3 client (PUT, GET, ListObjectsV2) with AWS Signature V4, path-style. Works with R2.
struct S3 {
    http: reqwest::Client,
    endpoint: String,
    host: String,
    region: String,
    bucket: String,
    key: String,
    secret: String,
    prefix: String,
}

impl S3 {
    async fn put(&self, key: &str, body: Vec<u8>) -> Result<()> {
        let r = self.send(reqwest::Method::PUT, key, &[], body).await?;
        ensure!(r.status().is_success(), "PUT {key}: {} {}", r.status(), r.text().await.unwrap_or_default());
        Ok(())
    }

    async fn get(&self, key: &str) -> Result<Option<Vec<u8>>> {
        let r = self.send(reqwest::Method::GET, key, &[], Vec::new()).await?;
        if r.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        ensure!(r.status().is_success(), "GET {key}: {}", r.status());
        Ok(Some(r.bytes().await?.to_vec()))
    }

    async fn list(&self, prefix: &str) -> Result<Vec<String>> {
        let mut out = Vec::new();
        let mut token: Option<String> = None;
        loop {
            let mut q = vec![("list-type", "2".to_string()), ("prefix", prefix.to_string())];
            if let Some(t) = &token {
                q.push(("continuation-token", t.clone()));
            }
            let r = self.send(reqwest::Method::GET, "", &q, Vec::new()).await?;
            ensure!(r.status().is_success(), "LIST {prefix}: {}", r.status());
            let xml = r.text().await?;
            out.extend(tags(&xml, "Key"));
            token = tags(&xml, "NextContinuationToken").into_iter().next();
            if !xml.contains("<IsTruncated>true</IsTruncated>") || token.is_none() {
                return Ok(out);
            }
        }
    }

    async fn send(&self, method: reqwest::Method, key: &str, query: &[(&str, String)], body: Vec<u8>) -> Result<reqwest::Response> {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_secs();
        let (date, stamp) = amz_date(now);
        let payload = hex(&Sha256::digest(&body));
        let path = if key.is_empty() { format!("/{}", self.bucket) } else { format!("/{}/{}", self.bucket, uri_path(key)) };
        let mut q: Vec<(String, String)> = query.iter().map(|(k, v)| (uri(k), uri(v))).collect();
        q.sort();
        let qs = q.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&");
        let canonical = format!("{}\n{path}\n{qs}\nhost:{}\nx-amz-content-sha256:{payload}\nx-amz-date:{stamp}\n\nhost;x-amz-content-sha256;x-amz-date\n{payload}", method.as_str(), self.host);
        let scope = format!("{date}/{}/s3/aws4_request", self.region);
        let to_sign = format!("AWS4-HMAC-SHA256\n{stamp}\n{scope}\n{}", hex(&Sha256::digest(canonical.as_bytes())));
        let mut k = hmac(format!("AWS4{}", self.secret).as_bytes(), date.as_bytes());
        for part in [self.region.as_bytes(), b"s3", b"aws4_request"] {
            k = hmac(&k, part);
        }
        let sig = hex(&hmac(&k, to_sign.as_bytes()));
        let auth = format!("AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature={sig}", self.key);
        let url = if qs.is_empty() { format!("{}{path}", self.endpoint) } else { format!("{}{path}?{qs}", self.endpoint) };
        Ok(self.http.request(method, url).header("x-amz-date", stamp).header("x-amz-content-sha256", payload).header("authorization", auth).body(body).send().await?)
    }
}

fn hmac(key: &[u8], msg: &[u8]) -> Vec<u8> {
    let mut m = <Hmac<Sha256> as Mac>::new_from_slice(key).expect("any key length");
    m.update(msg);
    m.finalize().into_bytes().to_vec()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// RFC 3986 encoding for SigV4 (unreserved characters kept).
fn uri(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn uri_path(key: &str) -> String {
    key.split('/').map(uri).collect::<Vec<_>>().join("/")
}

/// Text of every `<tag>…</tag>` in an XML document.
fn tags(xml: &str, tag: &str) -> Vec<String> {
    let (open, close) = (format!("<{tag}>"), format!("</{tag}>"));
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(a) = rest.find(&open) {
        let after = &rest[a + open.len()..];
        let Some(b) = after.find(&close) else { break };
        out.push(after[..b].replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'"));
        rest = &after[b + close.len()..];
    }
    out
}

/// `(YYYYMMDD, YYYYMMDDTHHMMSSZ)` for a unix time (UTC).
fn amz_date(t: u64) -> (String, String) {
    let days = (t / 86_400) as i64;
    let secs = t % 86_400;
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    let date = format!("{y:04}{m:02}{d:02}");
    (date.clone(), format!("{date}T{:02}{:02}{:02}Z", secs / 3600, secs % 3600 / 60, secs % 60))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_and_encoding() {
        assert_eq!(amz_date(0), ("19700101".into(), "19700101T000000Z".into()));
        assert_eq!(amz_date(1_440_938_160), ("20150830".into(), "20150830T123600Z".into()));
        assert_eq!(amz_date(951_782_400), ("20000229".into(), "20000229T000000Z".into()));
        assert_eq!(uri("wal/a b+c"), "wal%2Fa%20b%2Bc");
        assert_eq!(uri_path("score/wal/1-2.zst"), "score/wal/1-2.zst");
        assert_eq!(tags("<a><Key>x</Key><Key>y&amp;z</Key></a>", "Key"), vec!["x", "y&z"]);
    }

    /// The AWS documentation's SigV4 signing-key example.
    #[test]
    fn sigv4_signing_key() {
        let mut k = hmac(b"AWS4wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", b"20120215");
        for part in [b"us-east-1".as_slice(), b"iam", b"aws4_request"] {
            k = hmac(&k, part);
        }
        assert_eq!(hex(&k), "f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d");
    }

    #[test]
    fn prune_keeps_what_is_needed() {
        use score_engine::wal::SegWal;
        let dir = std::env::temp_dir().join(format!("score-prune-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut w = SegWal::open(&dir, 1).unwrap(); // a new segment for every batch
        let mut s = Sequencer::new();
        for _ in 0..6 {
            let (_, r) = s.submit(0, score_engine::Cmd::SetPaused { paused: false }, None).unwrap();
            w.append_batch(&[r]).unwrap();
        }
        drop(w);
        assert_eq!(segments(&dir).unwrap().len(), 6);
        // Over budget, but nothing archived: nothing goes.
        assert_eq!(prune(&dir, 0, 6, 0).unwrap().0, 0);
        // Archived up to #3, snapshots at #5: #1–#3 go (archived, older than the snapshots).
        assert_eq!(prune(&dir, 0, 5, 3).unwrap().0, 3);
        // The record a snapshot was taken at always stays.
        assert_eq!(prune(&dir, 0, 5, 6).unwrap().0, 1);
        let left: Vec<u64> = segments(&dir).unwrap().iter().map(|s| s.first).collect();
        assert_eq!(left, vec![5, 6]);
        // Under budget: nothing goes.
        assert_eq!(prune(&dir, u64::MAX, 6, 6).unwrap().0, 0);
    }

    fn c(a: u64, b: u64) -> Chunk {
        (a, b, format!("{a}-{b}"))
    }

    #[test]
    fn plan_skips_overlaps_and_refuses_gaps() {
        let firsts = |p: Vec<(u64, &Chunk)>| p.into_iter().map(|(f, c)| (f, c.0, c.1)).collect::<Vec<_>>();
        assert_eq!(firsts(plan(&[c(1, 3), c(4, 5), c(6, 9)], 1).unwrap()), vec![(1, 1, 3), (4, 4, 5), (6, 6, 9)]);
        // A re-upload with more records (4-7 after 4-5 landed unrecorded): the longer copy is used.
        assert_eq!(firsts(plan(&[c(1, 3), c(4, 5), c(4, 7), c(6, 9)], 1).unwrap()), vec![(1, 1, 3), (4, 4, 7), (8, 6, 9)]);
        // Starting inside a chunk takes only what's needed from it.
        assert_eq!(firsts(plan(&[c(1, 3), c(4, 9)], 6).unwrap()), vec![(6, 4, 9)]);
        assert!(plan(&[c(1, 3), c(5, 9)], 1).is_err());
        assert!(plan(&[c(1, 3)], 1).unwrap().len() == 1 && plan(&[], 1).unwrap().is_empty());
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig::with_cases(2048))]
        /// B11: whatever chunks a run of crashes leaves (overlapping re-uploads, partial copies), a restore
        /// from any record reads every record up to the archive's end exactly once, in order, each from a
        /// chunk that holds it; and it fails exactly when some record in that range is in no chunk.
        #[test]
        fn restore_plan_reads_each_record_once_or_reports_the_gap(
            spans in proptest::collection::vec((1u64..60, 0u64..12), 0..14), from in 1u64..70
        ) {
            let mut chunks: Vec<Chunk> = spans.iter().map(|(a, len)| c(*a, a + len)).collect();
            chunks.sort();
            let end = chunks.iter().map(|c| c.1).max().unwrap_or(0);
            let held = |k: u64| chunks.iter().any(|c| c.0 <= k && k <= c.1);
            let whole = (from..=end).all(held);
            match plan(&chunks, from) {
                Err(_) => proptest::prop_assert!(!whole, "refused a whole archive"),
                Ok(p) => {
                    proptest::prop_assert!(whole, "planned across a gap");
                    let mut next = from;
                    for (start, ch) in &p {
                        proptest::prop_assert_eq!(*start, next);
                        proptest::prop_assert!(ch.0 <= *start && *start <= ch.1);
                        next = ch.1 + 1;
                    }
                    proptest::prop_assert_eq!(next, end.max(from - 1) + 1, "stopped before the end");
                }
            }
        }
    }

    #[derive(Debug, Clone)]
    enum G {
        Lock(u64),
        Archived(u64),
        Relay,
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig::with_cases(512))]
        /// B12: after a restart at `head`, and any holds and archive progress after it, a withdrawal relay
        /// in strict mode goes ahead only once the archive holds the restored log and every hold logged
        /// so far; in soft mode it is never held up longer than the soft limit; neither waits past 30 s.
        #[test]
        fn relays_wait_for_the_restored_log_and_every_hold(
            head in 0u64..200, strict in proptest::prelude::any::<bool>(), healthy in proptest::prelude::any::<bool>(),
            evs in proptest::collection::vec(proptest::prop_oneof![
                proptest::strategy::Strategy::prop_map(0u64..300, G::Lock), proptest::strategy::Strategy::prop_map(0u64..300, G::Archived), proptest::strategy::Just(G::Relay)
            ], 1..30)
        ) {
            use proptest::prelude::*;
            let rt = tokio::runtime::Builder::new_current_thread().enable_time().start_paused(true).build().unwrap();
            let dir = std::env::temp_dir().join(format!("score-gate-{}-{head}-{strict}", std::process::id()));
            let soft = Duration::from_millis(2_000);
            let archive = Archive::new(Some(Store::Dir { root: dir.clone(), prefix: "t/".into() }), if strict { Gate::Strict } else { Gate::Soft(soft) });
            archive.0.healthy.store(healthy, Ordering::Relaxed);
            rt.block_on(async {
                resume(&archive, head).await.map_err(|e| TestCaseError::fail(format!("{e:#}")))?;
                let (mut needed, mut archived) = (head, 0u64);
                for e in evs {
                    match e {
                        G::Lock(s) => {
                            archive.note_lock(s);
                            needed = needed.max(s);
                        }
                        G::Archived(s) => {
                            archived = archived.max(s);
                            archive.0.archived.send_replace(archived);
                        }
                        G::Relay => {
                            let t0 = tokio::time::Instant::now();
                            let go = archive.wait_locks().await;
                            let waited = t0.elapsed();
                            prop_assert!(waited <= Duration::from_secs(30));
                            if strict {
                                prop_assert_eq!(go, archived >= needed, "relay with the archive at {} and holds up to {}", archived, needed);
                            } else {
                                prop_assert!(go && waited <= soft);
                            }
                        }
                    }
                }
                Ok(())
            })?;
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// The crash the invariant audit found: a chunk lands but `archive.json` isn't updated. The
    /// restart must carry on after it (not upload an overlapping copy), and an overlapping copy
    /// that exists anyway must not break verify or restore.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_unrecorded_upload_leaves_the_archive_whole() {
        use score_engine::Cmd;
        let dir = std::env::temp_dir().join(format!("score-overlap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let wal = dir.join("a/wal.log");
        let paths = Paths::from_wal(&wal);
        let (core, _) = Core::start(&paths, &wal).unwrap();
        let archive = Archive::in_dir(&dir.join("archive"));
        let store = archive.0.store.as_ref().unwrap();
        let more = |k: usize| {
            let core = core.clone();
            async move {
                for _ in 0..k {
                    core.submit(Cmd::SetPaused { paused: false }, None).await.unwrap();
                }
            }
        };
        let (mut e, mut v) = (None, None);
        more(3).await;
        let mut st = startup(store, &paths, &core).await.unwrap();
        tick(store, &paths, &core, &archive, &mut st, &mut e, &mut v).await.unwrap();
        let recorded = load_state(&paths).unwrap();
        assert_eq!(recorded.archived, 3);
        more(2).await;
        tick(store, &paths, &core, &archive, &mut st, &mut e, &mut v).await.unwrap(); // #4-5 lands…
        save_state(&paths, &recorded).unwrap(); // …and the crash loses the record of it
        more(2).await;
        let mut st = startup(store, &paths, &core).await.unwrap();
        assert_eq!(st.archived, 5, "the bucket listing wins over a stale archive.json");
        tick(store, &paths, &core, &archive, &mut st, &mut e, &mut v).await.unwrap();
        let spans = |l: Vec<Chunk>| l.into_iter().map(|c| (c.0, c.1)).collect::<Vec<_>>();
        assert_eq!(spans(list_chunks(store).await.unwrap()), vec![(1, 3), (4, 5), (6, 7)]);

        // An overlapping copy (what the old code uploaded): verify and restore still work.
        let recs: Vec<Record> = SegReader::from(&paths.log, 4).unwrap().map(|r| r.unwrap()).collect();
        store.put(&chunk_key(store, 4, 7), zstd::bulk::compress(&encode_frames(&recs).unwrap(), 3).unwrap()).await.unwrap();
        let head = core.read(|s| (s.seq, s.head)).await;
        let v = archive.verify().await.unwrap();
        assert_eq!((v.seq.seq, v.seq.head), head);
        let wal_b = dir.join("b/wal.log");
        let paths_b = Paths::from_wal(&wal_b);
        assert!(restore_if_empty(&archive, &paths_b, &wal_b).await.unwrap());
        let (_, rec) = Core::start(&paths_b, &wal_b).unwrap();
        assert_eq!((rec.records as u64, rec.head), head);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
