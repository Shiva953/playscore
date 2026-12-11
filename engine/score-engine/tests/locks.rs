//! Bug B6: a withdrawal hold's expiry once doubled as its kind (`expiry = i64::MAX` meant "requested"),
//! so a mistaken expiry could let `ReleaseLock` hand back a hold the chain was about to pay. Locks now
//! carry their kind. Property, over random permits, requests, forced requests, payouts and releases at
//! any time: `ReleaseLock` only ever removes a permit hold whose expiry (plus grace) has passed and whose
//! payout can't still be coming; requested and forced holds leave only by being paid or returned.
mod common;

use std::collections::BTreeMap;

use common::*;
use proptest::prelude::*;
use score_engine::*;

#[derive(Debug, Clone)]
enum Op {
    Permit(u16, u64),
    Request(u8),
    Force(u16, u64),
    Release(u8, i64, bool),
    ReleaseForced(u8, i64),
    Paid(u8),
    Unpaid(u8),
}

fn op() -> impl Strategy<Value = Op> {
    prop_oneof![
        3 => (0u16..4, 1u64..300).prop_map(|(u, a)| Op::Permit(u, a * USDC)),
        2 => any::<u8>().prop_map(Op::Request),
        2 => (0u16..4, 1u64..300).prop_map(|(u, a)| Op::Force(u, a * USDC)),
        4 => (any::<u8>(), 0i64..40_000, any::<bool>()).prop_map(|(k, dt, ahead)| Op::Release(k, dt, ahead)),
        2 => (any::<u8>(), 0i64..40_000).prop_map(|(k, dt)| Op::ReleaseForced(k, dt)),
        1 => any::<u8>().prop_map(Op::Paid),
        1 => any::<u8>().prop_map(Op::Unpaid),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]
    #[test]
    fn release_never_frees_a_requested_or_forced_hold(ops in proptest::collection::vec(op(), 1..80)) {
        let mut h = H::new();
        let users: Vec<UserId> = (0..4u16).map(|i| h.user(200 + i)).collect();
        for u in &users {
            h.deposit(1, *u, 5_000 * USDC).unwrap();
        }
        let mut ts = 10i64;
        let mut permits: Vec<u64> = vec![];
        let mut forced = 0u64;
        let mut next_id = 0u64;
        for o in ops {
            ts += 1;
            let before: BTreeMap<u64, Lock> = h.e().locks().map(|(k, v)| (*k, v.clone())).collect();
            let (cmd, at) = match o {
                Op::Permit(u, a) => {
                    next_id += 1;
                    permits.push(next_id);
                    let nonce = h.nonce(&users[u as usize]);
                    (Cmd::LockWithdraw { user: users[u as usize], nonce, amount: a, id: next_id, expiry: ts + 3_600 }, ts)
                }
                Op::Request(k) if !permits.is_empty() => (Cmd::WithdrawRequested { id: permits[k as usize % permits.len()] }, ts),
                Op::Force(u, a) => {
                    let mut data = [0u8; 32];
                    data[..8].copy_from_slice(&a.to_le_bytes());
                    (Cmd::Forced { index: forced + 1, user: users[u as usize], kind: FORCED_WITHDRAW, data }, ts)
                }
                Op::Release(k, dt, ahead) if !permits.is_empty() => {
                    (Cmd::ReleaseLock { id: permits[k as usize % permits.len()], payouts_through: h.e().payouts() + ahead as u64 }, ts + dt)
                }
                Op::ReleaseForced(k, dt) if forced > 0 => (Cmd::ReleaseLock { id: FORCED_ID_BIT | (1 + k as u64 % forced), payouts_through: h.e().payouts() }, ts + dt),
                Op::Paid(k) if !permits.is_empty() => (Cmd::WithdrawPaid { id: permits[k as usize % permits.len()], seq: h.e().payouts() + 1 }, ts),
                Op::Unpaid(k) if forced > 0 => (Cmd::ForcedUnpaid { index: 1 + k as u64 % forced }, ts),
                _ => continue,
            };
            ts = ts.max(at);
            let is_release = matches!(cmd, Cmd::ReleaseLock { .. });
            let released = match &cmd { Cmd::ReleaseLock { id, .. } => Some(*id), _ => None };
            let ok = h.run(ts, cmd.clone()).is_ok();
            if matches!(cmd, Cmd::Forced { .. }) && ok {
                forced += 1;
            }
            h.check();
            if is_release {
                let id = released.unwrap();
                let was = before.get(&id);
                if ok {
                    // Only a permit, only once its expiry and the grace have passed.
                    match was.map(|l| &l.kind) {
                        Some(LockKind::Permit { expiry }) => prop_assert!(ts >= expiry.saturating_add(h.e().params.lock_grace_secs)),
                        other => prop_assert!(false, "released a {:?} hold", other),
                    }
                }
                // Every other hold is untouched by a release.
                for (k, l) in &before {
                    if *k != id || !ok {
                        prop_assert_eq!(h.e().locks().find(|(x, _)| *x == k).map(|(_, v)| v.clone()), Some(l.clone()));
                    }
                }
            }
            // A requested or forced hold never goes back to being a permit.
            for (k, l) in &before {
                if !matches!(l.kind, LockKind::Permit { .. }) {
                    if let Some((_, now)) = h.e().locks().find(|(x, _)| *x == k) {
                        let back_to_permit = matches!(now.kind, LockKind::Permit { .. });
                        prop_assert!(!back_to_permit, "hold {} went back to a permit", k);
                    }
                }
            }
        }
    }
}
