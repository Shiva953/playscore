# score backend (`score-node`)

One process (Phase 1, devnet) around the engine library:

| Part | What it does |
|---|---|
| Engine + log | One thread owns the engine; commands are grouped, written to the log with one fsync, then acknowledged |
| API + live updates | `POST /v1/cmd` (user-signed commands), `/v1/withdraw/prepare` + `/v1/withdraw` (permit), `/v1/relay`, `/v1/admin/cmd` (oracle stand-in), `GET /v1/users/:pk`, `/v1/markets/:id`, `/v1/engine`, `/v1/status`, WebSocket `/v1/stream` |
| Permit signer | Signs the withdrawal permit after the engine has put the amount on hold |
| Relayer | Co-signs (as fee payer) only our deposit / withdraw / request-withdrawal transactions, with capped fees, never touching its own account; sends with rebroadcast |
| Chain watcher | `logsSubscribe` at finalized plus catch-up from history; applies deposits and payouts in the program's order; releases expired unused holds from finalized state |
| Batch committer | Every 10 s, and immediately for round results and large withdrawals; posts the engine's fingerprint and exit table, waits for finality, then credits set-aside dividends and settles large withdrawals (with the operator's approval, in the same transaction) |
| Forced requests | The watcher applies each finalized forced request in order and wakes the committer; the committer answers it with `serve_forced` inside the batch transaction when it fits (otherwise right after), paying a forced withdrawal straight to the user's wallet |
| Chain switches | On-chain pause flags and exit mode are mirrored in atomics: withdrawals are refused up front while paused (no hold, no failed transaction); exit mode stops orders, permits, relays and batches |
| Log archiver | Uploads the fsynced log to object storage (Cloudflare R2) as zstd chunks plus the latest snapshots; batches and withdrawals wait for it (see Storage). Never touches Postgres |

## Instant or request

