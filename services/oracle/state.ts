// Oracle state: everything the engine doesn't hold (player id map, launch schedule, the open rounds
// with their fixtures and match data, the latest round results with their boards, form, faucet use) plus the outbox
// of rows on their way to Neon. Saved as JSON (temp file + fsync + rename) so a restart resumes the
// same round where it left off. `flushNow()` is the
// acknowledgement point: whatever it saved survives a crash.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { OutboxRow } from "./db";
import type { FormEntry, MatchPlan, SimState } from "@score/core";
import type { BoardView, MatchEventView, RoundPhase } from "@/lib/protocol/types";
import type { Round } from "./rounds";

/** A simulated round (before real match data). Only read once, at the cutover (main.ts retireSimRound). */
export interface RoundRuntime {
  round: number;
  phase: RoundPhase;
  phaseStartedAt: number;
  phaseEndsAt: number;
  kickoffAt: number;
  liveEndsAt: number;
  settleAt: number;
  seed: number;
  /** PublishCalendar accepted for this round. */
  published: boolean;
  /** Snapshot accepted: the players bonded at kickoff (registry ids). */
  bondedAtKickoff: string[] | null;
  plan: MatchPlan | null;
  sim: SimState | null;
  liveProgress: number;
  events: MatchEventView[];
  resultSent: boolean;
  /**
   * The result, worked out once and saved before RoundResult is sent, so a crash in between
   * re-sends exactly the same payouts (computed → sent → recorded).
   */
  pending?: { payouts: [number, string][]; result: OracleResult } | null;
}

export interface OracleResult {
  round: number;
  windowLabel: string;
  kind: "league" | "ucl";
  settledAt: number;
  pool: number;
  bps: number;
  effectiveRate: number;
  boards: BoardView[];
  /** Registry id → USDC paid to that player's holders. */
  payouts: Record<string, number>;
  perPlayer: Record<string, { points: number; display: number; bestRank: number | null }>;
}

export interface OracleState {
  version: 1;
  /** Registry id → engine player id. Assigned once, never reused. */
  ids: Record<string, number>;
  nextId: number;
  /** Registry id → launch time (ms) for players not listed yet. */
  schedule: Record<string, number>;
  listedAt: Record<string, number>;
  /** The last simulated round, until the cutover settles or drops it. */
  round: RoundRuntime | null;
  /** Real-data rounds not yet settled, oldest first (rounds.ts). */
  rounds: Round[];
  results: OracleResult[];
  form: Record<string, FormEntry[]>;
  payHistory: number[];
  prevBps: number | null;
  /** Faucet use per Privy user (or address in open mode). */
  faucet: Record<string, { total: number; times: number[] }>;
  /** Users and settled rounds not yet written to Neon (see db.ts). */
  outbox: OutboxRow[];
  /** Failed attempts at the head row of the outbox. */
  outboxTries: number;
  /** Rows Neon refused for their content, with the error: never retried automatically. */
  outboxDead: { row: OutboxRow; error: string; at: number }[];
}

/** The pre-Neon sign-in record (`profiles`), moved into the outbox once on load. */
type LegacyProfile = { country: string; acceptedTerms: boolean; address: string; at: number };

export function emptyState(): OracleState {
  return { version: 1, ids: {}, nextId: 1001, schedule: {}, listedAt: {}, round: null, rounds: [], results: [], form: {}, payHistory: [], prevBps: null, faucet: {}, outbox: [], outboxTries: 0, outboxDead: [] };
}

function load(path: string): OracleState {
  if (!existsSync(path)) return emptyState();
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<OracleState> & { profiles?: Record<string, LegacyProfile> };
  const { profiles, ...rest } = raw;
  const st: OracleState = { ...emptyState(), ...rest };
  // Their addresses came from the client unchecked, so they go over without a wallet; the next
  // sign-in fills it in from Privy.
  for (const [did, p] of Object.entries(profiles ?? {})) {
    st.outbox.push({ kind: "user", did, pubkey: null, status: p.acceptedTerms && p.country ? 1 : 0, country: p.country ? p.country.slice(0, 2).toUpperCase() : null, termsVersion: p.acceptedTerms ? 1 : null, termsAt: p.acceptedTerms ? p.at : null, loginAt: p.at });
  }
  return st;
}

export class Store {
  state: OracleState;
  private dirty = false;
  constructor(readonly path: string) {
    this.state = load(path);
    this.dirty = true; // writes the current format once (e.g. after moving old profiles)
    mkdirSync(dirname(path), { recursive: true });
    setInterval(() => this.flush(), 1_000).unref?.();
  }
  touch(): void {
    this.dirty = true;
  }
  flush(): void {
    if (!this.dirty) return;
    this.flushNow();
  }
  /** Save now and fsync: once this returns, the state survives a crash. */
  flushNow(): void {
    this.dirty = false;
    const tmp = `${this.path}.tmp`;
    const fd = openSync(tmp, "w");
    try {
      writeSync(fd, JSON.stringify(this.state));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.path);
    const dir = openSync(dirname(this.path), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  }
}
