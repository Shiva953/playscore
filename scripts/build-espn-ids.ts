// Builds services/oracle/feed/espn-ids.json: registry club → ESPN team, registry player → ESPN athlete.
// Matches on normalised names within the player's club roster. Anything not matched exactly is
// printed for review; hand fixes go in OVERRIDES below (never edit the JSON by hand).
//
//   bun scripts/build-espn-ids.ts            (writes the file, prints the review list)
//   bun scripts/build-espn-ids.ts --check    (exit 1 if the file is missing a registry player)
import { readFileSync, writeFileSync } from "node:fs";
import { PLAYERS, type LeagueCode } from "@score/core";

const OUT = "services/oracle/feed/espn-ids.json";
const BASE = "https://site.web.api.espn.com/apis/site/v2/sports/soccer";
export const ESPN_LEAGUE: Record<LeagueCode, string> = { PL: "eng.1", LAL: "esp.1", BUN: "ger.1", SA: "ita.1", L1: "fra.1", ERE: "ned.1", BPL: "bel.1", LPO: "por.1" };

/** Registry club name → ESPN display name, where normalising alone doesn't line them up. */
const CLUB_ALIAS: Record<string, string> = {
  "FC Barcelona": "Barcelona",
  "Athletic Bilbao": "Athletic Club",
  "Atletico Madrid": "Atlético Madrid",
  Inter: "Internazionale",
  "SSC Napoli": "Napoli",
  "AS Roma": "AS Roma",
  "Borussia M'gladbach": "Borussia Mönchengladbach",
  "FC Koln": "FC Cologne",
  "SC Paderborn 07": "SC Paderborn",
  "AS Monaco": "AS Monaco",
  "LOSC Lille": "Lille",
  "Olympique Lyonnais": "Lyon",
  "Olympique de Marseille": "Marseille",
  "RC Lens": "Lens",
  "RC Strasbourg": "Strasbourg",
  "Stade Rennais": "Stade Rennais",
  "AFC Ajax": "Ajax Amsterdam",
  "PSV Eindhoven": "PSV Eindhoven",
  "Royale Union Saint-Gilloise": "Union St.-Gilloise",
  "Sint-Truidense VV": "Sint-Truiden",
  "Sporting CP": "Sporting CP",
};

/** Registry id → ESPN athlete id, for players the matcher can't settle (mononyms, renamed, transferred). */
const OVERRIDES: Record<string, string> = {
  ribeiro: "340900", // ESPN lists him by first name only: "Alexsandro" (Lille)
  greenwood: "276221", // ESPN has him at Fenerbahce (not a covered league): scores 0 until the registry moves him
};

function edits(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]!;
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const t = d[j]!;
      d[j] = Math.min(d[j]! + 1, d[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = t;
    }
  }
  return d[b.length]!;
}

export const norm = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/ø/g, "o")
    .replace(/ß/g, "ss")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\b(fc|cf|ac|as|sc|afc|rc|ssc|vv|cp|club|de|the)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

