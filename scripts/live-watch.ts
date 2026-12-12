#!/usr/bin/env bun
/* eslint-disable @typescript-eslint/no-explicit-any -- reads untyped JSON from the oracle, node, ESPN and Railway */
// Watches a live round on the deployed oracle and node from the outside, the way the app sees them,
// and says when something is wrong. Read-only: it never sends a command.
//
//   bun scripts/live-watch.ts                      # until the first checkpoint or alarm
//   CHECKPOINTS=1797019500000,… bun scripts/…     # exit at the first of these (ms) with a summary
//   ACK=feed-stale,kickoff-late bun scripts/…      # alarms already looked at: logged, not fatal
//
// What it checks:
//  - the round view kept from websocket patches equals a fresh GET /v1/round at the same seq;
//  - patches chain (from = held seq) and nothing rewinds; reconnects and resyncs are counted;
//  - ESPN → app delay: it polls ESPN on its own and times kickoffs, score changes and full times to
//    the first patch that shows them;
//  - oracle health (feed failures, freshness, stage, Neon), node status (archive, batches), the
//    kickoff snapshot, settlement, and Railway memory/CPU/5xx per service.
// Exit 0 at a checkpoint, 2 on an alarm, 3 if the watcher itself breaks. Logs go to .devnet/live-watch/.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { applyView, compareScores, type PatchableView, type ViewPatch } from "../src/lib/protocol/live-patch";
import { ESPN_COMP, clubName, get as espnGet, parseScoreboard, ymd } from "../services/oracle/feed/espn";
import type { Fixture } from "../services/oracle/feed/types";
import type { CompetitionCode } from "../packages/core/src/config";

const ORACLE = process.env.SCORE_ORACLE_URL ?? "https://score-oracle-production.up.railway.app";
const NODE = process.env.SCORE_NODE_URL ?? "https://score-node-production.up.railway.app";
const DIR = process.env.WATCH_DIR ?? ".devnet/live-watch";
const CHECKPOINTS = (process.env.CHECKPOINTS ?? "").split(",").map(Number).filter((n) => n > Date.now()).sort((a, b) => a - b);
const ACK = new Set((process.env.ACK ?? "").split(",").filter(Boolean));
const STARTED = Date.now();

mkdirSync(DIR, { recursive: true });
const iso = (t = Date.now()) => new Date(t).toISOString().slice(0, 19) + "Z";
function log(kind: string, data: Record<string, unknown> = {}): void {
  appendFileSync(`${DIR}/events.jsonl`, JSON.stringify({ t: iso(), kind, ...data }) + "\n");
}
function say(msg: string): void {
  const line = `${iso()} ${msg}`;
  console.log(line);
  appendFileSync(`${DIR}/watch.log`, line + "\n");
}

// ------------------------------------------------------------------ alarms

const alarms: { t: string; key: string; msg: string; acked: boolean }[] = [];
const since = new Map<string, number>();
/** Raise `key` when `bad` has held for `forMs`. Unacknowledged alarms end the run (exit 2). */
function check(key: string, bad: boolean, msg: () => string, forMs = 0): void {
  if (!bad) return void since.delete(key);
  const t0 = since.get(key) ?? Date.now();
  since.set(key, t0);
  if (Date.now() - t0 < forMs) return;
  if (alarms.some((a) => a.key === key && Date.now() - Date.parse(a.t) < 30 * 60_000)) return;
  const acked = ACK.has(key);
  alarms.push({ t: iso(), key, msg: msg(), acked });
  say(`${acked ? "NOTE (acked)" : "ALARM"} ${key}: ${alarms.at(-1)!.msg}`);
  log("alarm", { key, msg: alarms.at(-1)!.msg, acked });
  if (!acked) finish(2, `alarm ${key}`);
}

// ------------------------------------------------------------------ network

let netOk = true;
async function timed(url: string, init?: RequestInit): Promise<{ ms: number; res: Response | null; err?: string }> {
  const t = performance.now();
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
    return { ms: performance.now() - t, res };
  } catch (e: any) {
    return { ms: performance.now() - t, res: null, err: String(e?.message ?? e) };
  }
}
/** Is this laptop online? (So a dropped Wi-Fi isn't reported as an outage.) */
async function online(): Promise<boolean> {
  for (const u of ["https://www.google.com/generate_204", "https://1.1.1.1/cdn-cgi/trace"]) {
    const r = await timed(u);
    if (r.res && r.res.status < 500) return true;
  }
  return false;
}

