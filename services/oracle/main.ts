/* eslint-disable @typescript-eslint/no-explicit-any -- untyped JSON from score-node / the oracle, shaped at the point of use */
// score oracle (devnet): lists the client's players on a schedule, runs matchday rounds on real match
// data against the engine (calendar → kickoff snapshot → live match data → freeze → RoundResult), and
// serves the matchday read model and the devnet faucet to the app.
//
// Match data: ESPN's public feed (feed/espn.ts), one round per real weekend or midweek block. Local
// runs and the app e2e replay recorded real matches on a fast clock instead (ORACLE_FEED=replay).
//
//   bun services/oracle/main.ts        (needs score-node running; see `bun run stack`)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import {
  COEFFICIENTS,
  PLAYERS,
  PLAYERS_BY_ID,
  allocateRoundPool,
  buildBoards,
  buildSeed,
  dayLabel,
  displayScore,
  launchSlots,
  pushPayHistory,
  scorePoints,
  sizeRoundPool,
  windowForRound,
  type PlayerProfile,
  type RankEntry,
  type RoundAllocation,
  type WindowKind,
} from "@score/core";
import { getAddressEncoder, type Address } from "@solana/kit";
import type { ServerWebSocket } from "bun";
import { diffView, type PatchableView } from "@/lib/protocol/live-patch";
import { eventLabel } from "@/lib/protocol/mock/helpers";
import type { BoardView, LiveScoreView, MatchEventView, RoundState } from "@/lib/protocol/types";
import { NodeApi } from "@/lib/score-api/node";
import { neonStatus, startFlusher } from "./db";
import { clubName, espnSource, feedStats, teamOf } from "./feed/espn";
import { replaySource } from "./feed/replay";
import { DONE, type Fixture, type Source } from "./feed/types";
import { mintTo } from "./faucet";
import { settleUse, takeUse } from "./faucet-ledger";
import { privyConfigured, solanaWallets, verifyAccessToken } from "./privy";
import { settleRound, type SettleDeps } from "./settle";
import { RoundMachine, feedPoints, phaseOf, settlementEntries, totals, type Round } from "./rounds";
import { Store, type OracleResult } from "./state";

const NODE_URL = process.env.SCORE_NODE_URL || "http://127.0.0.1:8787";
const PORT = Number(process.env.ORACLE_PORT || 8788);
const FEED = process.env.ORACLE_FEED === "replay" ? "replay" : "espn";
const OPEN_S = Number(process.env.ORACLE_OPEN_S || 480);
const LIVE_S = Number(process.env.ORACLE_LIVE_S || 300);
/** After the last full time, how long until the stats are final: 12 h for ESPN, seconds for a replay. */
const FREEZE_S = Number(process.env.ORACLE_FREEZE_S || (FEED === "espn" ? 12 * 3600 : 40));
const INITIAL_LISTED = Number(process.env.ORACLE_INITIAL_LISTED || 32);
const FAUCET_USDC = 1_000;
const FAUCET_MAX_PER_DAY = Number(process.env.ORACLE_FAUCET_PER_DAY || 5);
const OPEN_FAUCET = process.env.ORACLE_OPEN_FAUCET === "1" || !privyConfigured();
/** The operator (admin token) may use the faucet and sign-in for a test wallet with no Privy login: the app e2e on devnet. */
const isOperator = (req: Request) => req.headers.get("x-admin-token") === ADMIN;
const ADMIN = readFileSync(".devnet/admin-token", "utf8").trim();
/** A real match lasts about this long from kickoff to full time (stoppage and half time included). */
const MATCH_MS = 115 * 60_000;

const node = new NodeApi(NODE_URL);
const STATE_PATH = process.env.ORACLE_STATE || ".devnet/oracle/state.json";
const store = new Store(STATE_PATH);
const S = store.state;
// Routine lines go to stdout; failures to stderr (Railway shows stderr in red).
const log = (...a: unknown[]) => console.log("oracle:", ...a);
const warn = (...a: unknown[]) => console.error("oracle:", ...a);

// ------------------------------------------------------------------ one oracle at a time (I16)

/**
 * Two oracles on one state file would each publish and settle rounds. The lock is a heartbeat file
 * next to the state: a live one from another process makes this one wait until it goes stale.
 */
async function takeLock(): Promise<void> {
  const path = `${STATE_PATH}.lock`;
  const me = { host: hostname(), pid: process.pid };
  for (let waited = 0; ; waited++) {
    let other: { host: string; pid: number; at: number } | null = null;
    try {
      other = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
    } catch {
      other = null;
    }
    const mine = other && other.host === me.host && other.pid === me.pid;
    if (!other || mine || Date.now() - other.at > 20_000) break;
    if (waited % 10 === 0) warn(`another oracle (${other.host}:${other.pid}) holds ${path}; waiting for it to stop`);
    await new Promise((ok) => setTimeout(ok, 1_000));
  }
  const beat = () => writeFileSync(path, JSON.stringify({ ...me, at: Date.now() }));
  beat();
  setInterval(beat, 5_000).unref?.();
}

