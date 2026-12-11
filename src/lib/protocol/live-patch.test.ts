// Property (I8): for any two views the oracle can produce in a row, applying the patch to the first gives
// exactly the second; a patch never applies to a view it wasn't made from; an unchanged view makes no patch.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyView, compareScores, diffView, EVENTS_KEPT, type PatchableView } from "./live-patch";
import { settleLoad } from "./api/client";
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

// The client's round state machine (client.ts loadRound / onRoundPatch): patches arrive in order and some
// are lost; loads start, are served at some later server state, and land late. The round held is always one
// the server published, and never goes back once a later one is on screen.
describe("held round under loads and patches", () => {
  type Ev = { k: "advance"; lose: boolean } | { k: "start" } | { k: "serve" } | { k: "land" };
  const ev = fc.oneof(
    { weight: 4, arbitrary: fc.boolean().map((lose) => ({ k: "advance", lose }) as Ev) },
    { weight: 2, arbitrary: fc.constant({ k: "start" } as Ev) },
    { weight: 2, arbitrary: fc.constant({ k: "serve" } as Ev) },
    { weight: 2, arbitrary: fc.constant({ k: "land" } as Ev) }
  );
  it("holds a published round, never going back", () => {
    fc.assert(
      fc.property(chain(30), fc.array(ev, { minLength: 1, maxLength: 80 }), (raw, evs) => {
        // What the oracle publishes: only views that changed, numbered 1, 2, 3...
        const pub: PatchableView[] = [raw[0]!];
        for (const v of raw.slice(1)) {
          const last = pub[pub.length - 1]!;
          const n = { ...v, seq: last.seq + 1 };
          if (diffView(last, n)) pub.push(n);
        }
        let at = 0; // server's current view
        let held: PatchableView | null = null;
        let early: Parameters<typeof settleLoad>[3] = [];
        let applied = 0;
        const loads: { applied0: number; body: PatchableView | null }[] = [{ applied0: 0, body: null }];
        let seen = 0;
        for (const e of evs) {
          if (e.k === "advance" && at + 1 < pub.length) {
            const patch = diffView(pub[at]!, pub[at + 1]!)!;
            at++;
            if (e.lose) continue;
            const next: PatchableView | null = held ? applyView(held, patch) : null;
            if (!next) {
              if (!held || patch.from > held.seq) early = [...early, patch].slice(-16);
              if (held) loads.push({ applied0: applied, body: null }); // "clock" → refetch
              continue;
            }
            applied++;
            held = next;
          } else if (e.k === "start") loads.push({ applied0: applied, body: null });
          else if (e.k === "serve") {
            const l = loads.find((x) => x.body === null);
            if (l) l.body = structuredClone(pub[at]!);
          } else if (e.k === "land") {
            const i = loads.findIndex((x) => x.body !== null);
            if (i < 0) continue;
            const [l] = loads.splice(i, 1);
            const next: PatchableView = settleLoad(held as never, l!.body as never, applied !== l!.applied0, early as never) as unknown as PatchableView;
            if (next !== held && next.seq > l!.body!.seq) applied++;
            held = next;
            early = [];
          }
          if (held) {
            expect(held).toEqual(pub[held.seq - 1]);
            expect(held.seq).toBeGreaterThanOrEqual(seen);
            seen = held.seq;
          }
        }
      }),
      { numRuns: 400 }
    );
  });

  it("a restarted oracle (seq from 1 again) is taken, not ignored as old", () => {
    const old: PatchableView = { seq: 40, scores: [], events: [], phase: "live" };
    const fresh: PatchableView = { seq: 2, scores: [], events: [], phase: "live" };
    expect(settleLoad(old as never, fresh as never, false, [])).toEqual(fresh);
  });
});

