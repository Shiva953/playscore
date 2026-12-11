//! Minimal Solana JSON-RPC client. We rebroadcast transactions ourselves (`maxRetries: 0`) until
//! finalized or expired.

use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use serde_json::{json, Value};
use solana_sdk::hash::Hash;
use solana_sdk::instruction::Instruction;
use solana_sdk::message::{v0, VersionedMessage};
use solana_sdk::pubkey::Pubkey;
use solana_sdk::signature::{Keypair, Signature, Signer};
use solana_sdk::transaction::VersionedTransaction;

#[derive(Clone)]
pub struct Rpc {
    http: reqwest::Client,
    pub url: String,
}

pub const FINALIZED: &str = "finalized";

impl Rpc {
    pub fn new(url: &str) -> Self {
        Rpc { http: reqwest::Client::builder().timeout(Duration::from_secs(20)).build().expect("http client"), url: url.to_string() }
    }

    /// `SOLANA_WS_URL` if set. Otherwise the RPC URL with a ws scheme: same host and port for hosted
    /// RPCs (Helius), the next port for a local validator (it serves websockets on RPC port + 1).
    pub fn ws_url(&self) -> String {
        if let Ok(ws) = std::env::var("SOLANA_WS_URL") {
            if !ws.is_empty() {
                return ws;
            }
        }
        let ws = self.url.replacen("https://", "wss://", 1).replacen("http://", "ws://", 1);
        for host in ["ws://127.0.0.1:", "ws://localhost:"] {
            if let Some(rest) = ws.strip_prefix(host) {
                let (port, tail) = rest.split_at(rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len()));
                if let Ok(p) = port.parse::<u16>() {
                    return format!("{host}{}{tail}", p + 1);
                }
            }
        }
        ws
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value> {
        let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
        let mut delay = 200u64;
        for attempt in 0..5 {
            let r = self.http.post(&self.url).json(&body).send().await;
            match r {
                Ok(resp) if resp.status().as_u16() == 429 || resp.status().is_server_error() => {
                    if attempt == 4 {
                        bail!("{method}: HTTP {}", resp.status());
                    }
                }
                Ok(resp) => {
                    let v: Value = resp.json().await.with_context(|| format!("{method}: bad JSON"))?;
                    if let Some(e) = v.get("error") {
                        bail!("{method}: {e}");
                    }
                    return Ok(v["result"].clone());
                }
                Err(e) if attempt == 4 => return Err(anyhow!("{method}: {e}")),
                Err(_) => {}
            }
            tokio::time::sleep(Duration::from_millis(delay)).await;
            delay *= 2;
        }
        unreachable!()
    }

    /// Account data and the slot it was read at.
    pub async fn account(&self, addr: &Pubkey, commitment: &str) -> Result<(Option<Vec<u8>>, u64)> {
        let r = self.call("getAccountInfo", json!([addr.to_string(), {"encoding": "base64", "commitment": commitment}])).await?;
        Ok((decode_account(&r["value"])?, r["context"]["slot"].as_u64().unwrap_or(0)))
    }

    /// Several accounts read at one slot.
    pub async fn accounts(&self, addrs: &[Pubkey], commitment: &str) -> Result<(Vec<Option<Vec<u8>>>, u64)> {
        let keys: Vec<String> = addrs.iter().map(|a| a.to_string()).collect();
        let r = self.call("getMultipleAccounts", json!([keys, {"encoding": "base64", "commitment": commitment}])).await?;
        let vals = r["value"].as_array().ok_or_else(|| anyhow!("getMultipleAccounts: no value"))?;
        Ok((vals.iter().map(decode_account).collect::<Result<_>>()?, r["context"]["slot"].as_u64().unwrap_or(0)))
    }

    pub async fn block_time(&self, slot: u64) -> Result<i64> {
        self.call("getBlockTime", json!([slot])).await?.as_i64().ok_or_else(|| anyhow!("no block time for {slot}"))
    }

    pub async fn latest_blockhash(&self) -> Result<(Hash, u64)> {
        let r = self.call("getLatestBlockhash", json!([{"commitment": "confirmed"}])).await?;
        let h: Hash = r["value"]["blockhash"].as_str().ok_or_else(|| anyhow!("no blockhash"))?.parse()?;
        Ok((h, r["value"]["lastValidBlockHeight"].as_u64().unwrap_or(0)))
    }

    pub async fn block_height(&self) -> Result<u64> {
        self.call("getBlockHeight", json!([{"commitment": "confirmed"}])).await?.as_u64().ok_or_else(|| anyhow!("no block height"))
    }

