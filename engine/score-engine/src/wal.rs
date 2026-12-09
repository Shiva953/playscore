//! Sequencer and write-ahead log.
//!
//! Every accepted command gets a sequence number and a timestamp, is hashed into a chain
//! `h = sha256(LOG_DOMAIN || h_prev || seq || ts || borsh(cmd) || borsh(sig))`, and is appended to
//! the log. Rejected commands are never logged and never change state. Replaying the log from
//! genesis checks every signature and hash and reproduces the state exactly.
//!
//! Durability: `FileWal::append_batch` writes a group of records and fsyncs once. A fill is acked
//! only after that returns. Each frame carries its length and a CRC, so after a crash a torn final
//! frame is detected and truncated by `FileWal::recover`; corruption anywhere else is an error.

use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};

use borsh::{BorshDeserialize, BorshSerialize};
use sha2::{Digest, Sha256};

use crate::auth::{self, Sig};
use crate::engine::Engine;
use crate::error::Error;
use crate::types::{Cmd, Outcome};

pub type Hash = [u8; 32];

pub const LOG_DOMAIN: &[u8] = b"score:log:v1:";

#[derive(Debug, Clone, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct Record {
    pub seq: u64,
    pub ts: i64,
    pub cmd: Cmd,
    pub sig: Option<Sig>,
    pub hash: Hash,
}

pub fn chain_hash(prev: &Hash, seq: u64, ts: i64, cmd: &Cmd, sig: &Option<Sig>) -> Hash {
    let mut body = Vec::with_capacity(160);
    borsh::to_writer(&mut body, cmd).expect("writing to a Vec cannot fail");
    borsh::to_writer(&mut body, sig).expect("writing to a Vec cannot fail");
    let mut h = Sha256::new();
    h.update(LOG_DOMAIN);
    h.update(prev);
    h.update(seq.to_le_bytes());
    h.update(ts.to_le_bytes());
    h.update(&body);
    h.finalize().into()
}

/// Serialisable: a restart snapshot is `borsh(Sequencer)`, checked against the log's hash chain.
#[derive(Debug, Default, BorshSerialize, BorshDeserialize)]
pub struct Sequencer {
    pub engine: Engine,
    pub seq: u64,
    pub head: Hash,
    pub last_ts: i64,
}

impl Sequencer {
    pub fn new() -> Self {
        Self::default()
    }

    /// Check time and signature, apply, and return the record to persist. State advances only on success.
    pub fn submit(&mut self, ts: i64, cmd: Cmd, sig: Option<Sig>) -> Result<(Outcome, Record), Error> {
        if ts < 0 || ts < self.last_ts {
            return Err(Error::BadTime);
        }
        auth::verify(&cmd, sig.as_ref())?;
        let out = self.engine.apply(ts, &cmd)?;
        self.seq += 1;
        self.last_ts = ts;
        self.head = chain_hash(&self.head, self.seq, ts, &cmd, &sig);
        Ok((out, Record { seq: self.seq, ts, cmd, sig, hash: self.head }))
    }

    /// Take the kickoff snapshot if one is due at `ts` (see `Engine::snapshot_due`). Call before
    /// submitting any command at `ts`; the snapshot is logged as its own record, so replay needs
    /// nothing special. Returns the record to persist, if one was taken.
    pub fn due_snapshot(&mut self, ts: i64) -> Option<Record> {
        let round = self.engine.snapshot_due(ts.max(self.last_ts))?;
        self.submit(ts.max(self.last_ts), Cmd::Snapshot { round }, None).ok().map(|(_, rec)| rec)
    }

    /// Rebuild state from a log, checking sequence numbers, timestamps, signatures and the hash chain.
    pub fn replay<'a>(records: impl IntoIterator<Item = &'a Record>) -> Result<Sequencer, String> {
        let mut s = Sequencer::new();
        for r in records {
            if r.seq != s.seq + 1 {
                return Err(format!("gap at seq {}", r.seq));
            }
            let (_, rec) = s
                .submit(r.ts, r.cmd.clone(), r.sig)
                .map_err(|e| format!("seq {} rejected on replay: {e:?}", r.seq))?;
            if rec.hash != r.hash {
                return Err(format!("hash mismatch at seq {}", r.seq));
            }
        }
        Ok(s)
    }
}