// ------------------------------------------------------------------ engine view

interface MarketRow {
  player: number;
  state: "launching" | "bonded";
  px: number;
  raised: number;
  sold: number;
}
let markets = new Map<number, MarketRow>();
let vaultUsd = 0;
let engineRounds = { lastSnapshot: 0, lastResult: 0 };
const byEngine = new Map<number, string>();

function assignIds(): void {
  for (const p of PLAYERS) {
    if (S.ids[p.id] === undefined) S.ids[p.id] = S.nextId++;
  }
  for (const [id, n] of Object.entries(S.ids)) byEngine.set(n, id);
  store.touch();
}

let refreshing: Promise<void> | null = null;
/** Markets, vault and round counters from the node. Concurrent callers share one read. */
function refreshEngine(): Promise<void> {
  refreshing ??= (async () => {
    try {
      const [m, st] = await Promise.all([node.get<{ markets: MarketRow[] }>("/v1/view/markets"), node.get<any>("/v1/view/stats")]);
      markets = new Map(m.markets.map((x) => [x.player, x]));
      vaultUsd = st.vault / 1e6;
      engineRounds = st.rounds;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

/**
 * Follow the node's stream instead of polling it: markets, bonding and rounds re-read the engine view
 * (debounced), and a slow fallback read covers a dropped stream.
 */
function followNode(): void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const soon = () => (timer ??= setTimeout(() => ((timer = null), void refreshEngine().catch(() => {})), 300));
  const connect = () => {
    const ws = new WebSocket(`${NODE_URL.replace(/^http/, "ws")}/v1/view/stream`);
    ws.onmessage = (ev) => {
      try {
        const t = JSON.parse(String(ev.data))?.type;
        if (t === "listed" || t === "bonded" || t === "snapshot" || t === "result" || t === "credited" || t === "market" || t === "trade" || t === "resync" || t === "hello") soon();
      } catch {
        // not JSON: ignore
      }
    };
    ws.onclose = () => setTimeout(connect, 2_000);
    ws.onerror = () => ws.close();
  };
  connect();
  setInterval(() => void refreshEngine().catch(() => {}), 10_000);
}

const listed = (id: string) => markets.has(S.ids[id]!);
const bonded = (id: string) => markets.get(S.ids[id]!)?.state === "bonded";
const listedPlayers = (): PlayerProfile[] => PLAYERS.filter((p) => listed(p.id));

// ------------------------------------------------------------------ listings

function planListings(): void {
  if (Object.keys(S.schedule).length || Object.keys(S.listedAt).length) return;
  const now = Date.now();
  const rest = PLAYERS.slice(INITIAL_LISTED);
  const slots = launchSlots(now + 60_000, rest.length);
  PLAYERS.slice(0, INITIAL_LISTED).forEach((p) => (S.schedule[p.id] = now));
  rest.forEach((p, i) => (S.schedule[p.id] = slots[i]!));
  store.touch();
  log(`launch schedule: ${INITIAL_LISTED} now, then ${rest.length} on weekday 14:00/20:00 UTC slots`);
}

async function listDue(): Promise<void> {
  const now = Date.now();
  const due = Object.entries(S.schedule)
    .filter(([, at]) => at <= now)
    .sort((a, b) => a[1] - b[1]);
  const launched: string[] = [];
  for (const [id] of due) {
    if (!listed(id)) {
      try {
        await node.admin(ADMIN, { ListPlayer: { player: S.ids[id]! } });
      } catch (e: any) {
        if (e.code !== "PlayerExists") {
          warn(`list ${id}: ${e.message}`);
          continue;
        }
      }
      launched.push(id);
    }
    S.listedAt[id] = S.listedAt[id] ?? now;
    delete S.schedule[id];
    store.touch();
  }
  if (launched.length) {
    await refreshEngine();
    if (launched.length <= 6) broadcast({ type: "launched", playerIds: launched });
    log(`listed ${launched.length}: ${launched.slice(0, 8).join(", ")}${launched.length > 8 ? "…" : ""}`);
  }
}

// ------------------------------------------------------------------ rounds

const source: Source =
  FEED === "replay"
    ? replaySource({
        recordings: (process.env.ORACLE_REPLAY || "weekend-2026-12-05,ucl-2026-11-24").split(","),
        openMs: OPEN_S * 1000,
        // Three kickoff slots across the live phase: 0, 1/5 and 2/5 of it; each match lasts 3/5.
        slotGapMs: (LIVE_S * 1000) / 5,
        matchMs: (LIVE_S * 1000 * 3) / 5,
        freezeMs: FREEZE_S * 1000,
      })
    : espnSource({ freezeMs: FREEZE_S * 1000 });

const machine = new RoundMachine(S.rounds, {
  now: Date.now,
  source,
  lockLeadMs: FEED === "espn" ? 60_000 : 1_000,
  admin: (cmd) => node.admin(ADMIN, cmd as Parameters<NodeApi["admin"]>[1]),
  engine: async () => {
    await refreshEngine();
    return engineRounds;
  },
  snapshotPlayers: async (round) => {
    const snap = await node.get<{ players: { player: number }[] } | null>(`/v1/view/rounds/${round}/snapshot`);
    return (snap?.players ?? []).map((x) => byEngine.get(x.player)).filter((x): x is string => !!x);
  },
  touch: () => {
    store.touch();
    viewSoon();
  },
  log,
  warn,
  emit: (m) => broadcast(m),
});

function controller() {
  const bondedCount = PLAYERS.filter((p) => bonded(p.id)).length;
  return sizeRoundPool({ vault: vaultUsd, bondedPlayers: bondedCount, payHistory: S.payHistory, prevBps: S.prevBps });
}

function boardViews(alloc: RoundAllocation): BoardView[] {
  return alloc.boards
    .filter((b) => b.entries.length > 0)
    .map((b) => {
      const row = (e: RankEntry, i: number) => {
        const pr = PLAYERS_BY_ID[e.playerId]!;
        const w = b.winners[i];
        return { playerId: e.playerId, ticker: pr.ticker, name: pr.name, rank: i + 1, points: e.points, display: displayScore(e.points), usd: w ? w.usd : 0, mine: false };
      };
      return {
        key: b.def.key,
        kind: b.def.kind,
        label: b.def.label,
        multiplier: b.def.multiplier,
        weight: b.weight,
        poolUsd: b.poolUsd,
        paid: b.def.shares.length,
        rows: b.entries.slice(0, b.def.shares.length).map(row),
        others: b.entries.slice(b.def.shares.length).map((e, i) => row(e, i + b.def.shares.length)),
      };
    });
}

const windowLabel = (r: { round: number; start: number; end: number }) => `Round ${r.round} · ${dayLabel(r.start)} → ${dayLabel(r.end - 1)}`;

/**
 * Work out a round's result once: payouts (scaled down if the vault can't cover them), boards, form.
 * Nothing here talks to the engine; the caller saves it (fsync) before sending.
 */
function computeResult(round: number, entries: RankEntry[], kind: WindowKind, label: string): { payouts: [number, string][]; result: OracleResult } {
  const ctrl = controller();
  const alloc = allocateRoundPool(buildBoards(entries, kind === "ucl"), ctrl.roundPool);
  let payouts = Object.entries(alloc.playerPayouts)
    .filter(([, usd]) => usd > 0)
    .map(([id, usd]) => [S.ids[id]!, BigInt(Math.floor(usd * 1e6))] as [number, bigint])
    .filter(([, a]) => a > 0n);
  const total = payouts.reduce((a, [, x]) => a + x, 0n);
  const vaultMicro = BigInt(Math.floor(vaultUsd * 1e6));
  if (total > vaultMicro && total > 0n) payouts = payouts.map(([p, a]) => [p, (a * vaultMicro) / total] as [number, bigint]);
  const bestRank: Record<string, number> = {};
  for (const b of alloc.boards) for (const x of b.winners) bestRank[x.playerId] = Math.min(bestRank[x.playerId] ?? 99, x.rank);
  const perPlayer: OracleResult["perPlayer"] = {};
  for (const e of entries) {
    if (e.minutes <= 0) continue;
    const display = displayScore(e.points);
    perPlayer[e.playerId] = { points: e.points, display, bestRank: bestRank[e.playerId] ?? null };
    const f = (S.form[e.playerId] ??= seedForm(e.playerId));
    f.push({ label: `R${round}`, round, score: display, rank: bestRank[e.playerId] ?? 99 });
    if (f.length > 16) f.splice(0, f.length - 16);
  }
  if (alloc.allocated > 0) {
    S.payHistory = pushPayHistory(S.payHistory, alloc.allocated);
    S.prevBps = ctrl.bps;
  }
  return {
    payouts: payouts.map(([p, a]) => [p, a.toString()]),
    result: {
      round,
      windowLabel: label,
      kind,
      settledAt: Date.now(),
      pool: alloc.allocated,
      bps: ctrl.bps,
      effectiveRate: vaultUsd > 0 ? alloc.allocated / vaultUsd : 0,
      boards: boardViews(alloc),
      payouts: Object.fromEntries(Object.entries(alloc.playerPayouts).filter(([, v]) => v > 0)),
      perPlayer,
    },
  };
}

/**
 * Send a computed result and record it: computed → sent → recorded. A crash anywhere re-sends exactly
 * the saved payouts; the engine refuses a second copy (BadRound), which is checked against its counter
 * before it counts as already applied.
 */
const settleDeps: SettleDeps = {
  admin: (cmd) => node.admin(ADMIN, cmd),
  lastResult: async () => {
    await refreshEngine();
    return engineRounds.lastResult;
  },
  record: (result, resultSeq) => {
    S.results.unshift(result);
    S.results = S.results.slice(0, 40);
    S.outbox.push({
      kind: "round",
      round: result.round,
      roundKind: result.kind === "ucl" ? 1 : 0,
      windowLabel: result.windowLabel,
      settledAt: result.settledAt,
      pool: String(Math.round(result.pool * 1e6)),
      bps: Math.round(result.bps),
      resultSeq,
      boards: { boards: result.boards, payouts: result.payouts, perPlayer: result.perPlayer, effectiveRate: result.effectiveRate },
    });
    log(`round ${result.round} settled: $${result.pool.toFixed(2)} to ${Object.keys(result.payouts).length} players`);
    broadcast({ type: "settled", round: result.round, pool: result.pool });
  },
  flush: () => store.flushNow(),
};

async function settle(r: Round): Promise<void> {
  await settleRound(r, () => computeResult(r.round, settlementEntries(r), r.kind, windowLabel(r)), { computed: () => (r.stage = "computed"), recorded: () => machine.remove(r) }, settleDeps);
  await refreshEngine();
}

/**
 * Cutover from the simulated rounds: a sim round already past its kickoff snapshot settles once from
 * the stats it recorded (as they stood); one still open is dropped, and the machine plans that round
 * number again on real fixtures (its calendar lock moves to the real kickoff).
 */
async function retireSimRound(): Promise<void> {
  const r = S.round;
  if (!r) return;
  if (engineRounds.lastResult >= r.round || engineRounds.lastSnapshot < r.round) {
    log(`cutover: sim round ${r.round} ${engineRounds.lastResult >= r.round ? "already settled" : "not under way"}; real rounds from here`);
    S.round = null;
    store.flushNow();
    return;
  }
  const compute = () => {
    const kind = windowForRound(r.round).kind;
    const entries: RankEntry[] = [];
    for (const id of r.bondedAtKickoff ?? []) {
      const st = r.sim?.stats[id];
      const pr = PLAYERS_BY_ID[id];
      if (!st || !pr) continue;
      entries.push({ playerId: id, position: pr.position, league: pr.league, points: scorePoints(st, pr.position, kind === "ucl" ? COEFFICIENTS.UCL : COEFFICIENTS[pr.league]), goals: st.goal ?? 0, assists: st.assist ?? 0, minutes: st.minutes, ucl: kind === "ucl" });
    }
    return computeResult(r.round, entries, kind, `Round ${r.round} · ${dayLabel(r.kickoffAt)} (simulated)`);
  };
  await settleRound(r, compute, { recorded: () => (S.round = null) }, settleDeps);
  await refreshEngine();
  log(`cutover: sim round ${r.round} settled from its recorded stats; real rounds from here`);
}

let busy = false;
let lastErr = { msg: "", at: 0 };
const report = (where: string, e: any) => {
  const msg = `${where}: ${e?.message ?? e}`;
  if (msg !== lastErr.msg || Date.now() - lastErr.at > 30_000) warn(msg);
  lastErr = { msg, at: Date.now() };
};

/** Listings, the calendar and settlement. Cheap; once a second. */
async function tick(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    await listDue();
    if (S.round) return await retireSimRound();
    await machine.plan();
    await machine.advance();
    const r = machine.due(engineRounds.lastResult);
    if (r) await settle(r);
  } catch (e: any) {
    report("tick", e);
  } finally {
    busy = false;
  }
}

// ------------------------------------------------------------------ read model

const seeded = buildSeed(Date.UTC(2026, 10, 1));
function seedForm(id: string) {
  return [...(seeded.state[id]?.form ?? [])];
}
function formOf(id: string) {
  return S.form[id] ?? seedForm(id);
}
function avgForm(id: string): number {
  const f = formOf(id).slice(-8);
  return f.length ? f.reduce((a, x) => a + x.score, 0) / f.length : PLAYERS_BY_ID[id]!.avgScore;
}

const hhmm = (t: number) => new Date(t).toISOString().slice(11, 16);
const slotOf = (f: Fixture) => (source.clock === "demo" ? `${hhmm(f.kickoff)} UTC` : `${dayLabel(f.kickoff).slice(0, 3)} ${hhmm(f.kickoff)}`);

/** Each player's fixture in a round (by the team ESPN has him at, or the squad he was named in). */
function fixtureIndex(r: Round): Map<string, Fixture> {
  const byTeam = new Map<string, Fixture>();
  for (const f of r.fixtures) {
    if (!byTeam.has(f.homeId)) byTeam.set(f.homeId, f);
    if (!byTeam.has(f.awayId)) byTeam.set(f.awayId, f);
  }
  const out = new Map<string, Fixture>();
  for (const p of PLAYERS) {
    const t = teamOf(p.id);
    const f = t ? byTeam.get(t) : undefined;
    if (f) out.set(p.id, f);
  }
  for (const m of Object.values(r.matches)) {
    const f = r.fixtures.find((x) => x.id === m.fixture.id) ?? m.fixture;
    for (const id of m.squad) if (!out.has(id)) out.set(id, f);
  }
  return out;
}

/** The round's span on the clock: first kickoff to the (expected, then actual) last full time. */
function spanOf(r: Round): { first: number; last: number } {
  const first = r.fixtures[0]?.kickoff ?? r.lockAt;
  const expected = Math.max(...r.fixtures.map((f) => (f.endedAt ?? f.kickoff + (source.clock === "demo" ? (LIVE_S * 1000 * 3) / 5 : MATCH_MS))), first + 1);
  return { first, last: r.finalAt ?? expected };
}

function matchWindow(r: Round): RoundState["window"] {
  const { first, last } = spanOf(r);
  const days: string[] = [];
  for (const f of r.fixtures) {
    const d = dayLabel(f.kickoff);
    if (!days.includes(d)) days.push(d);
  }
  const weekend = new Date(r.start).getUTCDay() === 5;
  const title = r.kind === "ucl" ? "Champions League midweek" : weekend ? "League weekend" : "League midweek";
  return {
    round: r.round,
    kind: r.kind,
    title: source.clock === "demo" ? `${title} (replay)` : title,
    firstKickoff: first,
    lastWhistle: last,
    freezeAt: r.freezeAt ?? last + FREEZE_S * 1000,
    days,
    fromLabel: days[0] ?? dayLabel(first),
    toLabel: days[days.length - 1] ?? dayLabel(last),
  };
}

type RoundView = Omit<RoundState, "my"> & { payouts: Record<string, number>; seq: number };

function emptyView(): RoundView {
  const now = Date.now();
  const ctrl = controller();
  const label = dayLabel(now);
  return {
    seq: 0,
    round: engineRounds.lastResult + 1,
    window: { round: engineRounds.lastResult + 1, kind: "league", title: "Next matchday", firstKickoff: now, lastWhistle: now, freezeAt: now, days: [label], fromLabel: label, toLabel: label },
    phase: "open",
    phaseStartedAt: now,
    phaseEndsAt: now,
    clockMode: source.clock,
    liveProgress: 0,
    fixtures: [],
    pool: { vault: vaultUsd, usd: ctrl.roundPool, bps: ctrl.bps, effectiveRate: ctrl.effectiveRate, capped: ctrl.capped },
    projection: true,
    scores: [],
    boards: [],
    events: [],
    totals: { goals: 0, assists: 0, shotsOnTarget: 0, saves: 0, cards: 0 },
    payouts: {},
  };
}

function buildRoundView(): RoundView {
  const r = machine.focus();
  if (!r) return emptyView();
  const now = Date.now();
  const phase = phaseOf(r);
  const w = matchWindow(r);
  const ctrl = controller();
  const t = totals(r);
  const where = fixtureIndex(r);
  const projection = phase === "open" || !r.bondedAtKickoff;
  const entries: RankEntry[] = projection
    ? PLAYERS.filter((p) => bonded(p.id) && where.has(p.id)).map((p) => ({ playerId: p.id, position: p.position, league: p.league, points: avgForm(p.id), goals: 0, assists: 0, minutes: 90, ucl: where.get(p.id)!.comp === "UCL" }))
    : r.bondedAtKickoff!.filter((id) => PLAYERS_BY_ID[id] && t.has(id)).map((id) => {
        const x = t.get(id)!;
        const pr = PLAYERS_BY_ID[id]!;
        return { playerId: id, position: pr.position, league: pr.league, points: x.points, goals: x.goals, assists: x.assists, minutes: x.minutes, ucl: x.ucl };
      });
  const alloc = allocateRoundPool(buildBoards(entries, r.kind === "ucl"), ctrl.roundPool);
  const { first, last } = spanOf(r);
  const liveSpan = Math.max(1, last - first);

  // The matchday strip: one mark per club, placed along the live phase.
  const seen = new Set<string>();
  const fixtures: RoundState["fixtures"] = [];
  for (const f of r.fixtures) {
    for (const [id, name] of [
      [f.homeId, f.homeName],
      [f.awayId, f.awayName],
    ] as const) {
      const club = clubName(id, name);
      if (seen.has(club)) continue;
      seen.add(club);
      fixtures.push({ club, slot: slotOf(f), kickoff: Math.min(1, Math.max(0, (f.kickoff - first) / liveSpan)), span: Math.min(1, (source.clock === "demo" ? (LIVE_S * 1000 * 3) / 5 : MATCH_MS) / liveSpan) });
    }
  }

  const bondedSet = r.bondedAtKickoff ? new Set(r.bondedAtKickoff) : null;
  const scores: LiveScoreView[] = listedPlayers()
    .filter((p) => where.has(p.id))
    .map((p) => {
      const f = where.get(p.id)!;
      const cur = r.fixtures.find((x) => x.id === f.id) ?? f;
      const m = r.matches[f.id];
      const x = t.get(p.id);
      const points = x?.points ?? 0;
      const done = DONE.includes(cur.state);
      const playing = m && m.squad.length ? m.squad.includes(p.id) && !(done && (m.lines[p.id]?.minutes ?? 0) === 0) : cur.state !== "pst" && cur.state !== "off";
      return {
        playerId: p.id,
        ticker: p.ticker,
        name: p.name,
        position: p.position,
        league: p.league,
        club: p.club,
        bondedAtKickoff: bondedSet ? bondedSet.has(p.id) : bonded(p.id),
        playing,
        slot: slotOf(cur),
        matchMinute: phase === "open" ? -1 : cur.state === "pre" || cur.state === "pst" || cur.state === "off" ? (done ? 90 : -1) : cur.minute,
        minutes: x?.minutes ?? 0,
        points,
        display: displayScore(points),
        goals: x?.goals ?? 0,
        assists: x?.assists ?? 0,
      };
    })
    .sort((a, b) => b.points - a.points || (a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0));

  const sum = { goals: 0, assists: 0, shotsOnTarget: 0, saves: 0, cards: 0 };
  for (const x of t.values()) {
    sum.goals += x.line.goal ?? 0;
    sum.assists += x.line.assist ?? 0;
    sum.shotsOnTarget += x.line.shotOnTarget ?? 0;
    sum.saves += x.line.save ?? 0;
    sum.cards += (x.line.yellow ?? 0) + (x.line.red ?? 0);
  }

  const fixtureById = new Map(r.fixtures.map((f) => [f.id, f]));
  const events: MatchEventView[] = r.feed.map((e) => {
    const pr = e.player ? PLAYERS_BY_ID[e.player] : null;
    const f = fixtureById.get(e.fixture);
    return {
      id: e.id,
      round: r.round,
      at: e.at,
      slot: f ? slotOf(f) : "",
      minute: e.minute,
      playerId: e.player,
      ticker: pr?.ticker ?? null,
      name: pr?.name ?? null,
      club: pr?.club ?? (f ? `${clubName(f.homeId, f.homeName)} v ${clubName(f.awayId, f.awayName)}` : ""),
      code: e.code,
      label: eventLabel(e.code),
      points: feedPoints(r, e),
      ranked: !!e.player && !!bondedSet?.has(e.player),
    };
  });

  const [phaseStartedAt, phaseEndsAt] =
    phase === "open" ? [r.plannedAt, r.lockAt] : phase === "live" ? [r.lockAt, Math.max(last, now + 60_000)] : [r.finalAt ?? last, r.freezeAt ?? last];
  return {
    seq: 0,
    round: r.round,
    window: w,
    phase,
    phaseStartedAt,
    phaseEndsAt,
    clockMode: source.clock,
    // Rounded so a long real window doesn't send a patch every second for a move nobody can see.
    liveProgress: phase === "open" ? 0 : phase === "live" ? Math.round(Math.min(1, Math.max(0, (now - first) / liveSpan)) * 1000) / 1000 : 1,
    fixtures,
    pool: { vault: vaultUsd, usd: ctrl.roundPool, bps: ctrl.bps, effectiveRate: ctrl.effectiveRate, capped: ctrl.capped },
    projection,
    scores,
    boards: boardViews(alloc),
    events,
    totals: sum,
    payouts: alloc.playerPayouts,
  };
}

function playersView() {
  const r = machine.focus();
  const t = r && phaseOf(r) !== "open" ? totals(r) : null;
  const where = r ? fixtureIndex(r) : null;
  const last = S.results[0];
  return PLAYERS.map((p) => {
    const f = formOf(p.id);
    const mine = last?.perPlayer[p.id];
    const x = t?.get(p.id);
    return {
      id: p.id,
      engineId: S.ids[p.id],
      listed: listed(p.id),
      launchAt: S.schedule[p.id] ?? null,
      listedAt: S.listedAt[p.id] ?? null,
      avgScore: Math.round(avgForm(p.id) * 10) / 10,
      form: f.slice(-8),
      lastScore: mine?.display ?? f[f.length - 1]?.score ?? null,
      lastBoardRank: mine?.bestRank ?? null,
      liveScore: x ? displayScore(x.points) : null,
      playsThisWindow: where ? where.has(p.id) : true,
    };
  });
}

// ------------------------------------------------------------------ precomputed responses

/** A JSON body built once and served many times: gzipped once, with an ETag for 304s. */
interface Body {
  json: string;
  gz: Uint8Array<ArrayBuffer>;
  etag: string;
}
const bodyOf = (v: unknown): Body => {
  const json = JSON.stringify(v);
  return { json, gz: Bun.gzipSync(json) as Uint8Array<ArrayBuffer>, etag: `"${Bun.hash(json).toString(36)}"` };
};

/**
 * The round view, rebuilt once a second (not per request). When it changes, the app gets a patch over
 * the stream (live-patch.ts) instead of refetching it.
 */
let view: { v: RoundView; body: Body } | null = null;
/** How often the stream says it's alive (the app gives up on a socket after ~2 beats of silence). */
const BEAT_MS = 20_000;
function safeRebuild(): void {
  try {
    rebuildView();
  } catch (e: any) {
    report("view", e);
  }
}
/** New match data: send it now rather than at the next 1 s rebuild (150 ms groups a batch of fetches). */
let soon: ReturnType<typeof setTimeout> | null = null;
function viewSoon(): void {
  if (soon || !view) return;
  soon = setTimeout(() => {
    soon = null;
    safeRebuild();
  }, 150);
}

function rebuildView(): void {
  const next = buildRoundView();
  if (!view) {
    next.seq = 1;
    view = { v: next, body: bodyOf(next) };
    return;
  }
  next.seq = view.v.seq + 1;
  const patch = diffView(view.v as unknown as PatchableView, next as unknown as PatchableView);
  if (!patch) return;
  view = { v: next, body: bodyOf(next) };
  broadcast({ type: "round", patch });
  // New feed lines also go out on their own (toasts, sounds).
  if (patch.events?.add?.length) broadcast({ type: "match", events: patch.events.add });
}

let players: { at: number; body: Body } | null = null;
function playersBody(): Body {
  if (!players || Date.now() - players.at > 1_000) players = { at: Date.now(), body: bodyOf({ ids: S.ids, players: playersView() }) };
  return players.body;
}

// ------------------------------------------------------------------ HTTP + live updates

const sockets = new Set<ServerWebSocket<unknown>>();
function broadcast(msg: unknown): void {
  const s = JSON.stringify(msg);
  for (const ws of sockets) ws.send(s);
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, authorization, x-admin-token, if-none-match",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-expose-headers": "etag, x-server-now",
  "access-control-max-age": "7200",
};
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", ...CORS } });
function serve(req: Request, b: Body): Response {
  const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-cache", etag: b.etag, "x-server-now": String(Date.now()), vary: "accept-encoding", ...CORS };
  if (req.headers.get("if-none-match") === b.etag) return new Response(null, { status: 304, headers });
  if (/\bgzip\b/.test(req.headers.get("accept-encoding") ?? "")) return new Response(b.gz, { headers: { ...headers, "content-encoding": "gzip" } });
  return new Response(b.json, { headers });
}

async function faucet(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => ({}))) as { address?: string };
  const address = String(body.address ?? "");
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return json({ error: "Bad wallet address." }, 400);
  let who = `addr:${address}`;
  if (!OPEN_FAUCET && !isOperator(req)) {
    const token = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    let user: string;
    try {
      user = await verifyAccessToken(token);
    } catch {
      return json({ error: "Sign in again to use the faucet." }, 401);
    }
    const wallets: string[] = await solanaWallets(user).catch(() => []);
    if (!wallets.includes(address)) return json({ error: "That wallet isn't linked to your account." }, 403);
    who = user;
  }
  const rec = (S.faucet[who] ??= { total: 0, times: [] });
  const at = Date.now();
  if (!takeUse(rec, at, FAUCET_MAX_PER_DAY)) return json({ error: `Faucet limit reached: ${FAUCET_MAX_PER_DAY} a day. Try again tomorrow.` }, 429);
  store.flushNow(); // counted before minting, so a crash can't hand out an extra one
  try {
    const info = await node.info();
    const signature = await mintTo(info.usdcMint, address, BigInt(FAUCET_USDC) * 1_000_000n);
    settleUse(rec, at, "sent", FAUCET_USDC);
    store.touch();
    return json({ signature, amount: FAUCET_USDC });
  } catch (e: any) {
    // "Not confirmed in time" may still land, so it keeps the use; any other failure gives it back.
    settleUse(rec, at, /not confirmed/.test(e.message ?? "") ? "unknown" : "failed", FAUCET_USDC);
    store.touch();
    warn(`faucet: ${e.message}`);
    return json({ error: "The faucet couldn't send right now. Try again in a minute." }, 502);
  }
}

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
function pubkeyHex(address: string): string | null {
  try {
    const b = getAddressEncoder().encode(address as Address);
    return b.length === 32 ? Buffer.from(b).toString("hex") : null;
  } catch {
    return null;
  }
}