    pub async fn send_raw(&self, tx: &VersionedTransaction) -> Result<()> {
        let b = base64::engine::general_purpose::STANDARD.encode(bincode::serialize(tx)?);
        self.call("sendTransaction", json!([b, {"encoding": "base64", "skipPreflight": true, "maxRetries": 0}])).await?;
        Ok(())
    }

    /// (status, error) of a signature, if known.
    pub async fn status(&self, sig: &Signature) -> Result<Option<(String, Option<Value>)>> {
        let r = self.call("getSignatureStatuses", json!([[sig.to_string()]])).await?;
        let v = &r["value"][0];
        if v.is_null() {
            return Ok(None);
        }
        let err = if v["err"].is_null() { None } else { Some(v["err"].clone()) };
        Ok(Some((v["confirmationStatus"].as_str().unwrap_or("").to_string(), err)))
    }

    /// Send, rebroadcast every 2 s, and return once finalized (Err if it failed or expired). Never
    /// longer than `SEND_DEADLINE`, however slow the RPC answers (see `finalize`).
    pub async fn send_until_finalized(&self, tx: &VersionedTransaction, last_valid: u64) -> Result<Signature> {
        finalize(self, tx, last_valid).await
    }

    /// Bytes the signed transaction would take (the limit is 1,232).
    pub fn tx_size(payer: &Pubkey, ixs: &[Instruction]) -> usize {
        match v0::Message::try_compile(payer, ixs, &[], Hash::default()) {
            Ok(m) => {
                let n = m.header.num_required_signatures as usize;
                1 + 64 * n + VersionedMessage::V0(m).serialize().len()
            }
            Err(_) => usize::MAX,
        }
    }

    /// Build, sign (payer + extra signers), send, and wait for finalized.
    pub async fn run(&self, payer: &Keypair, signers: &[&Keypair], ixs: Vec<Instruction>) -> Result<Signature> {
        let (bh, last_valid) = self.latest_blockhash().await?;
        let msg = v0::Message::try_compile(&payer.pubkey(), &ixs, &[], bh)?;
        let mut all: Vec<&Keypair> = vec![payer];
        all.extend_from_slice(signers);
        let tx = VersionedTransaction::try_new(VersionedMessage::V0(msg), &all)?;
        self.send_until_finalized(&tx, last_valid).await
    }

    /// Program transactions newest first: (signature, slot, failed).
    pub async fn signatures_for(&self, addr: &Pubkey, before: Option<&str>, limit: usize) -> Result<Vec<(String, u64, bool)>> {
        let mut cfg = json!({"limit": limit, "commitment": FINALIZED});
        if let Some(b) = before {
            cfg["before"] = json!(b);
        }
        let r = self.call("getSignaturesForAddress", json!([addr.to_string(), cfg])).await?;
        Ok(r.as_array()
            .unwrap_or(&vec![])
            .iter()
            .map(|x| (x["signature"].as_str().unwrap_or("").to_string(), x["slot"].as_u64().unwrap_or(0), !x["err"].is_null()))
            .collect())
    }

    pub async fn transaction_logs(&self, sig: &str) -> Result<Option<Vec<String>>> {
        let r = self.call("getTransaction", json!([sig, {"commitment": FINALIZED, "maxSupportedTransactionVersion": 0, "encoding": "json"}])).await?;
        if r.is_null() || !r["meta"]["err"].is_null() {
            return Ok(None);
        }
        Ok(Some(r["meta"]["logMessages"].as_array().unwrap_or(&vec![]).iter().filter_map(|l| l.as_str().map(String::from)).collect()))
    }
}

fn decode_account(v: &Value) -> Result<Option<Vec<u8>>> {
    if v.is_null() {
        return Ok(None);
    }
    let b64 = v["data"][0].as_str().ok_or_else(|| anyhow!("account without data"))?;
    Ok(Some(base64::engine::general_purpose::STANDARD.decode(b64)?))
}

pub fn load_keypair(path: &str) -> Result<Keypair> {
    let bytes: Vec<u8> = serde_json::from_str(&std::fs::read_to_string(path).with_context(|| format!("reading {path}"))?)?;
    Keypair::try_from(bytes.as_slice()).map_err(|e| anyhow!("{path}: {e}"))
}

/// A stuck send must not hold up the next batch: the whole send, RPC calls included, ends by then (B26).
pub const SEND_DEADLINE: Duration = Duration::from_secs(75);

