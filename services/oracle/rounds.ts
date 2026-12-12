// The round lifecycle, explicit. One round = one matchday window (a real weekend or midweek block, or a
// compressed replay). Each stage holds only what is valid in it; the app's phase is derived from it.
//
//   planned ──PublishCalendar──► published ──lock reached, Snapshot──► live ──all fixtures done──► final
//      ──freeze (last full time + freezeMs), final fetch──► computed (fsynced) ──RoundResult──► (settled: removed)
//
// The engine side is idempotent: a calendar already published (Locked), a snapshot already taken or a
// result already applied (BadRound) all mean "done", so a crash at any point resumes from the stored stage.
// Kickoff snapshots no longer depend on this process: the engine's sequencer takes them at the lock.
import { COEFFICIENTS, PLAYERS_BY_ID, eventValue, scorePoints, type EventCode, type RankEntry, type RoundPhase, type StatLine, type WindowKind } from "@score/core";
import { DONE, type Fixture, type Incident, type MatchData, type Source } from "./feed/types";
import type { OracleResult } from "./state";

export type Stage = "planned" | "published" | "live" | "final" | "computed";

export interface MatchState {
  fixture: Fixture;
  lines: Record<string, StatLine>;
  squad: string[];
  /** Incident ids seen so far (their views are in `events`). */
  seen: string[];
  fetchedAt: number;
  /** The detail lists the kickoff (absent in state saved before 12 Dec: read as yes). */
  kicked?: boolean;
}

export interface FeedEvent {
  id: string;
  fixture: string;
  code: Incident["code"];
  minute: number;
  player: string | null;
  teamId: string;
  at: number;
}

export interface Round {
  v: 2;
  round: number;
  stage: Stage;
  source: string;
  /** Where planning started: the previous window's end, or the cutover time. */
  planFrom: number;
  plannedAt: number;
  replanAt: number;
  kind: WindowKind;
  start: number;
  end: number;
  fixtures: Fixture[];
  /** Calendar lock (ms, whole seconds): first kickoff − lead. */
  lockAt: number;
  /** Registry ids bonded at the kickoff snapshot. */
  bondedAtKickoff: string[] | null;
  matches: Record<string, MatchState>;
  /** Feed lines, newest first. */
  feed: FeedEvent[];
  finalAt: number | null;
  freezeAt: number | null;
  /** Computed result, saved before RoundResult is sent (computed → sent → recorded). */
  pending?: { payouts: [number, string][]; result: OracleResult } | null;
  lastRefresh?: number;
}

export const phaseOf = (r: Round): RoundPhase => (r.stage === "planned" || r.stage === "published" ? "open" : r.stage === "live" ? "live" : "ended");

const FEED_KEPT = 80;
const LIVE_EVERY = 20_000;
const FT_EVERY = 10 * 60_000;
const LINEUP_EVERY = 2 * 60_000;
const REFRESH_EVERY = 3_000;
/**
 * ESPN's scoreboard runs ahead of its match detail: a goal shows on the scoreboard 15–80 s before the
 * detail lists it. While the detail is behind (fewer goals than the score, or no kickoff in a match
 * in play), fetch it this often instead of every LIVE_EVERY, for at most CATCHUP_FOR.
 */
const CATCHUP_EVERY = 3_000;
const CATCHUP_FOR = 3 * 60_000;
const goalsIn = (m: MatchState) => m.seen.filter((id) => id.endsWith(":g") || id.endsWith(":og")).length;
/** The detail doesn't yet show what the scoreboard does. */
export const detailBehind = (f: Fixture, m: MatchState) =>
  (f.state === "live" || f.state === "ht") && (goalsIn(m) < f.score[0] + f.score[1] || m.kicked === false);
/** A fixture still "in play" this long after kickoff is stale feed data: treat it as over. */
const STALE_MS = 5 * 3_600_000;

/** Stat increases worth a line in the feed, beyond the timed events (ESPN gives these as counts). */
const COUNTED: EventCode[] = ["shotOnTarget", "save"];