// ------------------------------------------------------------------ the round view, as the app holds it

type Score = { playerId: string; club: string; points: number; minutes: number; goals: number; matchMinute: number };
type Ev = { id: string; club: string; code: string; playerId: string | null; at: number };
type View = PatchableView & { round: number; phase: string; phaseEndsAt?: number; window?: { freezeAt?: number; firstKickoff?: number }; fixtures?: { club: string }[] };

let held: View | null = null;
let lastPatchAt = 0;
const stat = { patches: 0, patchBytes: [] as number[], gaps: 0, rewinds: 0, resyncs: 0, reconnects: 0, deadSockets: 0, wsMsgs: 0, compares: 0, mismatches: 0, restarts: 0 };
const minutesSeen = new Map<string, number>();

async function fetchRound(): Promise<View | null> {
  const r = await timed(`${ORACLE}/v1/round`, { headers: { "accept-encoding": "gzip" } });
  if (!r.res || !r.res.ok) return null;
  roundMs.push(r.ms);
  if (roundMs.length > 500) roundMs.shift();
  return (await r.res.json()) as View;
}
const roundMs: number[] = [];

function norm(v: View): string {
  const c = structuredClone(v) as any;
  c.scores = [...c.scores].sort(compareScores);
  c.events = [...c.events];
  return JSON.stringify(c, Object.keys(c).sort());
}

async function resync(why: string): Promise<void> {
  const v = await fetchRound();
  if (!v) return;
  stat.resyncs++;
  log("resync", { why, seq: v.seq, heldSeq: held?.seq ?? null });
  held = v;
}

function onPatch(p: ViewPatch, bytes: number): void {
  stat.patches++;
  stat.patchBytes.push(bytes);
  if (stat.patchBytes.length > 5000) stat.patchBytes.shift();
  lastPatchAt = Date.now();
  if (!held) return;
  if (p.from !== held.seq) {
    if (p.seq <= held.seq) stat.rewinds++;
    else stat.gaps++;
    log("gap", { from: p.from, seq: p.seq, held: held.seq });
    void resync("gap");
    return;
  }
  const next = applyView(held, p);
  if (!next) {
    stat.gaps++;
    void resync("apply refused");
    return;
  }
  // Minutes played never go down; a goal count may (VAR), but only with an event retracted.
  for (const s of (p.scores?.upsert ?? []) as unknown as Score[]) {
    const before = minutesSeen.get(s.playerId) ?? 0;
    check(`minutes-back:${s.playerId}`, s.minutes + 0.5 < before, () => `${s.playerId} minutes ${before} → ${s.minutes} (seq ${p.seq})`);
    minutesSeen.set(s.playerId, Math.max(before, s.minutes));
  }
  const before = new Map((held.scores as unknown as Score[]).map((s) => [s.playerId, s.goals]));
  held = next as View;
  seen(p, before);
}

// ------------------------------------------------------------------ ESPN → app delay

type Pending = { kind: "kickoff" | "score" | "fulltime"; fixture: string; clubs: [string, string]; t0: number; label: string };
const pending: Pending[] = [];
const delays: Record<Pending["kind"], number[]> = { kickoff: [], score: [], fulltime: [] };
const missed: Pending[] = [];
/** What patches showed lately: the oracle can be quicker than our own ESPN poll, so a match can arrive first. */
const arrived: { kind: Pending["kind"]; club: string; at: number }[] = [];
const matches = (q: Pending, a: { kind: Pending["kind"]; club: string }) => a.kind === q.kind && q.clubs.some((c) => a.club.includes(c));

/** ESPN just showed something: time it against a patch already here, or wait for one. */
function expect(q: Pending): void {
  // Only a patch from the last 60 s: an older one was an earlier goal, already timed.
  const i = arrived.findIndex((x) => matches(q, x) && q.t0 - x.at < 60_000);
  if (i < 0) return void pending.push(q);
  const a = arrived.splice(i, 1)[0]!;
  const ms = a.at - q.t0; // ≤ 0: the app had it before our poll did
  delays[q.kind].push(ms);
  log("delay", { kind: q.kind, fixture: q.label, ms, aheadOfOurPoll: true });
}

