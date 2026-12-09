//! Bug B25 (I1, Dec 2026): the oracle sent `Snapshot` ~1.2 s after the lock (or much later after a
//! restart), and trades sequenced in between counted for the round. With `due_snapshot` called
//! before every command, the snapshot must equal the balances at the lock, whatever arrives around it.
mod common;

use common::*;
use proptest::prelude::*;
use score_engine::state_root::state_root;
use score_engine::*;

const P: PlayerId = 7;
const LOCK: i64 = 50_000;

proptest! {
    #![proptest_config(ProptestConfig::with_cases(96))]
    #[test]
    fn snapshot_is_the_balance_at_the_lock(ops in proptest::collection::vec((0u16..6, 1u64..400, any::<bool>(), 0i64..4_000), 1..60), oracle_delay in 0i64..3_000) {
        let mut h = H::new();
        let first = h.graduate(1, P, 9_000);
        let users: Vec<UserId> = (0..6u16).map(|i| h.user(100 + i)).collect();
        for u in &users {
            h.deposit(2, *u, 10_000 * USDC).unwrap();
        }
        h.run(3, Cmd::PublishCalendar { round: 1, lock_ts: LOCK }).unwrap();
        // Times spread around the lock; sorted because the sequencer refuses time going backwards.
        let mut ops = ops;
        ops.sort_by_key(|o| o.3);
        let mut at_lock: Option<Vec<(UserId, u64)>> = None;
        let mut oracle_sent = false;
        let all: Vec<UserId> = h.e().holdings().map(|((u, _), _)| *u).chain(users.iter().copied()).collect();
        let balances = |h: &H| -> Vec<(UserId, u64)> {
            let mut v: Vec<(UserId, u64)> = all.iter().map(|u| { let x = h.e().holding(u, P); (*u, x.amount + x.locked) }).filter(|(_, a)| *a > 0).collect();
            v.sort(); v.dedup(); v
        };
        for (k, amt, buy, t) in ops {
            let ts = LOCK - 2_000 + t;
            if at_lock.is_none() && ts >= LOCK {
                at_lock = Some(balances(&h));
            }
            // What the node does before every command.
            if let Some(rec) = h.s.due_snapshot(ts) { h.recs.push(rec); }
            // The oracle's own Snapshot, late: a no-op once the sequencer has taken it.
            if !oracle_sent && ts >= LOCK + oracle_delay {
                oracle_sent = true;
                let _ = h.run(ts, Cmd::Snapshot { round: 1 });
            }
            let u = users[k as usize];
            let _ = if buy { h.buy(ts, u, P, amt * USDC) } else { let half = h.e().holding(&u, P).amount / 2; h.sell(ts, u, P, half) };
        }
        let Some(want) = at_lock else { return Ok(()); }; // nothing reached the lock
        prop_assert_eq!(h.e().rounds().0, 1, "snapshot must have been taken");
        let snap = h.e().kickoff_snapshot(1, P).expect("snapshot for the player");
        let mut got: Vec<(UserId, u64)> = snap.holders.iter().map(|(u, a)| (*u, *a)).filter(|(u, _)| all.contains(u)).collect();
        got.sort();
        prop_assert_eq!(got, want);
        let _ = first;
        // Replay reproduces the same state (the inserted record is in the log).
        let r = wal::Sequencer::replay(&h.recs).map_err(TestCaseError::fail)?;
        prop_assert_eq!(state_root(&r.engine), state_root(h.e()));
    }
}

#[test]
fn nothing_due_before_the_lock_or_without_a_calendar() {
    let mut h = H::new();
    assert_eq!(h.e().snapshot_due(i64::MAX), None);
    h.run(1, Cmd::PublishCalendar { round: 1, lock_ts: 100 }).unwrap();
    assert_eq!(h.e().snapshot_due(99), None);
    assert_eq!(h.e().snapshot_due(100), Some(1));
    assert!(h.s.due_snapshot(100).is_some());
    assert_eq!(h.e().snapshot_due(1_000), None, "round 2 has no calendar yet");
}