/** Every incident a match state implies, with stable ids: timed events plus one line per counted stat. */
export function incidentsOf(md: MatchData): Incident[] {
  const out = [...md.incidents];
  for (const [slug, line] of Object.entries(md.lines)) {
    for (const code of COUNTED) {
      for (let n = 1; n <= (line[code] ?? 0); n++) out.push({ id: `${md.fixture.id}:${slug}:${code}:${n}`, fixture: md.fixture.id, code, minute: Math.max(0, md.fixture.minute), player: slug, teamId: "" });
    }
  }
  return out;
}

/** Points, goals, assists and minutes per player across the round's matches (coefficient of each match). */
export function totals(r: Round): Map<string, { points: number; goals: number; assists: number; minutes: number; ucl: boolean; line: StatLine }> {
  const out = new Map<string, { points: number; goals: number; assists: number; minutes: number; ucl: boolean; line: StatLine }>();
  for (const m of Object.values(r.matches)) {
    const coef = COEFFICIENTS[m.fixture.comp];
    for (const [slug, line] of Object.entries(m.lines)) {
      const pr = PLAYERS_BY_ID[slug];
      if (!pr) continue;
      const t = out.get(slug) ?? { points: 0, goals: 0, assists: 0, minutes: 0, ucl: false, line: { minutes: 0 } };
      t.points += scorePoints(line, pr.position, coef);
      t.goals += line.goal ?? 0;
      t.assists += line.assist ?? 0;
      t.minutes += line.minutes;
      if (m.fixture.comp === "UCL" && line.minutes > 0) t.ucl = true;
      for (const [k, v] of Object.entries(line)) if (typeof v === "number") (t.line as Record<string, number>)[k] = ((t.line as Record<string, number>)[k] ?? 0) + v;
      out.set(slug, t);
    }
  }
  return out;
}

/**
 * The ranked entries a settlement pays on: only players bonded at the kickoff snapshot, only real
 * match data. Throws rather than fall back to anything else (I2/I3).
 */
export function settlementEntries(r: Round): RankEntry[] {
  if (r.stage !== "final" && r.stage !== "computed") throw new Error(`round ${r.round}: settling in stage ${r.stage}`);
  if (!r.bondedAtKickoff) throw new Error(`round ${r.round}: no kickoff snapshot`);
  const t = totals(r);
  return r.bondedAtKickoff
    .filter((id) => PLAYERS_BY_ID[id] && t.has(id))
    .map((id) => {
      const x = t.get(id)!;
      const pr = PLAYERS_BY_ID[id]!;
      return { playerId: id, position: pr.position, league: pr.league, points: x.points, goals: x.goals, assists: x.assists, minutes: x.minutes, ucl: x.ucl };
    });
}

/** Points a feed line is worth to its player (coefficient of the match; clean sheet scaled by minutes). */
export function feedPoints(r: Round, e: FeedEvent): number {
  if (!e.player || e.code === "kickoff" || e.code === "fulltime") return 0;
  const pr = PLAYERS_BY_ID[e.player];
  const m = r.matches[e.fixture];
  if (!pr || !m) return 0;
  const minutes = m.lines[e.player]?.minutes ?? 90;
  const factor = e.code === "cleanSheet" ? Math.min(1, minutes / 90) : 1;
  return eventValue(e.code, pr.position) * COEFFICIENTS[m.fixture.comp] * factor;
}

export interface Deps {
  now(): number;
  source: Source;
  /** Lead between the calendar lock and the first kickoff. */
  lockLeadMs: number;
  admin(cmd: Record<string, unknown>): Promise<{ seq: number }>;
  /** The engine's round counters, read fresh (one request). */
  engine(): Promise<{ lastSnapshot: number; lastResult: number }>;
  /** Registry ids of the players in the engine's kickoff snapshot for `round`. */
  snapshotPlayers(round: number): Promise<string[]>;
  touch(): void;
  log(msg: string): void;
  warn(msg: string): void;
  /** Phase changes, kickoff and new feed lines, for the app. */
  emit(msg: Record<string, unknown>): void;
}

