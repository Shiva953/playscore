// Records real finished matches from ESPN into a compact replay file (services/oracle/feed/replay/),
// used by the parser tests, the replay source (local stack, app e2e) and nothing else. Only the fields
// the parser reads are kept, and rosters only keep registry players.
//
//   bun scripts/record-espn.ts 20261205 20261206 20261207 [--name weekend-2026-12-05] [--max 14]
import { mkdirSync, writeFileSync } from "node:fs";
import type { CompetitionCode } from "@score/core";
import { ATHLETE, ESPN_COMP, RELEVANT_TEAMS } from "../services/oracle/feed/espn";

const args = process.argv.slice(2);
const flag = (k: string) => {
  const i = args.indexOf(k);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const name = flag("--name") ?? `replay-${args[0]}`;
const max = Number(flag("--max") ?? 14);
const days = args;
const BASE = "https://site.web.api.espn.com/apis/site/v2/sports/soccer";
const get = async (url: string) => {
  const r = await fetch(url, { headers: { "user-agent": "score-oracle/1.0", accept: "application/json" } });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json() as Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
};
// The parser reads the first four; the rest let tests check our event-derived counts against ESPN's totals.
const KEEP_STATS = new Set(["shotsOnTarget", "saves", "foulsCommitted", "offsides", "totalGoals", "goalAssists", "ownGoals", "yellowCards", "redCards", "appearances"]);

const picked: { comp: CompetitionCode; event: unknown; summary: unknown; registry: number }[] = [];
for (const [comp, slug] of Object.entries(ESPN_COMP) as [CompetitionCode, string][]) {
  for (const d of days) {
    const sb = await get(`${BASE}/${slug}/scoreboard?dates=${d}`);
    for (const e of sb.events ?? []) {
      const c = e.competitions?.[0];
      if (!c?.status?.type?.completed) continue;
      const teams = (c.competitors ?? []).map((t: { team: { id: string } }) => String(t.team.id));
      if (!teams.some((t: string) => RELEVANT_TEAMS.has(t))) continue;
      const s = await get(`${BASE}/${slug}/summary?event=${e.id}`);
      let registry = 0;
      const rosters = (s.rosters ?? []).map((r: any) => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
        team: { id: String(r.team?.id), displayName: r.team?.displayName },
        roster: (r.roster ?? [])
          .filter((p: any) => ATHLETE.has(String(p.athlete?.id))) // eslint-disable-line @typescript-eslint/no-explicit-any
          .map((p: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any
            registry++;
            return { starter: !!p.starter, subbedIn: !!p.subbedIn, subbedOut: !!p.subbedOut, athlete: { id: String(p.athlete.id), displayName: p.athlete.displayName }, position: { abbreviation: p.position?.abbreviation }, stats: (p.stats ?? []).filter((x: { name: string }) => KEEP_STATS.has(x.name)).map((x: { name: string; value: number }) => ({ name: x.name, value: x.value })) };
          }),
      }));
      const keyEvents = (s.keyEvents ?? []).map((k: any) => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
        id: k.id,
        type: { type: k.type?.type },
        clock: { value: k.clock?.value },
        team: k.team ? { id: String(k.team.id) } : undefined,
        participants: (k.participants ?? []).map((p: { athlete: { id: string } }) => ({ athlete: { id: String(p.athlete?.id) } })),
        shootout: k.shootout || undefined,
        wallclock: k.wallclock,
      }));
      const event = {
        id: e.id,
        date: e.date,
        competitions: [{ date: c.date, status: c.status, details: new Array((c.details ?? []).length).fill(0), competitors: c.competitors.map((t: any) => ({ homeAway: t.homeAway, score: t.score, team: { id: String(t.team.id), displayName: t.team.displayName } })) }], // eslint-disable-line @typescript-eslint/no-explicit-any
      };
      picked.push({ comp, event, summary: { header: { competitions: [{ status: s.header?.competitions?.[0]?.status }] }, rosters, keyEvents }, registry });
    }
  }
}
picked.sort((a, b) => b.registry - a.registry);
const out = picked.slice(0, max).map((x) => ({ comp: x.comp, event: x.event, summary: x.summary }));
mkdirSync("services/oracle/feed/replay", { recursive: true });
const file = `services/oracle/feed/replay/${name}.json`;
writeFileSync(file, JSON.stringify({ name, recordedAt: new Date().toISOString(), days, matches: out }) + "\n");
console.log(`wrote ${file}: ${out.length} matches (of ${picked.length} with registry players), ${picked.slice(0, max).reduce((a, x) => a + x.registry, 0)} registry player lines`);