/**
 * Sign-in: record the user (gate answers and wallet). The wallet comes only from Privy's linked
 * accounts, never from the request alone. Answers once the row is in the fsynced outbox.
 */
async function profile(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => ({}))) as { country?: string; acceptedTerms?: boolean; address?: string };
  const address = String(body.address ?? "");
  let who = `addr:${address}`;
  let wallet: string | null = B58.test(address) ? address : null;
  // Privy users are identified by their login; test wallets (open-faucet mode) by their address.
  if (privyConfigured() && !OPEN_FAUCET && !isOperator(req)) {
    try {
      who = await verifyAccessToken(req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
    } catch {
      return json({ error: "Sign in again." }, 401);
    }
    const linked = await solanaWallets(who).catch(() => [] as string[]);
    wallet = linked.includes(address) ? address : (linked[0] ?? null);
  }
  const country = /^[A-Za-z]{2}$/.test(String(body.country ?? "")) ? String(body.country).toUpperCase() : null;
  const now = Date.now();
  S.outbox.push({ kind: "user", did: who, pubkey: wallet ? pubkeyHex(wallet) : null, status: body.acceptedTerms && country ? 1 : 0, country, termsVersion: body.acceptedTerms ? 1 : null, termsAt: body.acceptedTerms ? now : null, loginAt: now });
  store.flushNow();
  return json({ ok: true });
}

