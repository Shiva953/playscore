// B16: a crash anywhere in a faucet request never hands out more than the daily limit. Each request
// takes a use, saves (fsync), mints, then settles the use; the process can die between any two steps,
// and only what was saved survives.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DAY_MS, settleUse, takeUse, type FaucetRecord } from "../faucet-ledger";

type Step = { dt: number; crashAt: "none" | "beforeSave" | "afterSave" | "afterMint"; mint: "sent" | "failed" | "unknown" };

describe("faucet ledger", () => {
  it("mints that landed in any 24 h ≤ the limit, across crashes and failed mints", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 6 }),
        fc.array(fc.record({ dt: fc.integer({ min: 0, max: 6 * 3_600_000 }), crashAt: fc.constantFrom("none", "beforeSave", "afterSave", "afterMint"), mint: fc.constantFrom("sent", "failed", "unknown") }), { maxLength: 60 }),
        (limit, steps: Step[]) => {
          let saved: FaucetRecord = { total: 0, times: [] };
          let now = 1_800_000_000_000;
          const landed: number[] = [];
          for (const s of steps) {
            now += s.dt;
            const rec: FaucetRecord = structuredClone(saved); // a (re)started process reads what was saved
            if (!takeUse(rec, now, limit)) continue;
            if (s.crashAt === "beforeSave") continue;
            saved = structuredClone(rec); // flushNow before minting
            if (s.crashAt === "afterSave") continue;
            // the mint: "unknown" may or may not have landed; count it as landed (worst case)
            if (s.mint !== "failed") landed.push(now);
            if (s.crashAt === "afterMint") continue;
            settleUse(rec, now, s.mint, 1_000);
            saved = structuredClone(rec);
          }
          for (const t of landed) expect(landed.filter((x) => x > t - DAY_MS && x <= t).length).toBeLessThanOrEqual(limit);
        }
      ),
      { numRuns: 500 }
    );
  });

  it("a failed mint gives back exactly its own use", () => {
    const rec: FaucetRecord = { total: 0, times: [] };
    takeUse(rec, 10, 5);
    takeUse(rec, 20, 5);
    settleUse(rec, 10, "failed", 1);
    expect(rec.times).toEqual([20]);
  });
});