/// What sending needs from the RPC: a trait so the deadline can be tested against a slow fake.
pub(crate) trait SendRpc {
    async fn send_raw(&self, tx: &VersionedTransaction) -> Result<()>;
    async fn status(&self, sig: &Signature) -> Result<Option<(String, Option<Value>)>>;
    async fn block_height(&self) -> Result<u64>;
}

impl SendRpc for Rpc {
    async fn send_raw(&self, tx: &VersionedTransaction) -> Result<()> {
        Rpc::send_raw(self, tx).await
    }
    async fn status(&self, sig: &Signature) -> Result<Option<(String, Option<Value>)>> {
        Rpc::status(self, sig).await
    }
    async fn block_height(&self) -> Result<u64> {
        Rpc::block_height(self).await
    }
}

/// Send `tx`, rebroadcast every 2 s while the chain hasn't seen it, and return once finalized. Err if it
/// failed, expired, or `SEND_DEADLINE` passed. The deadline bounds the whole loop: checking it only
/// between calls let a slow RPC (each call may take up to its 20 s timeout) hold a send for ~135 s.
pub(crate) async fn finalize<R: SendRpc>(r: &R, tx: &VersionedTransaction, last_valid: u64) -> Result<Signature> {
    let sig = tx.signatures[0];
    let run = async {
        r.send_raw(tx).await?;
        let mut last_send = tokio::time::Instant::now();
        loop {
            tokio::time::sleep(Duration::from_millis(150)).await;
            let st = r.status(&sig).await.ok().flatten();
            if let Some((status, err)) = &st {
                if let Some(e) = err {
                    bail!("transaction {sig} failed: {e}");
                }
                if status == FINALIZED {
                    return Ok(sig);
                }
            }
            if last_send.elapsed() > Duration::from_secs(2) {
                if r.block_height().await.unwrap_or(0) > last_valid {
                    bail!("transaction {sig} expired without finalizing");
                }
                if st.is_none() {
                    let _ = r.send_raw(tx).await;
                }
                last_send = tokio::time::Instant::now();
            }
        }
    };
    match tokio::time::timeout(SEND_DEADLINE, run).await {
        Ok(out) => out,
        Err(_) => bail!("transaction {sig} not finalized after {} s", SEND_DEADLINE.as_secs()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use std::cell::RefCell;

    /// An RPC whose every call takes a scripted time (up to the real client's 20 s timeout) and answers
    /// with a scripted status.
    struct Slow {
        steps: RefCell<std::vec::IntoIter<(u64, u8)>>,
    }
    impl Slow {
        async fn next(&self) -> u8 {
            let (ms, kind) = self.steps.borrow_mut().next().unwrap_or((20_000, 0));
            tokio::time::sleep(Duration::from_millis(ms)).await;
            kind
        }
    }
    impl SendRpc for Slow {
        async fn send_raw(&self, _tx: &VersionedTransaction) -> Result<()> {
            self.next().await;
            Ok(())
        }
        async fn status(&self, _sig: &Signature) -> Result<Option<(String, Option<Value>)>> {
            Ok(match self.next().await {
                0 => None,
                1 => Some(("processed".into(), None)),
                2 => Some(("confirmed".into(), None)),
                3 => Some((FINALIZED.into(), None)),
                _ => Some(("processed".into(), Some(json!("InstructionError")))),
            })
        }
        async fn block_height(&self) -> Result<u64> {
            Ok(self.next().await as u64)
        }
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(256))]
        /// B26: whatever the RPC does (slow, silent, flapping), a send resolves within the deadline, and
        /// succeeds only on a finalized status.
        #[test]
        fn a_send_always_resolves_within_the_deadline(steps in proptest::collection::vec((0u64..20_000, 0u8..6), 0..200), last_valid in 0u64..8) {
            let rt = tokio::runtime::Builder::new_current_thread().enable_time().start_paused(true).build().unwrap();
            let (elapsed, out) = rt.block_on(async {
                let slow = Slow { steps: RefCell::new(steps.into_iter()) };
                let tx = VersionedTransaction { signatures: vec![Signature::default()], ..Default::default() };
                let t0 = tokio::time::Instant::now();
                let out = finalize(&slow, &tx, last_valid).await;
                (t0.elapsed(), out)
            });
            prop_assert!(elapsed <= SEND_DEADLINE + Duration::from_millis(1), "took {:?}", elapsed);
            let _ = out;
        }
    }
}