async function get<T>(url: string): Promise<T> {
  for (let i = 0; ; i++) {
    const r = await fetch(url, { headers: { "user-agent": "score-oracle/1.0", accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
    if (r.ok) return (await r.json()) as T;
    if (i >= 3) throw new Error(`${r.status} ${url}`);
    await new Promise((ok) => setTimeout(ok, 1_000 * (i + 1)));
  }
}

interface Team { id: string; displayName: string; shortDisplayName?: string; name?: string; slug?: string }
interface Athlete { id: string; displayName: string; fullName?: string; shortName?: string; firstName?: string; lastName?: string; position?: { abbreviation?: string } }

async function main(): Promise<void> {
  const check = process.argv.includes("--check");
  if (check) {
    const file = JSON.parse(readFileSync(OUT, "utf8")) as { players: Record<string, unknown> };
    const missing = PLAYERS.filter((p) => !file.players[p.id]);
    const ids = Object.values(file.players).map((x) => (x as { espnId: string }).espnId);
    const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
    if (missing.length || dup.length) {
      console.error(`espn-ids: ${missing.length} registry players unmapped (${missing.map((p) => p.id).join(", ")}); ${dup.length} duplicate ids`);
      process.exit(1);
    }
    console.log(`espn-ids: all ${PLAYERS.length} players mapped, ids unique`);
    return;
  }

  const clubs: Record<string, { league: LeagueCode; espnTeamId: string; espnName: string }> = {};
  const byLeague = new Map<LeagueCode, Team[]>();
  for (const [code, slug] of Object.entries(ESPN_LEAGUE) as [LeagueCode, string][]) {
    const j = await get<{ sports: { leagues: { teams: { team: Team }[] }[] }[] }>(`${BASE}/${slug}/teams`);
    byLeague.set(code, j.sports[0]!.leagues[0]!.teams.map((t) => t.team));
  }
  const review: string[] = [];
  for (const club of [...new Set(PLAYERS.map((p) => `${p.league}|${p.club}`))]) {
    const [league, name] = club.split("|") as [LeagueCode, string];
    const want = norm(CLUB_ALIAS[name] ?? name);
    const teams = byLeague.get(league)!;
    const t = teams.find((x) => norm(x.displayName) === want) ?? teams.find((x) => [x.shortDisplayName, x.name].some((n) => n && norm(n) === want)) ?? teams.find((x) => norm(x.displayName).includes(want) || want.includes(norm(x.displayName)));
    if (!t) {
      review.push(`CLUB ${league} "${name}": no ESPN team (have: ${teams.map((x) => x.displayName).join(", ")})`);
      continue;
    }
    clubs[name] = { league, espnTeamId: t.id, espnName: t.displayName };
  }

  const rosters = new Map<string, Athlete[]>();
  for (const [name, c] of Object.entries(clubs)) {
    const j = await get<{ athletes: Athlete[] }>(`${BASE}/${ESPN_LEAGUE[c.league]}/teams/${c.espnTeamId}/roster`);
    rosters.set(name, j.athletes ?? []);
  }
  const everyone = [...rosters.entries()].flatMap(([club, as]) => as.map((a) => ({ club, a })));

  const players: Record<string, { espnId: string; espnName: string; espnClub: string; how: string }> = {};
  for (const p of PLAYERS) {
    if (OVERRIDES[p.id]) {
      const hit = everyone.find((x) => x.a.id === OVERRIDES[p.id]);
      players[p.id] = { espnId: OVERRIDES[p.id]!, espnName: hit?.a.displayName ?? "?", espnClub: hit?.club ?? "?", how: "override" };
      continue;
    }
    const roster = rosters.get(p.club) ?? [];
    const full = norm(p.name);
    const parts = full.split(" ");
    const last = parts[parts.length - 1]!;
    const names = (a: Athlete) => [a.displayName, a.fullName, a.shortName].filter(Boolean).map((n) => norm(n!));
    const tiers: [string, (a: Athlete) => boolean][] = [
      ["exact", (a) => names(a).includes(full)],
      ["tokens", (a) => names(a).some((n) => parts.every((w) => n.split(" ").includes(w)))],
      ["last", (a) => !!a.lastName && norm(a.lastName) === last && parts.length > 1],
      ["mononym", (a) => parts.length === 1 && names(a).some((n) => n.split(" ").includes(full))],
      // Misspelt in the registry (Raphina, Mbuemo, De Katelaere): one surname within 2 edits, same club.
      ["fuzzy", (a) => names(a).some((n) => { const w = n.split(" "); return edits(w[w.length - 1]!, last) <= 2 && last.length >= 4; })],
    ];
    let found: { a: Athlete; how: string; club: string } | null = null;
    for (const [how, ok] of tiers) {
      const hits = roster.filter(ok);
      if (hits.length === 1) {
        found = { a: hits[0]!, how, club: p.club };
        break;
      }
      if (hits.length > 1) {
        review.push(`AMBIGUOUS ${p.id} "${p.name}" (${p.club}): ${hits.map((h) => `${h.id} ${h.displayName}`).join(" | ")}`);
        break;
      }
    }
    if (!found) {
      // Moved clubs? Look across every roster we loaded, exact name only.
      const hits = everyone.filter((x) => names(x.a).includes(full));
      if (hits.length === 1) found = { a: hits[0]!.a, how: "other-club", club: hits[0]!.club };
    }
    if (!found) {
      if (!review.some((r) => r.includes(` ${p.id} `))) review.push(`MISSING ${p.id} "${p.name}" (${p.club}, ${p.position})`);
      continue;
    }
    if (found.how !== "exact") review.push(`CHECK ${p.id} "${p.name}" → ${found.a.id} "${found.a.displayName}" (${found.club}) [${found.how}]`);
    players[p.id] = { espnId: found.a.id, espnName: found.a.displayName, espnClub: found.club, how: found.how };
  }

  writeFileSync(OUT, JSON.stringify({ builtAt: new Date().toISOString(), clubs, players }, null, 1) + "\n");
  console.log(`wrote ${OUT}: ${Object.keys(clubs).length} clubs, ${Object.keys(players).length}/${PLAYERS.length} players`);
  for (const r of review) console.log(r);
}

await main();
