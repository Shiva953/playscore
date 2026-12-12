/* eslint-disable @typescript-eslint/no-explicit-any -- ESPN's JSON is undocumented; it is checked field by field here */
// ESPN's public JSON (site.api.espn.com): free, no key, every competition we list. Undocumented, so
// every field is read defensively and a response that doesn't parse is dropped (and counted), never
// applied. The parsers are pure (tested against recorded matches); fetching is separate.
//
// Coverage (12 of the 29 scoring rows): minutes, goal, assist, own goal, yellow, red, penalty missed /
// saved, shot on target, save, foul, offside, goal conceded and clean sheet. The rest count 0.
import { PLAYERS_BY_ID, type CompetitionCode, type EventCode, type StatLine } from "@score/core";
import idsFile from "./espn-ids.json";
import type { Fixture, FixtureState, Incident, MatchData, Source, WindowPlan } from "./types";

export const ESPN_COMP: Record<CompetitionCode, string> = {
  PL: "eng.1",
  LAL: "esp.1",
  BUN: "ger.1",
  SA: "ita.1",
  L1: "fra.1",
  ERE: "ned.1",
  BPL: "bel.1",
  LPO: "por.1",
  UCL: "uefa.champions",
};
const LEAGUES: CompetitionCode[] = ["PL", "LAL", "BUN", "SA", "L1", "ERE", "BPL", "LPO"];
/**
 * The same public API on two hosts. `site.api` sits behind an Akamai rule that answers 403 to cloud
 * IPs (Railway: every request refused since the cutover); `site.web.api` serves identical JSON to
 * them. Requests go to the host that last worked and move on to the next on a refusal or an error.
 * `ESPN_BASE` pins one.
 */
const HOSTS = (process.env.ESPN_BASE ? [process.env.ESPN_BASE] : ["https://site.web.api.espn.com", "https://site.api.espn.com"]).map((h) => `${h.replace(/\/+$/, "")}/apis/site/v2/sports/soccer`);
let hostAt = 0;

// ------------------------------------------------------------------ id map

interface IdsFile {
  clubs: Record<string, { league: string; espnTeamId: string; espnName: string }>;
  players: Record<string, { espnId: string; espnClub: string }>;
}
const IDS = idsFile as unknown as IdsFile;

/** ESPN athlete id → registry player id. */
export const ATHLETE = new Map<string, string>(Object.entries(IDS.players).map(([slug, p]) => [p.espnId, slug]));
/** ESPN team id → registry club name (for clubs that have registry players). */
export const TEAM_CLUB = new Map<string, string>(Object.entries(IDS.clubs).map(([name, c]) => [c.espnTeamId, name]));
/** Teams whose matches count: the club where ESPN has each registry player. */
export const RELEVANT_TEAMS = new Set<string>(Object.values(IDS.players).map((p) => IDS.clubs[p.espnClub]?.espnTeamId).filter((x): x is string => !!x));

/** The ESPN team a registry player plays for (where ESPN lists him), or null. */
export const teamOf = (slug: string): string | null => IDS.clubs[IDS.players[slug]?.espnClub ?? ""]?.espnTeamId ?? null;

/** The registry club name for an ESPN team, or ESPN's own name. */
export const clubName = (teamId: string, fallback: string) => TEAM_CLUB.get(teamId) || fallback;

// ------------------------------------------------------------------ parsing (pure)