/** A patch arrived: does it show something ESPN showed us earlier? */
function seen(p: ViewPatch, goalsBefore: Map<string, number>): void {
  const now = Date.now();
  const evs = (p.events?.add ?? []) as unknown as Ev[];
  // A score change shows as a goal count going up, or a goal / own goal / goal conceded in the feed.
  const touched = new Set<string>([
    ...((p.scores?.upsert ?? []) as unknown as Score[]).filter((s) => s.goals > (goalsBefore.get(s.playerId) ?? 0)).map((s) => s.club),
    ...evs.filter((e) => e.code === "goal" || e.code === "ownGoal" || e.code === "goalConceded").map((e) => e.club),
  ]);
  for (const e of evs) if (e.code === "kickoff" || e.code === "fulltime") arrived.push({ kind: e.code, club: e.club, at: now });
  for (const c of touched) arrived.push({ kind: "score", club: c, at: now });
  while (arrived.length && now - arrived[0]!.at > 10 * 60_000) arrived.shift();
  for (let i = pending.length - 1; i >= 0; i--) {
    const q = pending[i]!;
    const hit =
      // Kickoff and full time carry the fixture ("Udinese v Frosinone") as their club.
      q.kind === "kickoff" ? evs.some((e) => e.code === "kickoff" && q.clubs.some((c) => e.club.includes(c)))
      : q.kind === "fulltime" ? evs.some((e) => e.code === "fulltime" && q.clubs.some((c) => e.club.includes(c)))
      : q.clubs.some((c) => touched.has(c));
    if (!hit) continue;
    const ms = now - q.t0;
    delays[q.kind].push(ms);
    log("delay", { kind: q.kind, fixture: q.label, ms });
    pending.splice(i, 1);
  }
}

const fixtures = new Map<string, Fixture>();
const lastPoll = new Map<string, number>();
let roundClubs = new Set<string>();
let comps = new Set<CompetitionCode>();

async function pollEspn(): Promise<void> {
  if (!held) return;
  roundClubs = new Set((held.fixtures ?? []).map((f) => f.club));
  comps = new Set((held.scores as unknown as { league: string }[]).map((s) => s.league as CompetitionCode).filter((c) => c in ESPN_COMP));
  const now = Date.now();
  for (const comp of comps) {
    const ours = [...fixtures.values()].filter((f) => f.comp === comp);
    const hot = ours.some((f) => f.state === "live" || f.state === "ht" || (f.state === "pre" && f.kickoff - now < 10 * 60_000 && now - f.kickoff < 3 * 3600_000) || (f.state === "ft" && now - (f.endedAt ?? now) < 15 * 60_000));
    if (now - (lastPoll.get(comp) ?? 0) < (hot ? 3_000 : 60_000)) continue;
    lastPoll.set(comp, now);
    const dates = new Set([ymd(now), ymd(now - 6 * 3600_000)]);
    for (const d of dates) {
      let list: Fixture[];
      try {
        list = parseScoreboard(await espnGet(`/${ESPN_COMP[comp]}/scoreboard?dates=${d}`), comp);
      } catch {
        continue;
      }
      for (const f of list) {
        const home = clubName(f.homeId, f.homeName), away = clubName(f.awayId, f.awayName);
        if (!roundClubs.has(home) && !roundClubs.has(away)) continue;
        const was = fixtures.get(f.id);
        const label = `${home} ${f.score[0]}-${f.score[1]} ${away} (${f.state} ${f.minute}')`;
        const t0 = Date.now();
        if (was) {
          if (was.state === "pre" && (f.state === "live" || f.state === "ht")) expect({ kind: "kickoff", fixture: f.id, clubs: [home, away], t0, label });
          // Only matches with a listed player change the view; the others have nothing to show.
          const listed = (held.scores as unknown as Score[]).some((x) => x.club === home || x.club === away);
          if (listed && f.score.join() !== was.score.join()) expect({ kind: "score", fixture: f.id, clubs: [home, away], t0, label });
          if (was.state !== "ft" && f.state === "ft") expect({ kind: "fulltime", fixture: f.id, clubs: [home, away], t0, label });
          if (was.state !== f.state || f.score.join() !== was.score.join()) log("espn", { fixture: label });
          check(`espn-back:${f.id}`, was.state === "ft" && f.state === "live", () => `ESPN shows ${label} live again after full time`);
        }
        fixtures.set(f.id, { ...f, endedAt: f.state === "ft" ? (was?.endedAt ?? t0) : undefined });
      }
    }
  }
  // Something ESPN showed that never reached the app: a kickoff or full time must, a score usually does.
  for (let i = pending.length - 1; i >= 0; i--) {
    const q = pending[i]!;
    const age = Date.now() - q.t0;
    if (q.kind !== "score" && age > 120_000) check(`${q.kind}-late`, true, () => `${q.label}: no ${q.kind} event ${Math.round(age / 1000)} s after ESPN showed it`);
    if (age > 300_000) {
      missed.push(q);
      log("missed", { kind: q.kind, fixture: q.label });
      pending.splice(i, 1);
    }
  }
}

