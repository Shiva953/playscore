//! The storage life cycle on a real log (`deploy/seed`: signed trades, deposits, withdrawals, and a
//! pre-upgrade snapshot): single file → segments, restart from snapshots, archive, then a machine
//! with an empty disk restores from the archive and arrives at the same head hash.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use score_engine::wal::{segments, FileWal};
use score_engine::Cmd;

use crate::archiver::{self, Archive};
use crate::core::{Core, Paths};
use crate::snapshot::{self, NodeMeta};

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("score-storage-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn seed() -> Option<PathBuf> {
    let p = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../deploy/seed");
    p.join("wal.log").exists().then_some(p)
}

async fn until(what: &str, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while !f() {
        assert!(t.elapsed() < Duration::from_secs(60), "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn views_ready(v: &crate::views::Shared) -> u64 {
    until("views", || v.read().unwrap().ready).await;
    v.read().unwrap().seq
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn log_snapshots_archive_and_restore_on_a_real_log() {
    let Some(seed) = seed() else {
        eprintln!("deploy/seed/wal.log missing: skipped");
        return;
    };
    let a = tmp("a");
    std::fs::copy(seed.join("wal.log"), a.join("wal.log")).unwrap();
    std::fs::copy(seed.join("snapshot.bin"), a.join("snapshot.bin")).unwrap();
    let all = FileWal::read_all(&a.join("wal.log")).unwrap();
    let n = all.len() as u64;
    let max_voucher = all.iter().filter_map(|r| if let Cmd::LockWithdraw { id, .. } = r.cmd { Some(id) } else { None }).max().unwrap_or(0);
    let head = all.last().unwrap().hash;
    let wal = a.join("wal.log");
    let paths = Paths::from_wal(&wal);

    // 1. First start: the single file moves into segments unchanged; the old snapshot is used and
    //    the voucher counter comes from one scan.
    let (core, rec) = Core::start(&paths, &wal).unwrap();
    assert_eq!(rec.records as u64, n);
    assert_eq!(rec.head, head);
    assert_eq!(rec.max_voucher_id, max_voucher);
    assert!(!wal.exists() && a.join("wal.log.pre-segments").exists());
    assert_eq!(segments(&paths.log).unwrap().len(), 1);

    // 2. The read model builds once from the whole log and writes views.bin.
    let (views, _) = crate::views::spawn(paths.clone(), core.records.subscribe());
    assert_eq!(views_ready(&views).await, n);
    until("views.bin", || snapshot::peek(&paths.views_snap(), snapshot::VIEWS).is_some_and(|s| s.0 == n)).await;

    // 3. A new-format engine snapshot (what the follower writes).
    core.read(move |s| snapshot::save_engine(&crate::snapshot::engine_path(&s_dir(&wal)), s, &NodeMeta { max_voucher_id: max_voucher }).unwrap()).await;
    assert_eq!(snapshot::peek(&paths.engine_snap(), snapshot::ENGINE).unwrap(), (n, head));

    // 4. Archive everything, snapshots included.
    let arch = tmp("archive");
    let archive = Archive::in_dir(&arch);
    archiver::spawn(archive.clone(), core.clone(), paths.clone());
    assert!(archive.wait(n).await);
    until("snapshots archived", || {
        let s = archive.status();
        s.engine_snap == n && s.views_snap == n
    })
    .await;
    assert_eq!(archive.status().archived_seq, n);

    // 5. Keep trading: new records are archived when something waits for them.
    for _ in 0..3 {
        core.submit(Cmd::SetPaused { paused: false }, None).await.unwrap();
    }
    let now = core.read(|s| (s.seq, s.head)).await;
    assert_eq!(now.0, n + 3);
    assert!(archive.wait(now.0).await);
    until("views follow", || views.read().unwrap().seq == now.0).await;

    // 5b. The batch fingerprint, computed on the follower's copy, is the engine's own, and a
    //     read waits until the copy has caught up to what it asks for.
    let follower = crate::engine_log::spawn(paths.clone(), core.records.subscribe(), false);
    let root = |s: &score_engine::wal::Sequencer| (s.seq, score_engine::state_root::state_root(&s.engine), score_engine::exit::exit_root(&s.engine).unwrap());
    let from_copy = follower.read(now.0, Duration::from_secs(30), root).await.expect("follower answers");
    assert_eq!(from_copy, core.read(root).await);
    core.submit(Cmd::SetPaused { paused: false }, None).await.unwrap();
    assert_eq!(follower.read(now.0 + 1, Duration::from_secs(30), root).await.expect("follower answers").0, now.0 + 1);
    let now = core.read(|s| (s.seq, s.head)).await;
    assert!(archive.wait(now.0).await);

    // 6. The read model restarts from views.bin plus only the tail.
    let t = Instant::now();
    let (again, _) = crate::views::spawn(paths.clone(), core.records.subscribe());
    assert_eq!(views_ready(&again).await, now.0);
    let quick = t.elapsed();
    {
        let (x, y) = (views.read().unwrap(), again.read().unwrap());
        assert_eq!(x.head, y.head);
        assert_eq!(score_engine::state_root::state_root(&x.engine), score_engine::state_root::state_root(&y.engine));
        assert_eq!((x.tape.len(), x.users.len(), x.markets.len(), x.fees, x.paid_out), (y.tape.len(), y.users.len(), y.markets.len(), y.fees, y.paid_out));
    }

    // 7. The engine restarts from the new snapshot (or the follower's later one) plus the tail.
    let r = snapshot::restore(&paths.log, &paths.engine_snap()).unwrap();
    let from = r.from.expect("from a snapshot");
    assert!(from >= n && r.replayed as u64 == now.0 - from);
    assert_eq!((r.seq.head, r.meta.max_voucher_id), (now.1, max_voucher));

    // 8. Disk lost: a machine with nothing restores from the archive and gets the same head.
    let b = tmp("b");
    let wal_b = b.join("wal.log");
    let paths_b = Paths::from_wal(&wal_b);
    let archive_b = Archive::in_dir(&arch);
    assert!(archiver::restore_if_empty(&archive_b, &paths_b, &wal_b).await.unwrap());
    let (core_b, rec_b) = Core::start(&paths_b, &wal_b).unwrap();
    assert_eq!((rec_b.records as u64, rec_b.head, rec_b.snapshot, rec_b.max_voucher_id), (now.0, now.1, Some(n), max_voucher));
    let (views_b, _) = crate::views::spawn(paths_b.clone(), core_b.records.subscribe());
    assert_eq!(views_ready(&views_b).await, now.0);
    // Only the log after the snapshots came down, not the whole history.
    let first = segments(&paths_b.log).unwrap()[0].first;
    assert!(first > 1 && first <= n, "restored from #{first}");
    // A second restore does nothing: the disk isn't empty any more.
    assert!(!archiver::restore_if_empty(&archive_b, &paths_b, &wal_b).await.unwrap());

    // A disk that is behind the archive refuses to start; one that has it all is fine.
    assert!(archiver::check_not_behind(&archive, n).await.is_err());
    assert!(archiver::check_not_behind(&archive, now.0).await.is_ok());

    // 9. The whole archive replays from #1 to the same head (the restore drill).
    let v = archive.verify().await.unwrap();
    assert_eq!((v.seq.seq, v.seq.head, v.meta.max_voucher_id), (now.0, now.1, max_voucher));
    eprintln!("storage test: {n} records; views restart from snapshot in {} ms; archive {} chunks, {:.1} MB raw", quick.as_millis(), v.chunks, v.bytes as f64 / 1e6);
}

fn s_dir(wal: &Path) -> PathBuf {
    wal.parent().unwrap().to_path_buf()
}