/// Append-only file WAL. Frame = `len: u32 LE | crc32(payload): u32 LE | payload (borsh Record)`.
pub struct FileWal {
    file: File,
}

const FRAME_HEADER: usize = 8;

impl FileWal {
    /// Open for appending after crash recovery: read every intact record, truncate a torn final
    /// frame, fsync, and return the records so the caller can replay them.
    pub fn recover(path: &Path) -> std::io::Result<(FileWal, Vec<Record>)> {
        let created = !path.exists();
        let mut file = OpenOptions::new().create(true).read(true).append(true).open(path)?;
        if created {
            // Make the new file's directory entry durable too.
            if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
                File::open(dir)?.sync_all()?;
            }
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        let (records, good_len) = decode_frames(&bytes)?;
        if good_len < bytes.len() {
            file.set_len(good_len as u64)?;
            file.sync_all()?;
        }
        Ok((FileWal { file }, records))
    }

    /// Write all records, then fsync once (group commit). Ack fills only after this returns.
    pub fn append_batch(&mut self, recs: &[Record]) -> std::io::Result<()> {
        self.file.write_all(&encode_frames(recs)?)?;
        self.file.sync_data()
    }

    /// Read a log without modifying it (for verifiers and tooling).
    pub fn read_all(path: &Path) -> std::io::Result<Vec<Record>> {
        Ok(decode_frames(&fs::read(path)?)?.0)
    }
}

fn invalid(msg: &str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, msg.to_string())
}

/// Frame records exactly as the log stores them. The same records always give the same bytes, so
/// an archived chunk is byte-identical to that stretch of the log.
pub fn encode_frames(recs: &[Record]) -> std::io::Result<Vec<u8>> {
    let mut buf = Vec::with_capacity(recs.len() * 256);
    for r in recs {
        let payload = borsh::to_vec(r)?;
        let len = u32::try_from(payload.len()).map_err(|_| invalid("record too large"))?;
        buf.extend_from_slice(&len.to_le_bytes());
        buf.extend_from_slice(&crc32fast::hash(&payload).to_le_bytes());
        buf.extend_from_slice(&payload);
    }
    Ok(buf)
}

/// Decode a complete stretch of frames (an archived chunk). Unlike recovery, nothing may be torn.
pub fn decode_all(bytes: &[u8]) -> std::io::Result<Vec<Record>> {
    let (recs, good) = decode_frames(bytes)?;
    if good != bytes.len() {
        return Err(invalid("chunk ends in a partial frame"));
    }
    Ok(recs)
}

// ------------------------------------------------------------------ segmented log

/// The log as a directory of segments, `<first seq, 20 digits>.seg`, each holding the same frames
/// as `FileWal`. Concatenating the segments in name order gives exactly the single-file log. A new
/// segment starts once the current one passes `max_bytes`, so old segments can be archived and
/// removed while the log keeps growing. Readers stream from any sequence number without loading
/// the whole log.
pub struct SegWal {
    dir: PathBuf,
    max_bytes: u64,
    /// The segment being appended to: its file, first seq (its name) and size. `None` until the
    /// first record of a new log.
    cur: Option<(File, u64, u64)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Segment {
    pub first: u64,
    pub path: PathBuf,
    pub bytes: u64,
}

pub fn segment_name(first: u64) -> String {
    format!("{first:020}.seg")
}

/// The segments in a log directory, oldest first.
pub fn segments(dir: &Path) -> std::io::Result<Vec<Segment>> {
    let mut out = Vec::new();
    let rd = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
        Err(e) => return Err(e),
    };
    for ent in rd {
        let ent = ent?;
        let name = ent.file_name();
        let Some(stem) = name.to_str().and_then(|n| n.strip_suffix(".seg")) else { continue };
        let Ok(first) = stem.parse::<u64>() else { continue };
        out.push(Segment { first, path: ent.path(), bytes: ent.metadata()?.len() });
    }
    out.sort_by_key(|s| s.first);
    Ok(out)
}

