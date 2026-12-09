// Property (I8): for any two views the oracle can produce in a row, applying the patch to the first gives
// exactly the second; a patch never applies to a view it wasn't made from; an unchanged view makes no patch.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyView, compareScores, diffView, EVENTS_KEPT, type PatchableView } from "./live-patch";
import type { LiveScoreView, MatchEventView } from "./types";

const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
const score = (playerId: string) =>
  fc.record({ points: fc.integer({ min: -20, max: 60 }), minutes: fc.integer({ min: 0, max: 90 }), goals: fc.nat(3) }).map(
    (x) => ({ playerId, ticker: playerId, name: playerId, position: "MID", league: "PL", club: "X", bondedAtKickoff: true, playing: true, slot: null, matchMinute: x.minutes, minutes: x.minutes, points: x.points, display: 0, goals: x.goals, assists: 0 }) as LiveScoreView
  );
const scores = fc.subarray(ids).chain((s) => fc.tuple(...s.map(score))).map((xs) => [...xs].sort(compareScores));
const event = (id: string) => ({ id, round: 1, at: 0, slot: "", minute: 1, playerId: null, ticker: null, name: null, club: "X", code: "goal", label: "Goal", points: 6, ranked: true }) as MatchEventView;

/** Views as the oracle builds them: events prepended, some retracted, capped. */
const step = (v: PatchableView) =>
  fc.record({ sc: scores, fresh: fc.nat(5), retract: fc.subarray(v.events.map((e) => e.id)), phase: fc.constantFrom("open", "live", "ended"), extra: fc.option(fc.nat(9), { nil: undefined }) }).map(({ sc, fresh, retract, phase, extra }) => {
    const add = Array.from({ length: fresh }, (_, i) => event(`e${v.seq + 1}-${i}`));
    const events = [...add, ...v.events.filter((e) => !retract.includes(e.id))].slice(0, EVENTS_KEPT);
    const next: PatchableView = { seq: v.seq + 1, scores: sc, events, phase };
    if (extra !== undefined) next.extra = extra;
    return next;
  });

const start: PatchableView = { seq: 1, scores: [], events: [], phase: "open" };
const chain = (n: number) =>
  fc.integer({ min: 1, max: n }).chain((len) => {
    let g: fc.Arbitrary<PatchableView[]> = fc.constant([start]);
    for (let i = 0; i < len; i++) g = g.chain((vs) => step(vs[vs.length - 1]!).map((nv) => [...vs, nv]));
    return g;
  });

describe("live round patches", () => {
  it("apply(prev, diff(prev, next)) == next along any chain of views", () => {
    fc.assert(
      fc.property(chain(25), (views) => {
        let held: PatchableView = views[0]!;
        for (const next of views.slice(1)) {
          const p = diffView(held, next);
          if (!p) {
            expect({ ...next, seq: held.seq }).toEqual(held);
            held = { ...held, seq: next.seq };
            continue;
          }
          const got = applyView(held, p);
          expect(got).toEqual(next);
          held = got!;
        }
      }),
      { numRuns: 150 }
    );
  });

  it("refuses a patch made from another view", () => {
    const next: PatchableView = { ...start, seq: 2, phase: "live" };
    const p = diffView(start, next)!;
    expect(applyView({ ...start, seq: 7 }, p)).toBeNull();
  });

  it("an unchanged view makes no patch", () => {
    fc.assert(
      fc.property(chain(3), (vs) => {
        expect(diffView(vs[vs.length - 1]!, { ...vs[vs.length - 1]!, seq: 99 })).toBeNull();
      })
    );
  });
});