const STATE_ORDER = ["pre", "live", "ht", "ft", "pst", "off"];

const codeOf = (e: unknown) => (e as { code?: string })?.code;

export class RoundMachine {
  private planTry = 0;
  private polling = false;
  private retryAt = new Map<string, number>();
  /** Fixture → when its detail first fell behind the scoreboard (catch-up stops after CATCHUP_FOR). */
  private behind = new Map<string, number>();
  constructor(
    readonly rounds: Round[],
    private d: Deps
  ) {}

  /** The round the app shows: one in play, else one waiting for its freeze, else the next one. */
  focus(): Round | null {
    return this.rounds.find((r) => r.stage === "live") ?? this.rounds.find((r) => r.stage === "final" || r.stage === "computed") ?? this.rounds.find((r) => r.stage === "planned" || r.stage === "published") ?? null;
  }

  /** Plan the next round once the last one is under way (its lock may come before this one's freeze). */
  async plan(): Promise<void> {
    const now = this.d.now();
    const last = this.rounds[this.rounds.length - 1];
    if (last && (last.stage === "planned" || last.stage === "published")) return;
    if (now < this.planTry) return;
    const { lastResult } = await this.d.engine();
    const round = last ? last.round + 1 : lastResult + 1;
    const planFrom = last ? last.end : now;
    const w = await this.d.source.nextWindow(planFrom);
    if (!w) {
      this.planTry = now + (this.d.source.name === "espn" ? 30 * 60_000 : 5_000);
      return;
    }
    const first = w.fixtures[0]!.kickoff;
    const r: Round = {
      v: 2,
      round,
      stage: "planned",
      source: this.d.source.name,
      planFrom,
      plannedAt: now,
      replanAt: now + 30 * 60_000,
      kind: w.kind,
      start: w.start,
      end: w.end,
      fixtures: w.fixtures,
      lockAt: Math.floor(Math.max(now + 5_000, first - this.d.lockLeadMs) / 1000) * 1000,
      bondedAtKickoff: null,
      matches: {},
      feed: [],
      finalAt: null,
      freezeAt: null,
    };
    this.rounds.push(r);
    this.d.touch();
    this.d.log(`round ${round}: planned ${w.kind} window, ${w.fixtures.length} fixtures, lock ${new Date(r.lockAt).toISOString()}`);
    this.d.emit({ type: "phase", round, phase: "open" });
  }

  /** Calendar, re-planning before the lock, and the lock itself. Cheap; runs every second. */
  async advance(): Promise<void> {
    const now = this.d.now();
    for (const r of this.rounds) {
      if (r.stage === "planned") await this.publish(r);
      else if (r.stage === "published") {
        if (now < r.lockAt - 5 * 60_000 && now >= r.replanAt && r.source === "espn") await this.replan(r);
        if (now >= r.lockAt) await this.lock(r);
      } else if (r.stage === "live") {
        const open = r.fixtures.filter((f) => !DONE.includes(f.state));
        for (const f of open) {
          if (now - f.kickoff > STALE_MS) {
            this.d.warn(`round ${r.round}: ${f.id} still "${f.state}" ${Math.round((now - f.kickoff) / 3_600_000)} h after kickoff; treating it as over`);
            f.state = "off";
            f.endedAt = now;
          }
        }
        if (r.fixtures.every((f) => DONE.includes(f.state))) {
          r.finalAt = Math.max(...r.fixtures.map((f) => f.endedAt ?? now));
          r.freezeAt = r.finalAt + this.d.source.freezeMs;
          r.stage = "final";
          this.d.touch();
          this.d.log(`round ${r.round}: every match is over; stats final at ${new Date(r.freezeAt).toISOString()}`);
          this.d.emit({ type: "phase", round: r.round, phase: "ended" });
        }
      }
    }
  }