fn sync_dir(dir: &Path) -> std::io::Result<()> {
    File::open(dir)?.sync_all()
}

/// The sequence number stored in a frame's payload without decoding it (`Record` starts with `seq`).
fn payload_seq(payload: &[u8]) -> Option<u64> {
    Some(u64::from_le_bytes(payload.get(..8)?.try_into().ok()?))
}

impl SegWal {
    /// Open for appending after a crash: the last segment's torn final frame (if any) is trimmed
    /// and fsynced. Earlier segments are complete by construction and are checked as they are read.
    pub fn open(dir: &Path, max_bytes: u64) -> std::io::Result<SegWal> {
        fs::create_dir_all(dir)?;
        let segs = segments(dir)?;
        let cur = match segs.last() {
            None => None,
            Some(s) => {
                let mut file = OpenOptions::new().read(true).append(true).open(&s.path)?;
                let mut bytes = Vec::new();
                file.read_to_end(&mut bytes)?;
                let (_, good) = decode_frames(&bytes)?;
                if good < bytes.len() {
                    file.set_len(good as u64)?;
                    file.sync_all()?;
                }
                Some((file, s.first, good as u64))
            }
        };
        Ok(SegWal { dir: dir.to_path_buf(), max_bytes: max_bytes.max(1), cur })
    }

    /// Write all records, then fsync once (group commit). Starts a new segment first if the current
    /// one is full. Ack fills only after this returns.
    pub fn append_batch(&mut self, recs: &[Record]) -> std::io::Result<()> {
        let Some(first) = recs.first() else { return Ok(()) };
        let roll = match &self.cur {
            None => true,
            Some((_, _, len)) => *len >= self.max_bytes,
        };
        if roll {
            let path = self.dir.join(segment_name(first.seq));
            let file = OpenOptions::new().create(true).read(true).append(true).open(&path)?;
            sync_dir(&self.dir)?; // the new segment's name must survive a crash too
            let len = file.metadata()?.len();
            self.cur = Some((file, first.seq, len));
        }
        let buf = encode_frames(recs)?;
        let (file, _, len) = self.cur.as_mut().expect("segment open");
        file.write_all(&buf)?;
        file.sync_data()?;
        *len += buf.len() as u64;
        Ok(())
    }

    /// First sequence number of the segment being written (never removed by pruning).
    pub fn active_first(&self) -> Option<u64> {
        self.cur.as_ref().map(|c| c.1)
    }
}

/// Move a single-file log (`FileWal`) into a segment directory, once. The file becomes the first
/// segment unchanged (copied, fsynced, then the old name is renamed to `<name>.pre-segments`).
/// Returns whether anything was moved.
pub fn migrate_single_file(old: &Path, dir: &Path) -> std::io::Result<bool> {
    if !old.is_file() || !segments(dir)?.is_empty() {
        return Ok(false);
    }
    let (recs, good) = decode_frames(&fs::read(old)?)?;
    fs::create_dir_all(dir)?;
    if let Some(first) = recs.first() {
        let seg = dir.join(segment_name(first.seq));
        let tmp = dir.join("migrating.tmp");
        let mut out = File::create(&tmp)?;
        let bytes = fs::read(old)?;
        out.write_all(&bytes[..good])?;
        out.sync_all()?;
        fs::rename(&tmp, &seg)?;
        sync_dir(dir)?;
    }
    let mut kept = old.as_os_str().to_owned();
    kept.push(".pre-segments");
    fs::rename(old, PathBuf::from(kept))?;
    if let Some(parent) = old.parent().filter(|d| !d.as_os_str().is_empty()) {
        sync_dir(parent)?;
    }
    Ok(true)
}

/// Streams records with `seq >= from` across segments, one frame at a time. A partial or bad frame
/// at the very end of the newest segment ends the stream (it may be mid-write); anywhere else it is
/// an error.
pub struct SegReader {
    segs: Vec<Segment>,
    at: usize,
    cur: Option<BufReader<File>>,
    from: u64,
    done: bool,
}