/** Devnet: end the focused round's current phase now (demos and tests). Replays only, but the freeze. */
function skip(): { ok: boolean; round?: number; phase?: string; error?: string } {
  const r = machine.focus();
  if (!r) return { ok: false, error: "no round" };
  const now = Date.now();
  const phase = phaseOf(r);
  const shift = (ms: number) => {
    r.fixtures = r.fixtures.map((f) => ({ ...f, kickoff: f.kickoff - ms }));
    r.lastRefresh = 0;
  };
  if (phase === "open") {
    if (source.name !== "replay") return { ok: false, error: "real kickoffs can't be moved" };
    // Kickoff in 2 s: the engine's published lock moves too (it must stay in the future).
    const to = now + 2_000;
    shift(r.lockAt - to);
    r.lockAt = to;
    r.stage = "planned";
  } else if (phase === "live") {
    if (source.name !== "replay") return { ok: false, error: "real matches can't be skipped" };
    const lastKick = Math.max(...r.fixtures.map((f) => f.kickoff));
    shift(lastKick - (now - (LIVE_S * 1000 * 3) / 5 - 1_000));
  } else if (r.freezeAt) r.freezeAt = now;
  store.touch();
  void tick();
  return { ok: true, round: r.round, phase };
}

Bun.serve({
  port: PORT,
  hostname: process.env.ORACLE_HOST || "127.0.0.1",
  async fetch(req, server) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (url.pathname === "/v1/stream") {
      if (server.upgrade(req)) return undefined;
      return json({ error: "expected a websocket" }, 400);
    }
    try {
      switch (url.pathname) {
        case "/v1/health": {
          const r = machine.focus();
          const lag = [...feedStats.lagMs].sort((a, b) => a - b);
          return json({
            ok: true,
            round: r?.round ?? null,
            phase: r ? phaseOf(r) : null,
            stage: r?.stage ?? null,
            rounds: S.rounds.map((x) => ({ round: x.round, stage: x.stage, fixtures: x.fixtures.length, live: x.fixtures.filter((f) => f.state === "live" || f.state === "ht").length, done: x.fixtures.filter((f) => DONE.includes(f.state)).length, lockAt: x.lockAt, freezeAt: x.freezeAt })),
            feed: { source: source.name, requests: feedStats.requests, failures: feedStats.failures, rejected: feedStats.rejected, lastOkAt: feedStats.lastOkAt || null, host: feedStats.host || null, lagP50: lag[Math.floor(lag.length / 2)] ?? null },
            listed: Object.keys(S.listedAt).length,
            openFaucet: OPEN_FAUCET,
            neon: { ...neonStatus, outbox: S.outbox.length, dead: S.outboxDead.length },
          });
        }
        case "/v1/players":
          return serve(req, playersBody());
        case "/v1/round":
          if (!view) rebuildView();
          return serve(req, view!.body);
        case "/v1/rounds":
          return json(S.results.slice(0, Math.min(40, Number(url.searchParams.get("limit") ?? 10))));
        case "/v1/faucet":
          return req.method === "POST" ? faucet(req) : json({ error: "POST only" }, 405);
        case "/v1/profile":
          return req.method === "POST" ? profile(req) : json({ error: "POST only" }, 405);
        case "/v1/admin/skip": {
          if (req.headers.get("x-admin-token") !== ADMIN) return json({ error: "bad admin token" }, 401);
          const out = skip();
          return json(out, out.ok ? 200 : 409);
        }
      }
    } catch (e: any) {
      return json({ error: e.message ?? String(e) }, 500);
    }
    return json({ error: "not found" }, 404);
  },
  websocket: {
    open(ws) {
      sockets.add(ws);
      const r = machine.focus();
      ws.send(JSON.stringify({ type: "hello", round: r?.round ?? null, phase: r ? phaseOf(r) : null, seq: view?.v.seq ?? 0 }));
    },
    close(ws) {
      sockets.delete(ws);
    },
    message() {},
  },
});