  private async publish(r: Round): Promise<void> {
    const lockTs = BigInt(Math.floor(r.lockAt / 1000));
    try {
      await this.d.admin({ PublishCalendar: { round: r.round, lockTs } });
    } catch (e) {
      const code = codeOf(e);
      // Locked: an earlier calendar for this round has already passed its lock. BadRound: the round is
      // already snapshotted. Either way the kickoff has happened for the engine: lock now.
      if (code !== "Locked" && code !== "BadRound") throw e;
      r.lockAt = Math.min(r.lockAt, this.d.now());
    }
    r.stage = "published";
    this.d.touch();
  }

  private async replan(r: Round): Promise<void> {
    r.replanAt = this.d.now() + 30 * 60_000;
    const w = await this.d.source.nextWindow(r.planFrom).catch(() => null);
    if (!w) return;
    const lockAt = Math.floor(Math.max(this.d.now() + 5_000, w.fixtures[0]!.kickoff - this.d.lockLeadMs) / 1000) * 1000;
    r.fixtures = w.fixtures;
    r.kind = w.kind;
    if (lockAt !== r.lockAt && lockAt > this.d.now() + 2 * 60_000) {
      r.lockAt = lockAt;
      r.stage = "planned"; // re-publish the moved kickoff
      this.d.log(`round ${r.round}: first kickoff moved; lock now ${new Date(lockAt).toISOString()}`);
    }
    this.d.touch();
  }

  private async lock(r: Round): Promise<void> {
    try {
      await this.d.admin({ Snapshot: { round: r.round } });
    } catch (e) {
      // The sequencer takes the snapshot itself at the lock; ours is then a no-op. Any other BadRound
      // (a gap in the rounds) is a real fault and must not pass as done.
      if (!(codeOf(e) === "BadRound" && (await this.d.engine()).lastSnapshot >= r.round)) throw e;
    }
    r.bondedAtKickoff = await this.d.snapshotPlayers(r.round);
    r.stage = "live";
    this.d.touch();
    this.d.log(`round ${r.round}: kickoff, ${r.bondedAtKickoff.length} players bonded at the snapshot`);
    this.d.emit({ type: "snapshot", round: r.round });
    this.d.emit({ type: "phase", round: r.round, phase: "live" });
  }

