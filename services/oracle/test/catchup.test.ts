// ESPN's scoreboard runs ahead of its match detail (seen 12 Dec: goals 15–80 s apart). While the detail
// is behind, the oracle fetches it every 3 s instead of every 20 s, for at most 3 minutes; once it
// catches up the normal cadence returns. Properties, for any lag and any number of goals:
//   - the goal reaches the oracle within 3 s (+1 s tick) of the detail listing it;
//   - a detail that never lists the goal is not fetched every 3 s for more than ~3 minutes;
//   - in a quiet match (detail up to date) fetches stay at one per 20 s.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { RoundMachine, type Deps, type Round } from "../rounds";
import type { Fixture, MatchData, Source } from "../feed/types";

const KO = Date.UTC(2026, 11, 12, 14, 30);

function setup(goals: number, listAfterMs: number | null) {
  let t = KO + 10 * 60_000;
  const fx = (): Fixture => ({ id: "espn:1", comp: "PL", kickoff: KO, homeId: "1", awayId: "2", homeName: "A", awayName: "B", state: "live", minute: 10, score: [goals, 0], sig: `live|10|${goals}-0|${goals}` });
  const goalAt = t; // the scoreboard shows the goal(s) now
  const fetches: number[] = [];
  const source: Source = {
    name: "espn",
    clock: "calendar",
    freezeMs: 0,
    nextWindow: async () => null,
    refresh: async () => [fx()],
    match: async (f): Promise<MatchData> => {
      fetches.push(t);
      const listed = listAfterMs !== null && t - goalAt >= listAfterMs;
      const incidents = [
        { id: "k1", fixture: f.id, code: "kickoff" as const, minute: 0, player: null, teamId: "" },
        ...(listed ? Array.from({ length: goals }, (_, i) => ({ id: `e${i}:g`, fixture: f.id, code: "goal" as const, minute: 9, player: null, teamId: "1" })) : []),
      ];
      return { fixture: { ...f }, lines: {}, squad: [], incidents };
    },
  };
  const r: Round = {
    v: 2, round: 1, stage: "live", source: "espn", planFrom: 0, plannedAt: 0, replanAt: 0, kind: "league", start: 0, end: 0,
    fixtures: [fx()], lockAt: KO - 60_000, bondedAtKickoff: [],
    // Fetched a moment before the goal: up to date then (0 goals, kicked off).
    matches: { "espn:1": { fixture: { ...fx(), score: [0, 0], sig: "live|10|0-0|0" }, lines: {}, squad: [], seen: ["k1"], fetchedAt: t - 1_000, kicked: true } },
    feed: [], finalAt: null, freezeAt: null,
  };
  const deps: Deps = { now: () => t, source, lockLeadMs: 60_000, admin: async () => ({ seq: 1 }), engine: async () => ({ lastSnapshot: 1, lastResult: 0 }), snapshotPlayers: async () => [], touch: () => {}, log: () => {}, warn: () => {}, emit: () => {} };
  const m = new RoundMachine([r], deps);
  return {
    r, fetches, goalAt,
    async runFor(ms: number) {
      for (const end = t + ms; t < end; ) {
        t += 1_000;
        await m.poll();
      }
    },
  };
}

const goalsSeen = (r: Round) => r.matches["espn:1"]!.seen.filter((id) => id.endsWith(":g")).length;

describe("B28 · match detail behind the scoreboard is fetched every 3 s, not 20 s (found by the live watch, 12 Dec)", () => {
  it("the goal arrives within 4 s of the detail listing it", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 0, max: 120_000 }), async (goals, lag) => {
        const s = setup(goals, lag);
        await s.runFor(lag + 10_000);
        expect(goalsSeen(s.r)).toBe(goals);
        const caught = s.fetches.find((x) => x - s.goalAt >= lag)!;
        expect(caught - (s.goalAt + lag)).toBeLessThanOrEqual(4_000);
      }),
      { numRuns: 60 }
    );
  });

  it("a detail that never lists the goal is not hammered past ~3 minutes", async () => {
    const s = setup(1, null);
    await s.runFor(10 * 60_000);
    const fast = s.fetches.filter((x) => x - s.goalAt <= 3 * 60_000 + 1_000).length;
    const after = s.fetches.filter((x) => x - s.goalAt > 3 * 60_000 + 1_000);
    expect(fast).toBeGreaterThanOrEqual(50);
    // After the catch-up window: back to one fetch per 20 s.
    for (let i = 1; i < after.length; i++) expect(after[i]! - after[i - 1]!).toBeGreaterThanOrEqual(20_000);
  });

  it("a quiet, up-to-date match stays at one fetch per 20 s", async () => {
    const s = setup(0, 0);
    await s.runFor(5 * 60_000);
    for (let i = 1; i < s.fetches.length; i++) expect(s.fetches[i]! - s.fetches[i - 1]!).toBeGreaterThanOrEqual(20_000);
  });
});
