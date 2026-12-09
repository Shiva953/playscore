// The round machine end to end on recorded real matches, against a model of the engine's round rules
// (rounds.rs): calendar → snapshot at the lock → final data → result, in order, with the oracle
// restarted from its saved state at random points. Properties:
//   - every round reaches the engine exactly once, in order (snapshot n, then result n);
//   - no round settles before its freeze, or with any played fixture not fetched after it (I2/I3);
//   - settlement pays only players bonded at the kickoff snapshot;
//   - a restart from saved state (JSON round trip) at any tick changes none of the above.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PLAYERS } from "@score/core";
import { replaySource } from "../feed/replay";
import { RoundMachine, settlementEntries, type Deps, type Round } from "../rounds";

class EngineModel {
  calendar = new Map<number, number>();
  lastSnapshot = 0;
  lastResult = 0;
  log: string[] = [];
  constructor(private now: () => number) {}
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- commands as JSON
  admin(cmd: Record<string, any>): Promise<{ seq: number }> {
    const ts = Math.floor(this.now() / 1000);
    const fail = (code: string) => Promise.reject(Object.assign(new Error(code), { code }));
    // The sequencer's own kickoff snapshot (core.rs due_snapshot) runs before any command.
    const due = this.calendar.get(this.lastSnapshot + 1);
    if (due !== undefined && ts >= due) {
      this.lastSnapshot++;
      this.log.push(`snapshot ${this.lastSnapshot}`);
    }
    if (cmd.PublishCalendar) {
      const { round, lockTs } = cmd.PublishCalendar;
      const lock = Number(lockTs);
      if (round <= this.lastSnapshot) return fail("BadRound");
      const old = this.calendar.get(round);
      if (old !== undefined && ts >= old) return fail("Locked");
      if (lock <= ts) return fail("BadRound");
      this.calendar.set(round, lock);
    } else if (cmd.Snapshot) {
      const { round } = cmd.Snapshot;
      const lock = this.calendar.get(round);
      if (round !== this.lastSnapshot + 1 || lock === undefined || ts < lock) return fail("BadRound");
      this.lastSnapshot = round;
      this.log.push(`snapshot ${round}`);
    } else if (cmd.RoundResult) {
      const { round } = cmd.RoundResult;
      if (round !== this.lastResult + 1 || round > this.lastSnapshot) return fail("BadRound");
      this.lastResult = round;
      this.log.push(`result ${round}`);
    }
    return Promise.resolve({ seq: this.log.length });
  }
}

const BONDED = PLAYERS.slice(0, 120).map((p) => p.id);

async function run(seed: { crashes: number[]; failEvery: number }) {
  let t = Date.UTC(2026, 11, 12, 12);
  const now = () => t;
  const engine = new EngineModel(now);
  const source = replaySource({ recordings: ["weekend-2026-12-05", "ucl-2026-11-24"], openMs: 60_000, slotGapMs: 30_000, matchMs: 90_000, freezeMs: 20_000, now });
  // A flaky provider: every n-th match fetch fails.
  let calls = 0;
  const flaky = { ...source, match: (f: Parameters<typeof source.match>[0]) => (++calls % seed.failEvery === 0 ? Promise.reject(new Error("ESPN 503")) : source.match(f)) };
  let saved: Round[] = [];
  const settled: { round: number; at: number; entries: ReturnType<typeof settlementEntries>; r: Round }[] = [];
  const deps: Deps = {
    now,
    source: flaky,
    lockLeadMs: 1_000,
    admin: (cmd) => engine.admin(cmd),
    engine: async () => ({ lastSnapshot: engine.lastSnapshot, lastResult: engine.lastResult }),
    snapshotPlayers: async () => BONDED,
    touch: () => {},
    log: () => {},
    warn: () => {},
    emit: () => {},
  };
  let m = new RoundMachine(saved, deps);
  for (let step = 0; step < 1_400 && engine.lastResult < 3; step++) {
    t += 1_000;
    if (seed.crashes.includes(step)) {
      // Restart from what was saved (rounds are plain JSON).
      saved = JSON.parse(JSON.stringify(m.rounds));
      m = new RoundMachine(saved, deps);
    }
    try {
      await m.plan();
      await m.advance();
      await m.poll();
      const r = m.due(engine.lastResult);
      if (r) {
        const entries = settlementEntries(r);
        await engine.admin({ RoundResult: { round: r.round, payouts: [] } });
        settled.push({ round: r.round, at: t, entries, r: JSON.parse(JSON.stringify(r)) });
        m.remove(r);
      }
    } catch {
      // a failed tick retries next second, as in main.ts
    }
  }
  return { engine, settled };
}

describe("round machine on replayed real matches", () => {
  it("runs rounds through to settlement in order, on final data only, across restarts and a flaky feed", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(fc.integer({ min: 1, max: 600 }), { maxLength: 6 }), fc.integer({ min: 3, max: 9 }), async (crashes, failEvery) => {
        const { engine, settled } = await run({ crashes, failEvery });
        expect(engine.lastResult).toBeGreaterThanOrEqual(3);
        // Each round once, in order: snapshot n before result n.
        const results = engine.log.filter((x) => x.startsWith("result")).map((x) => Number(x.split(" ")[1]));
        expect(results).toEqual(results.map((_, i) => i + 1));
        for (const n of results) expect(engine.log.indexOf(`snapshot ${n}`)).toBeLessThan(engine.log.indexOf(`result ${n}`));
        for (const s of settled) {
          expect(s.at).toBeGreaterThanOrEqual(s.r.freezeAt!);
          for (const f of s.r.fixtures) {
            if (f.state === "pst" || f.state === "off") continue;
            expect(f.state).toBe("ft");
            expect(s.r.matches[f.id]!.fetchedAt).toBeGreaterThanOrEqual(s.r.freezeAt!);
          }
          for (const e of s.entries) expect(BONDED).toContain(e.playerId);
          // Real data made it in: someone scored, someone played 90.
          expect(s.entries.some((e) => e.goals > 0)).toBe(true);
          expect(s.entries.some((e) => e.minutes === 90)).toBe(true);
        }
      }),
      { numRuns: 12 }
    );
  }, 120_000);

  it("refuses to settle from anything but final data", () => {
    const r = { stage: "live", round: 1, bondedAtKickoff: [] } as unknown as Round;
    expect(() => settlementEntries(r)).toThrow(/stage live/);
    expect(() => settlementEntries({ ...r, stage: "final", bondedAtKickoff: null } as unknown as Round)).toThrow(/snapshot/);
  });
});