// ------------------------------------------------------------------ websocket

let current: WebSocket | null = null;
function connect(): void {
  const ws = new WebSocket(`${ORACLE.replace(/^http/, "ws")}/v1/stream`);
  current = ws;
  let opened = false;
  ws.onopen = () => {
    opened = true;
  };
  ws.onmessage = (m) => {
    if (ws !== current) return;
    stat.wsMsgs++;
    const raw = String(m.data);
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.type === "hello") {
      if (held && msg.round === held.round && msg.seq < held.seq) {
        stat.restarts++;
        log("oracle-restart", { heldSeq: held.seq, helloSeq: msg.seq });
      }
      void resync("hello");
    } else if (msg.type === "round") onPatch(msg.patch as ViewPatch, raw.length);
    else if (msg.type === "settled") {
      log("settled", { round: msg.round });
      say(`round ${msg.round} settled`);
    }
  };
  ws.onclose = () => {
    if (ws !== current) return;
    if (opened) stat.reconnects++;
    setTimeout(connect, opened ? 1_000 : 5_000);
  };
  ws.onerror = () => {};
}

// ------------------------------------------------------------------ health

let health: any = null, status: any = null;
let lastStage = "", lastPhase = "";
const STAGES = ["planned", "published", "live", "final", "computed"];
let unreachableSince = 0;
let snapshotOk: boolean | null = null;
let settledSeen = false;
const watchRound = Number(process.env.WATCH_ROUND ?? 0) || null;

async function pollHealth(): Promise<void> {
  const [h, s] = await Promise.all([timed(`${ORACLE}/v1/health`), timed(`${NODE}/v1/status`)]);
  const up = !!h.res?.ok && !!s.res?.ok;
  if (!up) {
    netOk = await online();
    if (netOk) unreachableSince ||= Date.now();
    log("unreachable", { oracle: h.res?.status ?? h.err, node: s.res?.status ?? s.err, laptopOnline: netOk });
  } else unreachableSince = 0;
  check("unreachable", !!unreachableSince && Date.now() - unreachableSince > 180_000, () => `oracle ${h.res?.status ?? h.err} / node ${s.res?.status ?? s.err} for 3 min while this laptop is online`);
  if (!up) return;
  const prevFailures = health?.feed?.failures ?? null;
  health = await h.res!.json();
  status = await s.res!.json();
  const r = (health.rounds ?? []).find((x: any) => x.round === (watchRound ?? health.round)) ?? health.rounds?.[0];
  const stage = r?.stage ?? "gone";
  if (stage !== lastStage || health.phase !== lastPhase) {
    say(`round ${r?.round ?? watchRound} stage ${lastStage || "?"} → ${stage}, phase ${lastPhase || "?"} → ${health.phase}`);
    log("stage", { round: r?.round, from: lastStage, to: stage, phase: health.phase });
    check("stage-back", !!lastStage && stage !== "gone" && STAGES.indexOf(stage) < STAGES.indexOf(lastStage), () => `stage went ${lastStage} → ${stage}`);
    lastStage = stage;
    lastPhase = health.phase;
  }
  const now = Date.now();
  const live = (r?.live ?? 0) > 0;
  check("health-not-ok", health.ok === false, () => `oracle /v1/health ok=false`, 120_000);
  check("lock-missed", !!r?.lockAt && now > r.lockAt + 180_000 && (stage === "planned" || stage === "published"), () => `lock was ${iso(r.lockAt)}, stage still ${stage}`);
  check("feed-stale", live && now - (health.feed?.lastOkAt ?? 0) > 120_000, () => `last good ESPN response ${Math.round((now - health.feed.lastOkAt) / 1000)} s ago with ${r.live} matches live`);
  if (prevFailures !== null) feedFails.push([now, health.feed.failures - prevFailures]);
  while (feedFails.length && now - feedFails[0]![0] > 300_000) feedFails.shift();
  const recent = feedFails.reduce((a, [, n]) => a + n, 0);
  check("feed-failing", recent > 20, () => `${recent} ESPN failures in 5 min (total ${health.feed.failures} / ${health.feed.requests})`);
  check("neon", !!health.neon?.lastError || (health.neon?.dead ?? 0) > 0, () => `Neon: ${health.neon.lastError ?? `${health.neon.dead} dead rows`}`, 300_000);
  check("node-archive", !!status.archive?.last_error, () => `archive: ${status.archive.last_error}`, 300_000);
  check("node-batches", !!status.batches?.last_error, () => `batches: ${status.batches.last_error}`, 300_000);
  // In play (not half-time) the minute moves, so patches must keep coming.
  // (Only matches with a listed player: the others never change the view.)
  const listedClubs = new Set(((held?.scores ?? []) as unknown as Score[]).map((x) => x.club));
  const inPlay = [...fixtures.values()].some((f) => f.state === "live" && (listedClubs.has(clubName(f.homeId, f.homeName)) || listedClubs.has(clubName(f.awayId, f.awayName))));
  check("patches-stopped", inPlay && !!lastPatchAt && now - lastPatchAt > 180_000, () => `no round patch for ${Math.round((now - lastPatchAt) / 1000)} s with matches live`);
  check("gaps", stat.gaps + stat.rewinds > 10 + stat.reconnects * 2 + stat.restarts * 2, () => `${stat.gaps} gaps, ${stat.rewinds} rewinds over ${stat.reconnects} reconnects`);
  // The kickoff snapshot: the engine takes it at lock; the node serves it from then on.
  if (r?.lockAt && now > r.lockAt + 300_000 && snapshotOk !== true) {
    const snap = await timed(`${NODE}/v1/view/rounds/${r.round}/snapshot`);
    const body = snap.res?.ok ? await snap.res.json().catch(() => null) : null;
    snapshotOk = !!body?.players?.length;
    if (snapshotOk) {
      say(`kickoff snapshot for round ${r.round}: ${body.players.length} players, ${body.players.reduce((a: number, p: any) => a + p.holders, 0)} holdings`);
      log("snapshot", { round: r.round, players: body.players.length });
    }
    check("no-snapshot", !snapshotOk, () => `no kickoff snapshot for round ${r.round} 5 min after lock`);
  }
  // Settlement: after the freeze the round is computed, paid and leaves the oracle.
  if (r?.freezeAt && now > r.freezeAt + 30 * 60_000 && !settledSeen) check("settle-late", true, () => `freeze was ${iso(r.freezeAt)}, round still ${stage}`);
  if (stage === "gone" && lastStage) settledSeen = true;
}
const feedFails: [number, number][] = [];
let behind = 0;

