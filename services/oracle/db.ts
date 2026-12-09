/* eslint-disable @typescript-eslint/no-explicit-any -- Neon HTTP responses and errors are untyped JSON */
// Neon writer for the oracle: users and settled rounds. Rows go into the outbox in state.json first
// (fsynced: that is the acknowledgement), and are flushed to Neon in one burst every few hours, or
// sooner once enough pile up. Each flush is plain HTTPS requests (Neon's SQL-over-HTTP endpoint),
// so no connection stays open and the database sleeps between flushes. No request ever waits on it.
import { readFileSync } from "node:fs";
import type { Store } from "./state";

export type OutboxRow =
  | {
      kind: "user";
      did: string;
      /** Hex of the 32-byte wallet, only if Privy says this user owns it. */
      pubkey: string | null;
      status: 0 | 1 | 2;
      country: string | null;
      termsVersion: number | null;
      /** ms */
      termsAt: number | null;
      loginAt: number;
    }
  | {
      kind: "round";
      round: number;
      roundKind: 0 | 1;
      windowLabel: string;
      settledAt: number;
      pool: string;
      bps: number;
      resultSeq: number | null;
      boards: unknown;
    };

const URL_ = process.env.DATABASE_URL || "";
const EVERY_MS = Number(process.env.NEON_FLUSH_MS || 3 * 3600_000);
const SOON_AT = 50;
const log = (...a: unknown[]) => console.log("oracle: neon:", ...a);
const warn = (...a: unknown[]) => console.error("oracle: neon:", ...a);

export const neonConfigured = (): boolean => !!URL_;

async function sql(query: string, params: unknown[] = []): Promise<any[]> {
  const host = new URL(URL_.replace(/^postgres(ql)?:/, "https:")).hostname;
  const r = await fetch(`https://${host}/sql`, {
    method: "POST",
    headers: { "content-type": "application/json", "neon-connection-string": URL_ },
    body: JSON.stringify({ query, params }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await r.json().catch(() => ({}))) as { rows?: any[]; message?: string; code?: string };
  if (!r.ok) throw Object.assign(new Error(body.message || `HTTP ${r.status}`), { code: body.code });
  return body.rows ?? [];
}

let migrated = false;
async function migrate(): Promise<void> {
  if (migrated) return;
  const text = readFileSync(new URL("./schema.sql", import.meta.url), "utf8").replace(/--.*$/gm, "");
  for (const stmt of text.split(";").map((s) => s.trim()).filter(Boolean)) await sql(stmt);
  migrated = true;
}

const ts = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());

const UPSERT_USER = `
insert into users (privy_did, pubkey, status, country, terms_version, terms_at, last_login_at)
values ($1, decode($2, 'hex'), $3, $4, $5, $6, $7)
on conflict (privy_did) do update set
  pubkey        = coalesce(excluded.pubkey, users.pubkey),
  status        = greatest(users.status, excluded.status),
  country       = coalesce(excluded.country, users.country),
  terms_version = greatest(users.terms_version, excluded.terms_version),
  terms_at      = coalesce(users.terms_at, excluded.terms_at),
  last_login_at = greatest(users.last_login_at, excluded.last_login_at)`;

const INSERT_ROUND = `
insert into rounds (round, kind, window_label, settled_at, pool, bps, result_seq, boards)
values ($1, $2, $3, $4, $5, $6, $7, $8)
on conflict (round) do nothing`;

/** The SQL parameters for a row, coerced to the column types in schema.sql (integers stay integers). */
export function rowParams(row: OutboxRow): unknown[] {
  if (row.kind === "user") return [row.did, row.pubkey, row.status, row.country, row.termsVersion, ts(row.termsAt), ts(row.loginAt)];
  // `bps` comes from float maths (100 × 1.1 = 110.00000000000001) and the column is integer.
  return [Math.trunc(row.round), row.roundKind, row.windowLabel, ts(row.settledAt), String(Math.round(Number(row.pool))), Math.round(row.bps), row.resultSeq == null ? null : Math.trunc(row.resultSeq), JSON.stringify(row.boards)];
}

async function write(row: OutboxRow): Promise<void> {
  const args = rowParams(row);
  if (row.kind === "user") {
    try {
      await sql(UPSERT_USER, args);
    } catch (e: any) {
      // The wallet already belongs to another login: keep the user, leave the wallet off.
      if (e.code !== "23505" || row.pubkey == null) throw e;
      log(`wallet ${row.pubkey.slice(0, 8)}… is already another user's; saved ${row.did} without it`);
      await sql(UPSERT_USER, [row.did, null, ...args.slice(2)]);
    }
  } else {
    await sql(INSERT_ROUND, args);
  }
}

/** Postgres error classes that mean "this row can never be written" (bad data), not "try later". */
const POISON = /^(22|23|42)/;
const MAX_TRIES = 3;

let flushing = false;
let lastFlush = 0;
export const neonStatus = { configured: neonConfigured(), lastFlushAt: 0, written: 0, lastError: null as string | null };

/** Write every outbox row to Neon, removing each once it's stored. Safe to call any time. */
export async function flush(store: Store): Promise<void> {
  if (!neonConfigured() || flushing || store.state.outbox.length === 0) return;
  flushing = true;
  lastFlush = Date.now();
  try {
    await migrate();
    while (store.state.outbox.length) {
      const row = store.state.outbox[0]!;
      try {
        await write(row);
      } catch (e: any) {
        // A row the database refuses for its content would block every row behind it forever:
        // after a few tries it moves to the dead-letter list (kept in state.json, shown in /v1/health).
        if (!POISON.test(String(e.code ?? ""))) throw e;
        const tries = (store.state.outboxTries = (store.state.outboxTries ?? 0) + 1);
        if (tries < MAX_TRIES) throw e;
        store.state.outboxDead.push({ row, error: e.message ?? String(e), at: Date.now() });
        warn(`row moved to the dead-letter list after ${tries} tries: ${e.message}`);
      }
      store.state.outbox.shift();
      store.state.outboxTries = 0;
      store.touch();
      neonStatus.written++;
    }
    neonStatus.lastFlushAt = Date.now();
    neonStatus.lastError = null;
  } catch (e: any) {
    neonStatus.lastError = e.message ?? String(e);
    warn(`flush failed (kept for the next one): ${neonStatus.lastError}`);
  } finally {
    store.flushNow();
    flushing = false;
  }
}

/** Flush every few hours, or soon after enough rows pile up. */
export function startFlusher(store: Store): void {
  if (!neonConfigured()) {
    log("DATABASE_URL not set: users and rounds stay in the outbox");
    return;
  }
  setInterval(() => {
    const n = store.state.outbox.length;
    if (n > 0 && (n >= SOON_AT || Date.now() - lastFlush >= EVERY_MS)) void flush(store);
  }, 60_000).unref?.();
}
