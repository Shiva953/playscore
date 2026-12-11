//! Restart snapshots, written via temp file + fsync + rename:
//!
//! `magic (8) · seq (u64 LE) · head (32) · sha256(body) (32) · body`
//!
//! The header names the log record the snapshot was taken at, so anyone can check it against the
//! log (and the archiver can read it without decoding the body). A snapshot is used only if its
//! checksum matches and the log's record at `seq` has hash `head`; then only the later log is
//! re-applied, with every signature and hash checked. Otherwise the whole log is replayed.
//!
//! - Engine (`snapshot.bin`, `SCSNAP04`): `borsh((Sequencer, NodeMeta))`.
//! - Read model (`views.bin`, `SCVIEW01`): see `views::Views::encode`.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use borsh::{BorshDeserialize, BorshSerialize};
use score_engine::wal::{Hash, Record, SegReader, Sequencer};
use score_engine::Cmd;
use sha2::{Digest, Sha256};

/// Bump when the engine's state layout changes.
pub const ENGINE: &[u8; 8] = b"SCSNAP04";
/// The previous engine format (`magic · sha256(body) · borsh(Sequencer)`), read once on upgrade.
const ENGINE_V3: &[u8; 8] = b"SCSNAP03";
/// Bump when the read model's layout changes (an old one is then ignored and rebuilt).
pub const VIEWS: &[u8; 8] = b"SCVIEW01";

const HEADER: usize = 8 + 8 + 32 + 32;

/// What the node needs besides the engine state, so nothing ever has to scan the whole log.
#[derive(Debug, Default, Clone, Copy, BorshSerialize, BorshDeserialize)]
pub struct NodeMeta {
    /// The highest withdrawal permit id ever issued (permit ids must never repeat).
    pub max_voucher_id: u64,
}

impl NodeMeta {
    pub fn see(&mut self, r: &Record) {
        if let Cmd::LockWithdraw { id, .. } = r.cmd {
            self.max_voucher_id = self.max_voucher_id.max(id);
        }
    }
}

pub fn engine_path(dir: &Path) -> PathBuf {
    dir.join("snapshot.bin")
}

pub fn views_path(dir: &Path) -> PathBuf {
    dir.join("views.bin")
}

pub fn save(path: &Path, magic: &[u8; 8], seq: u64, head: &Hash, body: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    let mut f = File::create(&tmp)?;
    f.write_all(magic)?;
    f.write_all(&seq.to_le_bytes())?;
    f.write_all(head)?;
    f.write_all(&Sha256::digest(body))?;
    f.write_all(body)?;
    f.sync_all()?;
    fs::rename(&tmp, path)?;
    if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
        File::open(dir)?.sync_all()?;
    }
    Ok(())
}

/// The header only: `(seq, head)`, without reading or checking the body.
pub fn peek(path: &Path, magic: &[u8; 8]) -> Option<(u64, Hash)> {
    let mut h = [0u8; 48];
    File::open(path).ok()?.read_exact(&mut h).ok()?;
    if &h[..8] != magic {
        return None;
    }
    Some((u64::from_le_bytes(h[8..16].try_into().ok()?), h[16..48].try_into().ok()?))
}

/// Parse a whole snapshot file's bytes: `(seq, head, body)` if the magic and checksum match.
pub fn parse(bytes: &[u8], magic: &[u8; 8]) -> Option<(u64, Hash, Vec<u8>)> {
    if bytes.len() < HEADER || &bytes[..8] != magic {
        return None;
    }
    let seq = u64::from_le_bytes(bytes[8..16].try_into().ok()?);
    let head: Hash = bytes[16..48].try_into().ok()?;
    let (sum, body) = bytes[48..].split_at(32);
    if Sha256::digest(body).as_slice() != sum {
        return None;
    }
    Some((seq, head, body.to_vec()))
}

pub fn load(path: &Path, magic: &[u8; 8]) -> Option<(u64, Hash, Vec<u8>)> {
    parse(&fs::read(path).ok()?, magic)
}