async function compare(): Promise<void> {
  if (!held) return;
  const v = await fetchRound();
  if (!v || !held) return;
  if (v.seq !== held.seq) {
    log("compare-skip", { fetched: v.seq, held: held.seq });
    // Behind twice in a row (a minute): the socket is dead without having said so. Start a new one.
    if (v.seq > held.seq && ++behind >= 2) {
      behind = 0;
      stat.deadSockets++;
      log("dead-socket", { fetched: v.seq, held: held.seq });
      current?.close();
      current = null;
      connect();
      await resync("dead socket");
    }
    return;
  }
  behind = 0;
  stat.compares++;
  const same = norm(v) === norm(held);
  if (!same) {
    stat.mismatches++;
    writeFileSync(`${DIR}/mismatch-${v.seq}.json`, JSON.stringify({ fetched: v, held }, null, 1));
  }
  check("view-mismatch", !same, () => `patched view differs from GET /v1/round at seq ${v.seq} (saved mismatch-${v.seq}.json)`);
}

// ------------------------------------------------------------------ Railway resources

const mem: Record<string, { first: number; last: number; max: number; cpu: number; e5xx: number }> = {};
async function pollRailway(): Promise<void> {
  for (const svc of ["score-oracle", "score-node"]) {
    const p = Bun.spawn(["railway", "metrics", "--service", svc, "--since", "15m", "--json"], { stdout: "pipe", stderr: "pipe" });
    const out = await new Response(p.stdout).text();
    await p.exited;
    let m: any;
    try {
      m = JSON.parse(out);
    } catch {
      continue;
    }
    const cur = m.memory?.current_mb ?? 0;
    const e = (mem[svc] ??= { first: cur, last: cur, max: cur, cpu: 0, e5xx: 0 });
    e.last = cur;
    e.max = Math.max(e.max, m.memory?.max_mb ?? cur);
    e.cpu = m.cpu?.utilization_pct ?? 0;
    e.e5xx = m.http?.["5xx"] ?? 0;
    log("railway", { svc, memMb: Math.round(cur), maxMb: Math.round(m.memory?.max_mb ?? 0), cpuPct: e.cpu, http5xx: e.e5xx, p95: m.http?.p95_ms });
    check(`memory:${svc}`, cur > Math.max(800, e.first * 3), () => `${svc} memory ${Math.round(cur)} MB (was ${Math.round(e.first)} MB at start)`);
    check(`5xx:${svc}`, e.e5xx > 20, () => `${svc}: ${e.e5xx} 5xx responses in 15 min`);
    check(`cpu:${svc}`, e.cpu > 80, () => `${svc} CPU ${e.cpu}%`, 600_000);
  }
}

