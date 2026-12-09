//! The engine thread: owns the sequencer, the engine and the log file. Commands arrive on a
//! channel and are applied in order. Each group of accepted commands is written to the log with
//! one fsync (group commit) and only then acknowledged, so nothing is ever confirmed to a user
//! before it is on disk. Reads run after that write, so they never see unsaved state.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::Arc;

use anyhow::Result;
use score_engine::auth::Sig;
use score_engine::wal::{migrate_single_file, Record, SegWal, Sequencer};
use score_engine::{Cmd, Error, Outcome};
use tokio::sync::{broadcast, oneshot};

type Reply = oneshot::Sender<Result<(u64, Outcome), Error>>;
type ReadFn = Box<dyn FnOnce(&Sequencer) + Send>;

enum Req {
    Submit { cmd: Cmd, sig: Option<Sig>, reply: Reply },
    Read(ReadFn),
}

#[derive(Clone)]
pub struct Core {
    tx: mpsc::Sender<Req>,
    /// Every logged record, after it is on disk.
    pub records: broadcast::Sender<Arc<Record>>,
    /// The highest sequence number on disk (fsynced). Nothing above it may leave this machine.
    pub durable: Arc<AtomicU64>,
}

/// Where the node keeps its files: `<data>/wal/*.seg`, `<data>/snapshot.bin`, `<data>/views.bin`.
#[derive(Clone, Debug)]
pub struct Paths {
    pub data: PathBuf,
    pub log: PathBuf,
}

impl Paths {
    /// From `SCORE_WAL` (the old single-file log's path, e.g. `/data/node/wal.log`): its folder
    /// holds everything, and the log itself moves to `wal/` next to it.
    pub fn from_wal(wal: &Path) -> Paths {
        let data = wal.parent().filter(|d| !d.as_os_str().is_empty()).map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));
        Paths { log: data.join("wal"), data }
    }
    pub fn engine_snap(&self) -> PathBuf {
        crate::snapshot::engine_path(&self.data)
    }
    pub fn views_snap(&self) -> PathBuf {
        crate::snapshot::views_path(&self.data)
    }
}

/// Segment size: a new log file starts after this many bytes.
pub fn segment_bytes() -> u64 {
    std::env::var("SCORE_SEGMENT_MB").ok().and_then(|v| v.parse::<u64>().ok()).unwrap_or(64) << 20
}

pub struct Recovered {
    pub records: usize,
    pub head: [u8; 32],
    pub max_voucher_id: u64,
    /// The snapshot used, if any, and how many records were re-applied after it.
    pub snapshot: Option<u64>,
    pub replayed: usize,
}

const MAX_GROUP: usize = 512;

impl Core {
    /// Move an old single-file log into segments (once), open the log (trimming a torn tail),
    /// restore from the snapshot plus the log after it with every signature and hash checked, and
    /// start the engine thread.
    pub fn start(paths: &Paths, old_wal: &Path) -> Result<(Core, Recovered)> {
        std::fs::create_dir_all(&paths.data)?;
        if migrate_single_file(old_wal, &paths.log)? {
            println!("log: moved {} into {}/ (kept a copy as *.pre-segments)", old_wal.display(), paths.log.display());
        }
        let mut wal = SegWal::open(&paths.log, segment_bytes())?;
        let restored = crate::snapshot::restore(&paths.log, &paths.engine_snap())?;
        let seq = restored.seq;
        let rec = Recovered { records: seq.seq as usize, head: seq.head, max_voucher_id: restored.meta.max_voucher_id, snapshot: restored.from, replayed: restored.replayed };
        let (tx, rx) = mpsc::channel::<Req>();
        let (records, _) = broadcast::channel(16_384);
        let durable = Arc::new(AtomicU64::new(seq.seq));
        let (out, d) = (records.clone(), durable.clone());
        std::thread::Builder::new().name("engine".into()).spawn(move || run(seq, &mut wal, rx, out, d))?;
        Ok((Core { tx, records, durable }, rec))
    }

    pub async fn submit(&self, cmd: Cmd, sig: Option<Sig>) -> Result<(u64, Outcome), Error> {
        let (reply, rx) = oneshot::channel();
        if self.tx.send(Req::Submit { cmd, sig, reply }).is_err() {
            return Err(Error::Paused);
        }
        rx.await.unwrap_or(Err(Error::Paused))
    }

    pub async fn read<T: Send + 'static>(&self, f: impl FnOnce(&Sequencer) -> T + Send + 'static) -> T {
        let (reply, rx) = oneshot::channel();
        let _ = self.tx.send(Req::Read(Box::new(move |s| {
            let _ = reply.send(f(s));
        })));
        rx.await.expect("engine thread stopped")
    }
}

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

fn run(mut seq: Sequencer, wal: &mut SegWal, rx: mpsc::Receiver<Req>, out: broadcast::Sender<Arc<Record>>, durable: Arc<AtomicU64>) {
    while let Ok(first) = rx.recv() {
        let mut group = vec![first];
        while group.len() < MAX_GROUP {
            match rx.try_recv() {
                Ok(r) => group.push(r),
                Err(_) => break,
            }
        }
        let mut recs: Vec<Record> = Vec::new();
        let mut acks: Vec<(Reply, (u64, Outcome))> = Vec::new();
        let mut reads: Vec<ReadFn> = Vec::new();
        for r in group {
            match r {
                Req::Read(f) => reads.push(f),
                Req::Submit { cmd, sig, reply } => {
                    let ts = now().max(seq.last_ts);
                    // Kickoff: snapshot every holder before anything at or after the lock is applied.
                    if let Some(rec) = seq.due_snapshot(ts) {
                        recs.push(rec);
                    }
                    match seq.submit(ts, cmd, sig) {
                        Ok((outcome, rec)) => {
                            acks.push((reply, (rec.seq, outcome)));
                            recs.push(rec);
                        }
                        Err(e) => {
                            let _ = reply.send(Err(e));
                        }
                    }
                }
            }
        }
        if !recs.is_empty() {
            // Can't continue without the log: panic = abort stops the process, and a restart
            // recovers everything that was acknowledged.
            wal.append_batch(&recs).expect("log write failed");
            durable.store(seq.seq, Ordering::Release);
        }
        for (reply, r) in acks {
            let _ = reply.send(Ok(r));
        }
        for r in recs {
            let _ = out.send(Arc::new(r));
        }
        for f in reads {
            f(&seq);
        }
    }
}