pub fn save_engine(path: &Path, s: &Sequencer, meta: &NodeMeta) -> std::io::Result<()> {
    let body = borsh::to_vec(&(s, meta))?;
    save(path, ENGINE, s.seq, &s.head, &body)
}

/// The engine snapshot, and its node metadata (`None` for a pre-upgrade snapshot).
pub fn load_engine(path: &Path) -> Option<(Sequencer, Option<NodeMeta>)> {
    let bytes = fs::read(path).ok()?;
    if let Some((seq, head, body)) = parse(&bytes, ENGINE) {
        let (s, meta): (Sequencer, NodeMeta) = borsh::from_slice(&body).ok()?;
        return (s.seq == seq && s.head == head).then_some((s, Some(meta)));
    }
    if bytes.len() >= 40 && &bytes[..8] == ENGINE_V3 {
        let (sum, body) = bytes[8..].split_at(32);
        if Sha256::digest(body).as_slice() == sum {
            return borsh::from_slice(body).ok().map(|s| (s, None));
        }
    }
    None
}

/// Whether the log's record at `seq` has hash `head` (seq 0 is the empty log). Reads only the
/// segment that holds it.
pub fn linked(log: &Path, seq: u64, head: &Hash) -> bool {
    if seq == 0 {
        return true;
    }
    match SegReader::from(log, seq).ok().and_then(|mut r| r.next()) {
        Some(Ok(r)) => r.seq == seq && r.hash == *head,
        _ => false,
    }
}

/// How the state was rebuilt.
pub struct Restored {
    pub seq: Sequencer,
    pub meta: NodeMeta,
    /// The snapshot's sequence number, if one was used.
    pub from: Option<u64>,
    /// Records re-applied (with signatures and hashes checked).
    pub replayed: usize,
}

/// Re-apply records after `s`, checking order, signatures and the hash chain.
pub fn apply_records(s: &mut Sequencer, meta: &mut NodeMeta, recs: impl Iterator<Item = std::io::Result<Record>>) -> anyhow::Result<usize> {
    let mut n = 0;
    for r in recs {
        let r = r?;
        if r.seq <= s.seq {
            continue;
        }
        anyhow::ensure!(r.seq == s.seq + 1, "gap in the log at #{} (have #{})", r.seq, s.seq);
        let (_, mine) = s.submit(r.ts, r.cmd.clone(), r.sig).map_err(|e| anyhow::anyhow!("#{} rejected on replay: {e:?}", r.seq))?;
        anyhow::ensure!(mine.hash == r.hash, "hash mismatch at #{}", r.seq);
        meta.see(&r);
        n += 1;
    }
    Ok(n)
}