// ------------------------------------------------------------------ summary

const pct = (xs: number[], q: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * q))]! : null);
const sec = (ms: number | null) => (ms === null ? null : Math.round(ms / 100) / 10);
function summary(): Record<string, unknown> {
  const d = (k: Pending["kind"]) => ({ n: delays[k].length, p50s: sec(pct(delays[k], 0.5)), p95s: sec(pct(delays[k], 0.95)), maxs: sec(pct(delays[k], 1)) });
  return {
    at: iso(),
    runningMin: Math.round((Date.now() - STARTED) / 60_000),
    round: held?.round,
    phase: held?.phase,
    stage: lastStage,
    seq: held?.seq,
    ws: { msgs: stat.wsMsgs, patches: stat.patches, patchBytesP50: pct(stat.patchBytes, 0.5), patchBytesP95: pct(stat.patchBytes, 0.95), reconnects: stat.reconnects, deadSockets: stat.deadSockets, gaps: stat.gaps, rewinds: stat.rewinds, resyncs: stat.resyncs, oracleRestarts: stat.restarts },
    consistency: { compares: stat.compares, mismatches: stat.mismatches },
    espnToApp: { kickoff: d("kickoff"), score: d("score"), fulltime: d("fulltime"), stillPending: pending.length, neverShown: missed.map((m) => `${m.kind} ${m.label}`) },
    roundFetchMs: { p50: Math.round(pct(roundMs, 0.5) ?? 0), p95: Math.round(pct(roundMs, 0.95) ?? 0) },
    feed: health?.feed && { requests: health.feed.requests, failures: health.feed.failures, lagP50: health.feed.lagP50 },
    fixtures: { tracked: fixtures.size, live: [...fixtures.values()].filter((f) => f.state === "live" || f.state === "ht").length, done: [...fixtures.values()].filter((f) => f.state === "ft").length },
    snapshot: snapshotOk,
    railway: mem,
    alarms,
  };
}

let finishing = false;
function finish(code: number, why: string): void {
  if (finishing) return;
  finishing = true;
  const s = summary();
  writeFileSync(`${DIR}/summary.json`, JSON.stringify(s, null, 1));
  say(`exit ${code}: ${why}`);
  console.log(JSON.stringify(s, null, 1));
  setTimeout(() => process.exit(code), 200);
}

// ------------------------------------------------------------------ run

process.on("uncaughtException", (e) => {
  say(`watcher error: ${e?.stack ?? e}`);
  finish(3, "watcher error");
});
process.on("unhandledRejection", (e: any) => say(`watcher rejection: ${e?.stack ?? e}`));

say(`watching ${ORACLE} and ${NODE}${CHECKPOINTS.length ? ` until ${iso(CHECKPOINTS[0])}` : ""}${ACK.size ? `, acked: ${[...ACK].join(",")}` : ""}`);
held = await fetchRound();
connect();
const loop = (ms: number, f: () => Promise<void>) => {
  let busy = false;
  setInterval(async () => {
    if (busy || finishing) return;
    busy = true;
    try {
      await f();
    } catch (e: any) {
      log("loop-error", { err: String(e?.message ?? e) });
    } finally {
      busy = false;
    }
  }, ms);
};
loop(1_000, pollEspn);
loop(15_000, pollHealth);
loop(30_000, compare);
loop(300_000, pollRailway);
void pollHealth();
void pollRailway();
setInterval(() => {
  writeFileSync(`${DIR}/summary.json`, JSON.stringify(summary(), null, 1));
  if (CHECKPOINTS.length && Date.now() >= CHECKPOINTS[0]!) finish(0, `checkpoint ${iso(CHECKPOINTS[0])}`);
}, 60_000);
