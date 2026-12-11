// B15: the oracle crashing anywhere while settling a round ends, after restarts from what it saved,
// with exactly one RoundResult in the engine, one results entry and one outbox row, and the same payouts
// it first computed. Crashes are injected before or after every step (including a RoundResult that the
// engine applied but whose answer was lost).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { settleRound, type Pending, type SettleDeps } from "../settle";
import type { OracleResult } from "../state";

class Crash extends Error {}

interface Saved {
  round: { round: number; pending?: Pending | null } | null;
  results: OracleResult[];
  outbox: { round: number; resultSeq: number | null }[];
  form: number; // stands for the form/pay history computeResult also updates
}

const STEPS = ["compute", "flush1", "adminBefore", "adminAfter", "record", "flush2"] as const;

async function run(crashes: (typeof STEPS)[number][], seed: number, snapshotLag: number) {
  // The engine may not have taken round 7's snapshot yet: it refuses the result (BadRound, not applied)
  // until it has, `snapshotLag` attempts in.
  const engine = { lastResult: 6, lastSnapshot: snapshotLag > 0 ? 6 : 7, applied: [] as { round: number; payouts: string }[] };
  let saved: Saved = { round: { round: 7 }, results: [], outbox: [], form: 0 };
  let computedPayouts: string | null = null;
  let crashIdx = 0;
  const maybeCrash = (at: (typeof STEPS)[number]) => {
    if (crashes[crashIdx] === at) {
      crashIdx++;
      throw new Crash(at);
    }
  };
  for (let attempt = 0; attempt < 20 && saved.round; attempt++) {
    if (attempt >= snapshotLag) engine.lastSnapshot = 7;
    const mem: Saved = structuredClone(saved); // a fresh process reads the last save
    const r = mem.round!;
    const d: SettleDeps = {
      admin: async (cmd) => {
        maybeCrash("adminBefore");
        const { round, payouts } = cmd.RoundResult;
        if (round !== engine.lastResult + 1 || round > engine.lastSnapshot) throw Object.assign(new Error("BadRound"), { code: "BadRound" });
        engine.lastResult = round;
        engine.applied.push({ round, payouts: JSON.stringify(payouts.map(([p, a]) => [p, String(a)])) });
        maybeCrash("adminAfter"); // applied, answer lost
        return { seq: 100 + engine.applied.length };
      },
      lastResult: async () => engine.lastResult,
      record: (result, resultSeq) => {
        maybeCrash("record");
        mem.results.unshift(result);
        mem.outbox.push({ round: result.round, resultSeq });
      },
      flush: () => {
        maybeCrash(mem.round === null ? "flush2" : "flush1");
        saved = structuredClone(mem);
        if (saved.round?.pending && computedPayouts === null) computedPayouts = JSON.stringify(saved.round.pending.payouts);
      },
    };
    const compute = (): Pending => {
      maybeCrash("compute");
      mem.form++;
      // Results computed on a later attempt could differ (vault moved): use the attempt number to show it.
      return { payouts: [[1001, String(1_000_000 + seed + attempt)]], result: { round: 7, pool: 1 } as OracleResult };
    };
    try {
      await settleRound(r, compute, { recorded: () => (mem.round = null) }, d);
    } catch (e) {
      // A crash, or a refused result (not applied yet): main.ts's tick tries again on the next second.
      if (!(e instanceof Crash) && (e as { code?: string }).code !== "BadRound") throw e;
    }
  }
  return { engine, saved, computedPayouts };
}

describe("settle under crashes", () => {
  it("one RoundResult, one results entry, one outbox row, with the payouts first saved", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom(...STEPS), { maxLength: 6 }), fc.nat(1000), fc.nat(3), async (crashes, seed, lag) => {
        const { engine, saved, computedPayouts } = await run(crashes, seed, lag);
        expect(saved.round).toBeNull();
        expect(engine.applied.length).toBe(1);
        expect(saved.results.length).toBe(1);
        expect(saved.outbox.length).toBe(1);
        expect(saved.form).toBe(1);
        expect(engine.applied[0]!.payouts).toBe(computedPayouts);
      }),
      { numRuns: 400 }
    );
  });
});