/// Rebuild the engine from the latest valid snapshot plus the log after it (streamed, never the
/// whole log in memory), or from the whole log if there is no usable snapshot.
pub fn restore(log: &Path, snap: &Path) -> anyhow::Result<Restored> {
    if let Some((mut s, meta)) = load_engine(snap) {
        if linked(log, s.seq, &s.head) {
            let from = s.seq;
            let mut meta = match meta {
                Some(m) => m,
                // Upgrading from a snapshot without metadata: one scan of the log, never again.
                None => {
                    let mut m = NodeMeta::default();
                    for r in SegReader::from(log, 0)? {
                        m.see(&r?);
                    }
                    m
                }
            };
            let replayed = apply_records(&mut s, &mut meta, SegReader::from(log, from + 1)?)?;
            return Ok(Restored { seq: s, meta, from: Some(from), replayed });
        }
        eprintln!("snapshot: doesn't match the log (ignored); replaying the whole log");
    }
    let reader = SegReader::from(log, 0)?;
    anyhow::ensure!(reader.oldest() <= 1, "the log on disk starts at #{} and there is no usable snapshot: restore from the archive", reader.oldest());
    let (mut s, mut meta) = (Sequencer::new(), NodeMeta::default());
    let replayed = apply_records(&mut s, &mut meta, reader)?;
    Ok(Restored { seq: s, meta, from: None, replayed })
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use score_engine::wal::SegWal;
    use std::sync::atomic::{AtomicU64, Ordering};

    static CASE: AtomicU64 = AtomicU64::new(0);

    /// What the snapshot on disk is, relative to the log.
    #[derive(Debug, Clone)]
    enum Snap {
        /// Taken at record `k` of this log (`k` past the log's end: a snapshot ahead of a lost tail).
        Of(u64),
        /// Taken at `k` on a log that forked from this one at record `at` (≤ k).
        Forked(u64, u64),
        /// Taken at `k`, then one byte at `pos` (mod its length) flipped.
        Corrupt(u64, usize, u8),
        /// No snapshot file at all.
        Missing,
    }

    fn cmd(i: u64, fork: bool) -> Cmd {
        Cmd::SetPaused { paused: i.is_multiple_of(3) ^ fork }
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(96))]
        /// B13: whatever snapshot a crash or a bad disk leaves, a restart ends at exactly the log's head,
        /// and starts from the snapshot only if it is intact and its record is this log's record.
        #[test]
        fn restore_uses_only_a_snapshot_linked_to_the_log(
            n in 1u64..40,
            snap in prop_oneof![
                (0u64..50).prop_map(Snap::Of),
                (1u64..50, 1u64..50).prop_map(|(k, at)| Snap::Forked(k, at)),
                (1u64..50, any::<usize>(), 1u8..=255).prop_map(|(k, p, x)| Snap::Corrupt(k, p, x)),
                Just(Snap::Missing),
            ]
        ) {
            let dir = std::env::temp_dir().join(format!("score-snap-{}-{}", std::process::id(), CASE.fetch_add(1, Ordering::Relaxed)));
            let _ = fs::remove_dir_all(&dir);
            let (log, file) = (dir.join("wal"), dir.join("engine.snap"));
            // The log: n records. Its true state is `truth`.
            let mut truth = Sequencer::new();
            let mut w = SegWal::open(&log, 2_000).unwrap();
            for i in 1..=n {
                let (_, r) = truth.submit(i as i64, cmd(i, false), None).unwrap();
                w.append_batch(&[r]).unwrap();
            }
            drop(w);
            // The snapshot: a sequencer run to k on this log (or a fork of it), saved, maybe damaged.
            let at = |k: u64, fork_at: u64| {
                let mut s = Sequencer::new();
                let mut m = NodeMeta::default();
                for i in 1..=k {
                    let (_, r) = s.submit(i as i64, cmd(i, i == fork_at), None).unwrap();
                    m.see(&r);
                }
                (s, m)
            };
            let usable = match &snap {
                Snap::Of(k) => {
                    let (s, m) = at(*k, 0);
                    save_engine(&file, &s, &m).unwrap();
                    *k <= n
                }
                Snap::Forked(k, f) => {
                    let (k, f) = (*k.max(f), *f);
                    let (s, m) = at(k, f);
                    save_engine(&file, &s, &m).unwrap();
                    false
                }
                Snap::Corrupt(k, pos, x) => {
                    let (s, m) = at(*k, 0);
                    save_engine(&file, &s, &m).unwrap();
                    let mut b = fs::read(&file).unwrap();
                    let p = pos % b.len();
                    b[p] ^= x;
                    fs::write(&file, b).unwrap();
                    false
                }
                Snap::Missing => false,
            };
            let r = restore(&log, &file);
            let _ = fs::remove_dir_all(&dir);
            let r = r.map_err(|e| TestCaseError::fail(format!("restore failed: {e:#}")))?;
            prop_assert_eq!((r.seq.seq, r.seq.head), (truth.seq, truth.head), "restored to the wrong state");
            prop_assert_eq!(r.from.is_some(), usable, "snapshot use: {:?}", r.from);
            if let (Snap::Of(k), true) = (&snap, usable) {
                prop_assert_eq!(r.from, Some(*k));
                prop_assert_eq!(r.replayed as u64, n - k);
            }
        }
    }
}