// ------------------------------------------------------------------ boot

await takeLock();
assignIds();
for (;;) {
  try {
    await refreshEngine();
    break;
  } catch (e: any) {
    warn(`waiting for score-node at ${NODE_URL}: ${e.message}`);
    await new Promise((r) => setTimeout(r, 1_000));
  }
}
for (const p of PLAYERS) if (listed(p.id)) S.listedAt[p.id] ??= Date.now();
planListings();
followNode();
log(`listening on http://127.0.0.1:${PORT} · match data: ${source.name}${FEED === "replay" ? ` (${OPEN_S}s open, ${LIVE_S}s live)` : ""}, stats final ${FREEZE_S}s after the last whistle · faucet ${OPEN_FAUCET ? "open (no Privy check)" : "Privy-verified"}`);
await tick();
setInterval(() => void tick(), 1_000);
setInterval(() => void machine.poll().catch((e) => report("feed", e)), 1_000);
setInterval(safeRebuild, 1_000);
// A beat every 20 s, so the app can tell a quiet stream from a dead one (a socket can die without a
// close event: a Wi-Fi switch, a laptop lid) and see from `seq` that it missed a patch.
setInterval(() => {
  if (sockets.size) broadcast({ type: "beat", round: view?.v.round ?? null, seq: view?.v.seq ?? 0 });
}, BEAT_MS);
startFlusher(store);
const stop = () => {
  store.flush();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