impl SegReader {
    pub fn from(dir: &Path, from: u64) -> std::io::Result<SegReader> {
        let segs = segments(dir)?;
        // Start at the newest segment whose first record is at or before `from`.
        let at = segs.iter().rposition(|s| s.first <= from.max(1)).unwrap_or(0);
        Ok(SegReader { segs, at, cur: None, from, done: false })
    }

    /// The oldest sequence number still on disk (0 if the log is empty).
    pub fn oldest(&self) -> u64 {
        self.segs.first().map_or(0, |s| s.first)
    }

    fn next_frame(&mut self) -> std::io::Result<Option<Record>> {
        loop {
            if self.done || self.at >= self.segs.len() {
                return Ok(None);
            }
            let last = self.at + 1 == self.segs.len();
            if self.cur.is_none() {
                self.cur = Some(BufReader::with_capacity(1 << 20, File::open(&self.segs[self.at].path)?));
            }
            let r = self.cur.as_mut().unwrap();
            let mut head = [0u8; FRAME_HEADER];
            match read_full(r, &mut head)? {
                0 => {
                    self.cur = None;
                    self.at += 1;
                    continue;
                }
                n if n < FRAME_HEADER => return self.torn(last, "torn frame header"),
                _ => {}
            }
            let len = u32::from_le_bytes(head[0..4].try_into().unwrap()) as usize;
            let crc = u32::from_le_bytes(head[4..8].try_into().unwrap());
            let mut payload = vec![0u8; len];
            if read_full(r, &mut payload)? < len || crc32fast::hash(&payload) != crc {
                return self.torn(last, "torn or corrupt frame");
            }
            if payload_seq(&payload).is_some_and(|s| s < self.from) {
                continue;
            }
            return Record::try_from_slice(&payload).map(Some).map_err(|_| invalid("undecodable log frame"));
        }
    }

    fn torn(&mut self, last: bool, what: &str) -> std::io::Result<Option<Record>> {
        self.done = true;
        if last {
            Ok(None)
        } else {
            Err(invalid(&format!("{what} inside {}", self.segs[self.at].path.display())))
        }
    }
}

impl Iterator for SegReader {
    type Item = std::io::Result<Record>;
    fn next(&mut self) -> Option<Self::Item> {
        match self.next_frame() {
            Ok(Some(r)) => Some(Ok(r)),
            Ok(None) => None,
            Err(e) => {
                self.done = true;
                Some(Err(e))
            }
        }
    }
}

/// Read until `buf` is full or EOF; returns the bytes read.
fn read_full(r: &mut impl Read, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut n = 0;
    while n < buf.len() {
        match r.read(&mut buf[n..]) {
            Ok(0) => break,
            Ok(k) => n += k,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(n)
}

/// Decode frames. Returns the records and the byte length of the intact prefix. Only the final
/// frame may be torn (short, or bad CRC with nothing after it); anything else is corruption.
fn decode_frames(bytes: &[u8]) -> std::io::Result<(Vec<Record>, usize)> {
    let mut out = Vec::new();
    let mut at = 0usize;
    while at < bytes.len() {
        let rest = &bytes[at..];
        if rest.len() < FRAME_HEADER {
            break; // torn header at the tail
        }
        let len = u32::from_le_bytes(rest[0..4].try_into().unwrap()) as usize;
        let crc = u32::from_le_bytes(rest[4..8].try_into().unwrap());
        let end = FRAME_HEADER + len;
        if rest.len() < end {
            break; // torn payload at the tail
        }
        let payload = &rest[FRAME_HEADER..end];
        if crc32fast::hash(payload) != crc {
            if rest.len() == end {
                break; // torn final frame
            }
            return Err(invalid(&format!("corrupt WAL frame at byte {at}")));
        }
        out.push(Record::try_from_slice(payload).map_err(|_| invalid(&format!("undecodable WAL frame at byte {at}")))?);
        at += end;
    }
    Ok((out, at))
}