  /**
   * Fixture states (scoreboards, every 3 s for fixtures that are on or about to be) and match data (on a
   * change, every 20 s while in play, every 2 min for line-ups in the hour before kickoff, every 10 min
   * after full time, and once more after the freeze). Runs on its own loop so a slow provider never
   * holds up the calendar. A failed fetch is retried after 15 s.
   */
  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const now = this.d.now();
      for (const r of this.rounds) {
        const soon = r.fixtures[0] !== undefined && r.fixtures[0].kickoff - now < 60 * 60_000;
        if (r.stage === "planned" || r.stage === "computed" || (r.stage === "published" && !soon)) continue;
        if (r.stage === "final" && this.settleReady(r)) continue;
        const active = r.fixtures.filter((f) => !DONE.includes(f.state) && f.kickoff - now < 60 * 60_000);
        if (active.length && now - (r.lastRefresh ?? 0) >= REFRESH_EVERY) {
          r.lastRefresh = now;
          const fresh = new Map((await this.d.source.refresh(active)).map((f) => [f.id, f]));
          r.fixtures = r.fixtures.map((f) => {
            const n = fresh.get(f.id);
            if (!n) return f;
            return { ...n, endedAt: f.endedAt ?? (DONE.includes(n.state) ? now : undefined) };
          });
        }
        const due = r.fixtures.filter((f) => {
          if ((this.retryAt.get(f.id) ?? 0) > now) return false;
          const m = r.matches[f.id];
          const age = now - (m?.fetchedAt ?? 0);
          if (f.state === "pst" || f.state === "off") return false;
          if (!m) return f.state !== "pre" || f.kickoff - now < 60 * 60_000;
          if (m.fixture.sig !== f.sig && f.state !== "pre") return true;
          if (!detailBehind(f, m)) this.behind.delete(f.id);
          else {
            const since = this.behind.get(f.id) ?? now;
            this.behind.set(f.id, since);
            if (age >= CATCHUP_EVERY && now - since < CATCHUP_FOR) return true;
          }
          if (f.state === "live" || f.state === "ht") return age >= LIVE_EVERY;
          if (f.state === "pre") return f.kickoff - now < 60 * 60_000 && age >= LINEUP_EVERY;
          if (r.freezeAt !== null && now >= r.freezeAt && m.fetchedAt < r.freezeAt) return true;
          return age >= FT_EVERY;
        });
        for (let i = 0; i < due.length; i += 6) {
          await Promise.all(
            due.slice(i, i + 6).map(async (f) => {
              try {
                this.apply(r, await this.d.source.match(f));
                this.retryAt.delete(f.id);
              } catch (e) {
                this.retryAt.set(f.id, this.d.now() + 15_000);
                this.d.warn(`match ${f.id}: ${(e as Error).message}`);
              }
            })
          );
        }
      }
    } finally {
      this.polling = false;
    }
  }

  /** New match data: keep the lines, add feed lines for new incidents, drop retracted ones. */
  apply(r: Round, md: MatchData): FeedEvent[] {
    const now = this.d.now();
    const prev = r.matches[md.fixture.id];
    const all = incidentsOf(md);
    const had = new Set(prev?.seen ?? []);
    const next = new Set(all.map((i) => i.id));
    // Feed lines are for players we list (and each match's kickoff and full time); the rest only count as seen.
    const fresh: FeedEvent[] = all.filter((i) => !had.has(i.id) && (i.player || i.code === "kickoff" || i.code === "fulltime")).map((i) => ({ ...i, at: now }));
    const gone = [...had].filter((id) => !next.has(id));
    r.matches[md.fixture.id] = { fixture: md.fixture, lines: md.lines, squad: md.squad, seen: [...next], fetchedAt: now, kicked: all.some((i) => i.code === "kickoff") };
    const fi = r.fixtures.findIndex((f) => f.id === md.fixture.id);
    if (fi >= 0) {
      const was = r.fixtures[fi]!;
      // The summary can be ahead of the scoreboard; never let a fixture go back (ft → live).
      const ahead = STATE_ORDER.indexOf(md.fixture.state) >= STATE_ORDER.indexOf(was.state);
      r.fixtures[fi] = ahead ? { ...md.fixture, sig: was.sig, endedAt: was.endedAt ?? (DONE.includes(md.fixture.state) ? now : undefined) } : was;
    }
    if (fresh.length || gone.length) {
      const goneSet = new Set(gone);
      fresh.sort((a, b) => a.minute - b.minute);
      r.feed = [...fresh.reverse(), ...r.feed.filter((e) => !goneSet.has(e.id))].slice(0, FEED_KEPT);
      if (gone.length) this.d.log(`round ${r.round}: ${gone.length} feed line(s) withdrawn by the provider in ${md.fixture.id}`);
    }
    this.d.touch();
    return fresh;
  }

  /**
   * Final data is in: the freeze has passed and every fixture that was played has been fetched after it,
   * at full time. Until then the round waits (I2/I3: never settle from anything but real final data).
   */
  settleReady(r: Round): boolean {
    if (r.stage === "computed") return true;
    if (r.stage !== "final" || r.freezeAt === null || this.d.now() < r.freezeAt) return false;
    return r.fixtures.every((f) => {
      if (f.state === "pst" || f.state === "off") return true;
      const m = r.matches[f.id];
      return !!m && m.fetchedAt >= r.freezeAt! && m.fixture.state === "ft";
    });
  }

  /** The next round to settle, if it is ready: rounds settle in order. */
  due(lastResult: number): Round | null {
    const r = this.rounds.find((x) => x.round === lastResult + 1);
    return r && this.settleReady(r) ? r : null;
  }

  remove(r: Round): void {
    const i = this.rounds.indexOf(r);
    if (i >= 0) this.rounds.splice(i, 1);
    this.d.touch();
  }
}
