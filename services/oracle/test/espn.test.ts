// The ESPN parser against real recorded matches, the replay slicer, and the matchday blocks.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PLAYERS_BY_ID } from "@score/core";
import { ATHLETE, blockAt, parseEvent, parseSummary, windowFrom } from "../feed/espn";
import { loadRecording, sliceSummary } from "../feed/replay";

const RECS = ["weekend-2026-12-05", "ucl-2026-11-24"].map(loadRecording);
const MATCHES = RECS.flatMap((r) => r.matches);

function full(m: (typeof MATCHES)[number]) {
  const f = parseEvent(m.event, m.comp)!;
  return { f, data: parseSummary(m.summary, f) };
}

describe("ESPN parser on recorded matches", () => {
  it("has recordings with registry players", () => {
    expect(MATCHES.length).toBeGreaterThanOrEqual(20);
  });

  it("goals, assists, own goals and reds match ESPN's own totals for every registry player", () => {
    let checked = 0;
    for (const m of MATCHES) {
      const { data } = full(m);
      for (const r of m.summary.rosters) {
        for (const p of r.roster) {
          const slug = ATHLETE.get(String(p.athlete.id))!;
          const st = Object.fromEntries(p.stats.map((s: { name: string; value: number }) => [s.name, s.value]));
          const line = data.lines[slug]!;
          expect(line, slug).toBeDefined();
          expect(line.goal ?? 0, `${slug} goals`).toBe(st.totalGoals ?? 0);
          expect(line.assist ?? 0, `${slug} assists`).toBe(st.goalAssists ?? 0);
          expect(line.ownGoal ?? 0, `${slug} own goals`).toBe(st.ownGoals ?? 0);
          expect(line.red ?? 0, `${slug} reds`).toBe(st.redCards ?? 0);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(200);
  });

  it("minutes are 0–90; an unsubstituted starter who wasn't sent off plays 90", () => {
    for (const m of MATCHES) {
      const { data } = full(m);
      for (const r of m.summary.rosters) {
        for (const p of r.roster) {
          const slug = ATHLETE.get(String(p.athlete.id))!;
          const line = data.lines[slug]!;
          expect(line.minutes).toBeGreaterThanOrEqual(0);
          expect(line.minutes).toBeLessThanOrEqual(90);
          if (p.starter && !p.subbedOut && !(line.red ?? 0)) expect(line.minutes, slug).toBe(90);
          if (!p.starter && !p.subbedIn) expect(line.minutes, slug).toBe(0);
        }
      }
    }
  });

  it("clean sheets only for non-forwards who conceded nothing while on the pitch", () => {
    for (const m of MATCHES) {
      const { data } = full(m);
      for (const [slug, line] of Object.entries(data.lines)) {
        if (line.cleanSheet) {
          expect(PLAYERS_BY_ID[slug]!.position).not.toBe("FWD");
          expect(line.goalConceded ?? 0).toBe(0);
          expect(line.minutes).toBeGreaterThan(0);
        }
      }
    }
  });

  it("a keeper who played the whole match conceded the opponent's score", () => {
    let seen = 0;
    for (const m of MATCHES) {
      const { f, data } = full(m);
      for (const r of m.summary.rosters) {
        for (const p of r.roster) {
          const slug = ATHLETE.get(String(p.athlete.id))!;
          if (PLAYERS_BY_ID[slug]!.position !== "GK" || data.lines[slug]!.minutes !== 90) continue;
          const theirs = String(r.team.id) === f.homeId ? f.score[1] : f.score[0];
          // Goals in the 90th minute or later (clock capped at 90) still count against him.
          expect(data.lines[slug]!.goalConceded ?? 0, slug).toBe(theirs);
          seen++;
        }
      }
    }
    expect(seen).toBeGreaterThan(3);
  });

  it("incident ids are unique", () => {
    for (const m of MATCHES) {
      const ids = full(m).data.incidents.map((i) => i.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });
});

describe("replay slices", () => {
  it("are monotone: nothing seen at minute a disappears by minute b, minutes never go down", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: MATCHES.length - 1 }), fc.integer({ min: -1, max: 90 }), fc.integer({ min: -1, max: 90 }), (i, x, y) => {
        const [a, b] = x <= y ? [x, y] : [y, x];
        const m = MATCHES[i]!;
        const f = parseEvent(m.event, m.comp)!;
        const at = (min: number) => parseSummary(sliceSummary(m.summary, min, false), { ...f, state: min < 0 ? "pre" : "live", minute: min });
        const da = at(a);
        const db = at(b);
        const idsB = new Set(db.incidents.map((x) => x.id));
        for (const inc of da.incidents) expect(idsB.has(inc.id)).toBe(true);
        for (const [slug, line] of Object.entries(da.lines)) expect(db.lines[slug]!.minutes).toBeGreaterThanOrEqual(line.minutes);
      }),
      { numRuns: 200 }
    );
  });

  it("the full-time slice is the recorded match", () => {
    for (const m of MATCHES) {
      const f = parseEvent(m.event, m.comp)!;
      expect(parseSummary(sliceSummary(m.summary, 90, true), f).lines).toEqual(parseSummary(m.summary, f).lines);
    }
  });
});

describe("matchday blocks", () => {
  const T = fc.integer({ min: Date.UTC(2026, 0, 1), max: Date.UTC(2030, 0, 1) });
  it("contain the time, start on Fri or Tue 00:00 UTC, and tile time with no gap", () => {
    fc.assert(
      fc.property(T, (t) => {
        const b = blockAt(t);
        expect(b.start).toBeLessThanOrEqual(t);
        expect(t).toBeLessThan(b.end);
        expect(b.start % 86_400_000).toBe(0);
        const dow = new Date(b.start).getUTCDay();
        expect([2, 5]).toContain(dow);
        expect(b.end - b.start).toBe(dow === 5 ? 4 * 86_400_000 : 3 * 86_400_000);
        expect(blockAt(b.end).start).toBe(b.end);
      })
    );
  });

  it("a window keeps only fixtures inside the block with a registry club, once each", () => {
    const fixtures = MATCHES.map((m) => parseEvent(m.event, m.comp)!);
    const b = blockAt(Date.UTC(2026, 11, 5, 12));
    const w = windowFrom(b, [...fixtures, ...fixtures])!;
    expect(w.kind).toBe("league");
    expect(new Set(w.fixtures.map((f) => f.id)).size).toBe(w.fixtures.length);
    for (const f of w.fixtures) expect(f.kickoff >= b.start && f.kickoff < b.end).toBe(true);
  });
});