const num = (v: unknown, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
/** ESPN's clock is elapsed seconds; it stops at 45:00 and 90:00 (stoppage is display only). */
const minuteOf = (clockSeconds: unknown) => Math.max(0, Math.min(90, Math.floor(num(clockSeconds) / 60)));

export function stateOf(status: any): FixtureState {
  const name = String(status?.type?.name ?? "");
  const state = String(status?.type?.state ?? "");
  if (/POSTPONED|DELAYED|TBD/.test(name)) return "pst";
  if (/CANCEL|ABANDON|SUSPEND|FORFEIT/.test(name)) return "off";
  if (/HALFTIME/.test(name)) return "ht";
  if (state === "in") return "live";
  if (state === "post") return "ft";
  return "pre";
}

/** One scoreboard event → a fixture, or null if it isn't one of ours or doesn't parse. */
export function parseEvent(e: any, comp: CompetitionCode): Fixture | null {
  const c = e?.competitions?.[0];
  const teams: any[] = c?.competitors ?? [];
  const home = teams.find((t) => t?.homeAway === "home") ?? teams[0];
  const away = teams.find((t) => t?.homeAway === "away") ?? teams[1];
  const kickoff = Date.parse(String(c?.date ?? e?.date ?? ""));
  if (!e?.id || !home?.team?.id || !away?.team?.id || !Number.isFinite(kickoff)) return null;
  const status = c?.status ?? e?.status;
  const state = stateOf(status);
  const minute = state === "pre" || state === "pst" || state === "off" ? -1 : state === "ft" ? 90 : state === "ht" ? 45 : minuteOf(status?.clock);
  const score: [number, number] = [num(home.score), num(away.score)];
  const details = (c?.details ?? []).length;
  return {
    id: `espn:${e.id}`,
    comp,
    kickoff,
    homeId: String(home.team.id),
    awayId: String(away.team.id),
    homeName: String(home.team.displayName ?? home.team.name ?? ""),
    awayName: String(away.team.displayName ?? away.team.name ?? ""),
    state,
    minute,
    score,
    sig: `${status?.type?.name}|${minute}|${score.join("-")}|${details}`,
  };
}

export function parseScoreboard(json: any, comp: CompetitionCode): Fixture[] {
  return (json?.events ?? []).map((e: any) => parseEvent(e, comp)).filter((f: Fixture | null): f is Fixture => !!f);
}

const SCORING = (t: string) => t.startsWith("goal") || t === "penalty---scored";

/**
 * A match summary → stat lines for registry players and the timed incidents. `fixture` carries the
 * live minute and state from the scoreboard (the summary header has no clock).
 */
export function parseSummary(json: any, fixture: Fixture): MatchData {
  const events: any[] = (json?.keyEvents ?? []).filter((k: any) => !k?.shootout);
  const rosters: any[] = json?.rosters ?? [];
  const head = json?.header?.competitions?.[0];
  const f: Fixture = { ...fixture };
  if (head?.status) {
    const st = stateOf(head.status);
    // The summary can be ahead of the scoreboard (or behind): take whichever has moved further.
    const order: FixtureState[] = ["pre", "live", "ht", "ft"];
    if (st === "pst" || st === "off" || order.indexOf(st) > order.indexOf(f.state)) f.state = st;
    if (f.state === "ft") f.minute = 90;
    if (f.state === "ht") f.minute = Math.max(f.minute, 45);
  }
  const elapsed = f.state === "ft" ? 90 : Math.max(0, f.minute);

  // Who came on / went off / was sent off, and when (registry players only).
  const subOn = new Map<string, number>();
  const subOff = new Map<string, number>();
  const sentOff = new Map<string, number>();
  const athleteOf = (k: any, i: number) => String(k?.participants?.[i]?.athlete?.id ?? "");
  for (const k of events) {
    const t = String(k?.type?.type ?? "");
    const m = minuteOf(k?.clock?.value);
    if (t === "substitution") {
      const inId = athleteOf(k, 0);
      const outId = athleteOf(k, 1);
      if (inId) subOn.set(inId, m);
      if (outId) subOff.set(outId, m);
    } else if (t === "red-card") {
      const id = athleteOf(k, 0);
      if (id) sentOff.set(id, m);
    }
  }

  // Goals by minute against each team (own goals count against the scorer's team).
  const against = new Map<string, number[]>();
  const teamIds = rosters.map((r) => String(r?.team?.id ?? ""));
  const other = (team: string) => teamIds.find((t) => t && t !== team) ?? "";
  for (const k of events) {
    const t = String(k?.type?.type ?? "");
    if (!(SCORING(t) || t === "own-goal")) continue;
    const scoredFor = String(k?.team?.id ?? "");
    const conceding = other(scoredFor);
    if (conceding) against.set(conceding, [...(against.get(conceding) ?? []), minuteOf(k?.clock?.value)]);
  }

  const lines: Record<string, StatLine> = {};
  const squad: string[] = [];
  const window = new Map<string, { on: number; off: number; team: string; done: boolean }>();
  const keeperOnPitch = (team: string, m: number): string | null => {
    for (const [slug, w] of window) if (w.team === team && PLAYERS_BY_ID[slug]?.position === "GK" && w.on <= m && m <= w.off) return slug;
    return null;
  };
  for (const r of rosters) {
    const team = String(r?.team?.id ?? "");
    for (const p of r?.roster ?? []) {
      const slug = ATHLETE.get(String(p?.athlete?.id ?? ""));
      if (!slug || !PLAYERS_BY_ID[slug]) continue;
      squad.push(slug);
      const aid = String(p.athlete.id);
      const starter = !!p.starter;
      const on = starter ? 0 : subOn.has(aid) ? subOn.get(aid)! : -1;
      if (on < 0) {
        lines[slug] = { minutes: 0 };
        continue;
      }
      const leftAt = Math.min(subOff.get(aid) ?? 99, sentOff.get(aid) ?? 99);
      const off = Math.min(elapsed, leftAt);
      const done = leftAt <= elapsed || f.state === "ft";
      window.set(slug, { on, off, team, done });
      const st: Record<string, number> = {};
      for (const s of p?.stats ?? []) st[String(s?.name)] = num(s?.value);
      const line: StatLine = { minutes: Math.max(0, off - on) };
      const add = (code: EventCode, n: number) => {
        if (n > 0) line[code] = (line[code] ?? 0) + n;
      };
      add("shotOnTarget", st.shotsOnTarget ?? 0);
      add("save", st.saves ?? 0);
      add("foul", st.foulsCommitted ?? 0);
      add("offside", st.offsides ?? 0);
      const conceded = (against.get(team) ?? []).filter((m) => m > on && m <= off).length;
      add("goalConceded", conceded);
      if (done && line.minutes > 0 && conceded === 0 && !sentOff.has(aid) && PLAYERS_BY_ID[slug]!.position !== "FWD") line.cleanSheet = 1;
      lines[slug] = line;
    }
  }

  // Timed events: goals, assists, own goals, cards, penalties (counted here, not from the stats, so
  // the feed and the points always agree).
  const incidents: Incident[] = [];
  const push = (id: string, code: Incident["code"], minute: number, athlete: string, teamId: string) => {
    const slug = athlete ? (ATHLETE.get(athlete) ?? null) : null;
    incidents.push({ id: `${f.id}:${id}`, fixture: f.id, code, minute, player: slug, teamId });
    if (slug && lines[slug] && code !== "kickoff" && code !== "fulltime") lines[slug]![code] = (lines[slug]![code] ?? 0) + 1;
  };
  for (const k of events) {
    const t = String(k?.type?.type ?? "");
    const m = minuteOf(k?.clock?.value);
    const team = String(k?.team?.id ?? "");
    const id = String(k?.id ?? `${t}-${k?.clock?.value}-${athleteOf(k, 0)}`);
    if (t === "kickoff") push(`${id}`, "kickoff", 0, "", "");
    else if (SCORING(t)) {
      push(`${id}:g`, "goal", m, athleteOf(k, 0), team);
      if (athleteOf(k, 1)) push(`${id}:a`, "assist", m, athleteOf(k, 1), team);
    } else if (t === "own-goal") push(`${id}:og`, "ownGoal", m, athleteOf(k, 0), other(team));
    else if (t === "yellow-card") push(`${id}:y`, "yellow", m, athleteOf(k, 0), team);
    else if (t === "red-card") push(`${id}:r`, "red", m, athleteOf(k, 0), team);
    else if (t.startsWith("penalty---")) {
      push(`${id}:pm`, "penaltyMissed", m, athleteOf(k, 0), team);
      if (t === "penalty---saved") {
        const gk = keeperOnPitch(other(team), m);
        if (gk) {
          const athlete = IDS.players[gk]?.espnId ?? "";
          push(`${id}:ps`, "penaltySaved", m, athlete, other(team));
        }
      }
    }
  }
  if (f.state === "ft") incidents.push({ id: `${f.id}:ft`, fixture: f.id, code: "fulltime", minute: 90, player: null, teamId: "" });
  // Clean sheets are their own line in the feed once a player's match is done.
  for (const [slug, w] of window) {
    if (lines[slug]?.cleanSheet) incidents.push({ id: `${f.id}:cs:${slug}`, fixture: f.id, code: "cleanSheet", minute: w.off, player: slug, teamId: w.team });
  }
  return { fixture: f, lines, squad, incidents };
}

// ------------------------------------------------------------------ windows (pure)

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The weekend (Fri 00:00 → Tue 00:00 UTC) or midweek (Tue → Fri) block containing `t`. */
export function blockAt(t: number): { start: number; end: number } {
  const day = Math.floor(t / DAY) * DAY;
  const dow = new Date(day).getUTCDay(); // 0 Sun … 6 Sat
  // Days since the block began: weekend starts Fri (5), midweek starts Tue (2).
  const sinceFri = (dow - 5 + 7) % 7;
  const sinceTue = (dow - 2 + 7) % 7;
  if (sinceFri <= 3) return { start: day - sinceFri * DAY, end: day - sinceFri * DAY + 4 * DAY };
  return { start: day - sinceTue * DAY, end: day - sinceTue * DAY + 3 * DAY };
}

export const ymd = (t: number) => new Date(t).toISOString().slice(0, 10).replace(/-/g, "");

/** Fixtures of the block that count: at least one side is a club with registry players. */
export function windowFrom(block: { start: number; end: number }, all: readonly Fixture[]): WindowPlan | null {
  const seen = new Set<string>();
  const fixtures = all
    .filter((f) => f.kickoff >= block.start && f.kickoff < block.end && (RELEVANT_TEAMS.has(f.homeId) || RELEVANT_TEAMS.has(f.awayId)))
    .filter((f) => (seen.has(f.id) ? false : (seen.add(f.id), true)))
    .sort((a, b) => a.kickoff - b.kickoff || a.id.localeCompare(b.id));
  if (!fixtures.length) return null;
  return { kind: fixtures.some((f) => f.comp === "UCL") ? "ucl" : "league", start: block.start, end: block.end, fixtures };
}

// ------------------------------------------------------------------ fetching

/** Events already timed for `feedStats.lagMs` (each counts once, when first seen). */
const lagSeen = new Set<string>();
export const feedStats = { requests: 0, failures: 0, rejected: 0, lastOkAt: 0, host: "", lagMs: [] as number[] };

/** GET `path` (below the soccer root): the sticky host first, then the others; 3 rounds with backoff. */
export async function get(path: string): Promise<any> {
  feedStats.requests++;
  let last: unknown = null;
  for (let i = 0; i < 3; i++) {
    if (i > 0) await new Promise((ok) => setTimeout(ok, 400 * 2 ** (i - 1) + Math.random() * 300));
    for (let k = 0; k < HOSTS.length; k++) {
      const h = (hostAt + k) % HOSTS.length;
      let r: Response;
      try {
        r = await fetch(`${HOSTS[h]}${path}`, { headers: { "user-agent": "score-oracle/1.0", accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
      } catch (e) {
        last = e;
        continue;
      }
      if (r.ok) {
        const j = await r.json().catch((e) => ((last = e), undefined));
        if (j === undefined) continue;
        hostAt = h;
        feedStats.lastOkAt = Date.now();
        feedStats.host = HOSTS[h]!;
        return j;
      }
      last = new Error(`ESPN ${r.status} from ${new URL(HOSTS[h]!).host}`);
      // A 404 is the same on every host (no such event); anything else may be this host's edge.
      if (r.status === 404) {
        feedStats.failures++;
        throw last;
      }
    }
  }
  feedStats.failures++;
  throw last;
}

export function espnSource(opts: { freezeMs: number; lookaheadBlocks?: number }): Source {
  const day = new Map<string, { at: number; p: Promise<Fixture[]> }>();
  /** Every competition's fixtures on one UTC day; cached briefly so a burst of callers shares it. */
  const fixturesOn = (comp: CompetitionCode, date: string, maxAgeMs: number): Promise<Fixture[]> => {
    const k = `${comp}:${date}`;
    const hit = day.get(k);
    if (hit && Date.now() - hit.at < maxAgeMs) return hit.p;
    const p = get(`/${ESPN_COMP[comp]}/scoreboard?dates=${date}`).then((j) => parseScoreboard(j, comp));
    day.set(k, { at: Date.now(), p });
    p.catch(() => day.delete(k));
    return p;
  };
  return {
    name: "espn",
    clock: "calendar",
    freezeMs: opts.freezeMs,
    async nextWindow(after) {
      let block = blockAt(after);
      for (let i = 0; i < (opts.lookaheadBlocks ?? 4); i++, block = blockAt(block.end)) {
        const days: string[] = [];
        for (let t = block.start; t < block.end; t += DAY) days.push(ymd(t));
        const comps: CompetitionCode[] = [...LEAGUES, "UCL"];
        const all = (await Promise.all(comps.flatMap((c) => days.map((d) => fixturesOn(c, d, 20 * 60_000).catch(() => [] as Fixture[]))))).flat();
        // Kickoffs earlier than `after` belong to an earlier round.
        const w = windowFrom(block, all.filter((f) => f.kickoff >= after));
        if (w) return w;
      }
      return null;
    },
    async refresh(fixtures) {
      const keys = [...new Set(fixtures.map((f) => `${f.comp}|${ymd(f.kickoff)}`))];
      const fresh = new Map<string, Fixture>();
      await Promise.all(
        keys.map(async (k) => {
          const [comp, date] = k.split("|") as [CompetitionCode, string];
          try {
            for (const f of await fixturesOn(comp, date, 2_500)) fresh.set(f.id, f);
          } catch {
            // keep the last known state; the next tick tries again
          }
        })
      );
      return fixtures.map((f) => {
        const n = fresh.get(f.id);
        return n ? { ...n, endedAt: f.endedAt } : f;
      });
    },
    async match(f) {
      const j = await get(`/${ESPN_COMP[f.comp]}/summary?event=${f.id.replace(/^espn:/, "")}`);
      if (!Array.isArray(j?.rosters) && !Array.isArray(j?.keyEvents)) {
        feedStats.rejected++;
        throw new Error(`ESPN summary for ${f.id} has no rosters or events`);
      }
      // How far behind the pitch we learn of an event: its wall clock vs when we first see it. (Not
      // "now vs the newest event", which only grows while nothing happens.)
      if (f.state === "live" || f.state === "ht") {
        for (const k of j?.keyEvents ?? []) {
          const at = Date.parse(k?.wallclock ?? "");
          const key = `${f.id}:${k?.id ?? at}`;
          if (!Number.isFinite(at) || lagSeen.has(key)) continue;
          lagSeen.add(key);
          if (lagSeen.size > 5_000) lagSeen.delete(lagSeen.values().next().value!);
          // An event from before we started watching isn't news: skip what is already minutes old.
          const lag = Date.now() - at;
          if (lag < 10 * 60_000) {
            feedStats.lagMs.push(lag);
            if (feedStats.lagMs.length > 200) feedStats.lagMs.shift();
          }
        }
      }
      return parseSummary(j, f);
    },
  };
}