`/v1/withdraw` decides when it puts the amount on hold (returned as `mode`; prepare's is a hint).
It counts the finalized view of the program's exposure cap plus every instant permit we've issued
that the view doesn't show yet. A permit stops counting once the program's payout counter has
passed its payout, or it was used as a request, or it expired unused (+2 minutes). So a view up to
1.5 s old can't make us promise an instant withdrawal the program would refuse, which would leave
the money on hold until the permit expired.

## Storage

Everything lives in the folder of `SCORE_WAL` (`/data/node` in production):

| File | What |
|---|---|
| `wal/<first seq>.seg` | The log, in 64 MB segments (`SCORE_SEGMENT_MB`). Same frames and hash chain as the old single `wal.log`; concatenated in order they are byte-identical to it. A `wal.log` from before is moved in once (a copy stays as `wal.log.pre-segments`) |
| `snapshot.bin` | Engine snapshot (`SCSNAP04`: header with seq + head, then `borsh((Sequencer, NodeMeta))`; `NodeMeta` holds the highest permit id). Written by the follower every 5,000 records, or after a minute once 500 have built up, or hourly |
| `views.bin` | The app read model (`SCVIEW01`), so restarts don't re-index all history. Every 20,000 records, or after 10 minutes once 1,000 have built up, or every 6 hours |
| `archive.json` | How far the archive goes (checked against the bucket listing at start-up, which wins) |

A snapshot is used only if its checksum matches and the log's record at its seq has its head hash;
then only the log after it is re-applied (signatures and hashes checked), streamed from the
segments. Nothing reads the whole log into memory. Production, 2026-12-05: engine restart from the
snapshot in 1.7 s (71k records); views from `views.bin` + tail instead of an 11 s full replay.

**Archive** (`archiver.rs`). Every 10 s, and at once when something waits on it, new fsynced records
go up as `<prefix>wal/<first>-<last>.zst` (zstd, byte-identical frames, ≤ 20,000 records each), and
the snapshots as `<prefix>snap/{engine,views}.bin.zst` once the log they cover is archived. Two
things wait for it, so that whatever Solana references can always be rebuilt:

- the batch committer, before `commit_batch` (the cut must be archived; fetched alongside its RPC reads);
- the relayer, before sending a withdrawal (every logged hold must be archived; the upload starts
  when the hold is logged, while the user signs). After a restart, that means the whole restored log.

An upload that lands without `archive.json` recording it (a crash in between) isn't sent again:
start-up takes the archive's end from the bucket listing, and a failed upload is retried with the
same records under the same key. Overlapping chunks, should any exist, hold the same records, so
restore and `verify-archive` read the one that reaches furthest and skip the rest; only a gap fails.

`ARCHIVE_GATE=soft` (default) waits at most `ARCHIVE_GATE_MS` (2,000) and goes on, and doesn't wait
at all while uploads are failing; `strict` (mainnet) never goes on without the archive. Old local
segments are removed only when archived, older than every local and archived snapshot, and the log
folder is over `WAL_DISK_BUDGET_MB` (2,048).

**Restore.** A node with no log at all pulls the latest snapshots and the log after them from the
archive, then starts normally. A node whose log is behind the archive refuses to start (move the
local folder away to restore). `score-node verify-archive` downloads the whole archive, replays it
from #1 with every signature and hash checked, and prints the last seq and head hash.

Config: `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (or `S3_ENDPOINT` +
`S3_REGION` for any S3), `ARCHIVE_PREFIX` (default `score/`); or `ARCHIVE_DIR` for a local folder
(tests, the e2e). Unset: archiving is off and nothing waits.

**Batch fingerprint.** The state and exit roots hash the whole state (most of a second at production
size), so the committer computes them on the follower's copy of the engine at a cut that includes
everything logged so far, not on the engine thread. It falls back to the engine only if the copy
can't answer within 8 s. `/v1/engine` reports the last committed fingerprint (`stateRoot`,
`stateRootAt`) instead of hashing on request.

**Permit ids** come from `/v1/withdraw/prepare` (pass `user` to bind the id to that wallet) and
`/v1/withdraw` accepts each one once; a made-up, reused or someone else's id gets 409 "prepare again".

**Postgres** (Neon) holds only `users` and `rounds`, written by the oracle through its outbox
(`services/oracle/db.ts`, `schema.sql`); score-node never connects to it.

## Engine log (`SCORE_ENGINE_LOG=1`)

The same follower prints one plain-language line per command, e.g.:

```
engine │ #2066 ICO BUY 5Z8g…adZ P14: $89.84 → 225,000 tokens (fee $1.11 → treasury) · curve price $0.000390→$0.000403 · raised $88.73 of $25,000 · 76 µs
engine │      ★ P14 GRADUATED: pool opens at $0.010960 with $17,560.64 + 1,594,402 tokens (70% of the raise, locked forever) · dividend vault +$5,000.00 · treasury +$2,511.63
engine │ #2117 SELL 5Z8g…adZ P14: 23,224 tokens → $247.35 · sell tax $13.02 (5.00% after 0.0 days held: 90% vault, 10% treasury) · routed: pool 23,224 tokens / order book 0 · price $0.011287→$0.011192
engine │ #2152 ROUND 13 RESULT: $300.00 for P14 → $300.00 set aside from the vault for 41 holders · credited only once the batch moving it into custody is final
```

It never touches the trading path, and it checks every record's hash against the engine's (a
live proof replay is exact). Off by default; the e2e turns it on (`SCORE_ENGINE_LOG=0` hides it).
`bun run latency:api [0|1] [cycles]` measures API latency with it off or on: three A/B pairs of
1,000 commands on 2026-11-06 gave a median of 3.1 ms either way, and p95 4.1–4.9 ms on vs 4.9–5.1 ms off.

## Run

```bash
bun run devnet:setup      # once: devnet keys in .devnet/, test USDC mint, program initialized
bun run node              # build + start on http://127.0.0.1:8787
bun run e2e:backend       # full end-to-end test on devnet (starts and kills the node itself)
```

Config: `NEXT_PUBLIC_SOLANA_RPC_DEVNET` (or `DEVNET_RPC`) = a Helius devnet URL, `SCORE_PORT`,
`SCORE_WAL`, the archive settings above; read from the environment or `.env.local` / `.env`. Keys
and the log live in `.devnet/` (gitignored).

## End-to-end test (`scripts/backend-e2e.ts`)

45 users with USDC and no SOL, acting only through the API and the relayer: deposits, ICO until
graduation, pool trades, limit orders, cancels, liquidity, a kill -9 + restart (with deposits made
while down), a dividend round, instant and over-the-cap withdrawals, a malicious relay attempt,
then reconciliation of the on-chain fingerprint, counters and every USDC against the engine, and
a rebuild of the whole ledger from the archive alone (`.devnet/archive` unless R2 is configured).
Last run (2026-11-06, laptop → Helius devnet): 13/13 checks passed (then with a Neon copy of the
log, since replaced by the archive check). The run prints every server event live (credits,
payouts, batches with Explorer links, refusals) and Explorer links for sample transactions; the
full server log goes to `.devnet/node/last-run.log`.

| Action | Median |
|---|---|
| Deposit: click → spendable | 1.4 s |
| Order (ICO buy, pool buy/sell, limit, cancel, liquidity, claim), client round trip incl. signing and disk save | 4 ms |
| Withdrawal: click → USDC in wallet | 1.7 s |
| Large withdrawal (over the cap): click → wallet | 3.2–3.9 s |
| Forced withdrawal (posted on Solana by the user): post → wallet | 3.7 s |
| Dividend: round result → claimable | 1.6–2.3 s |
| Restart: process start → serving | 0.8–1.1 s (log replay 10 ms from a snapshot) |
