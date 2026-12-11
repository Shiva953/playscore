// Settling a round: computed → sent → recorded, each step saved before the next.
//   computed: the result (payouts, boards, form) is worked out once and fsynced with the round;
//   sent:     RoundResult goes to the engine; a refusal as a duplicate (BadRound) counts as sent only if
//             the engine's own counter says this round's result is in;
//   recorded: the results entry and the Neon outbox row are added and the round removed, in one save.
// A crash at any point resumes from the last save and ends with exactly one RoundResult in the engine,
// one results entry and one outbox row (B15).
import type { OracleResult } from "./state";

export interface Pending {
  payouts: [number, string][];
  result: OracleResult;
}

export interface SettleDeps {
  admin(cmd: { RoundResult: { round: number; payouts: [number, bigint][] } }): Promise<{ seq: number }>;
  /** The engine's last applied round result, read fresh. */
  lastResult(): Promise<number>;
  /** Add the results entry and the outbox row (in memory; `flush` saves them). */
  record(result: OracleResult, resultSeq: number | null): void;
  /** fsync the state. */
  flush(): void;
}

export async function settleRound(
  r: { round: number; pending?: Pending | null },
  compute: () => Pending,
  hooks: { computed?: () => void; recorded: () => void },
  d: SettleDeps
): Promise<void> {
  if (!r.pending) {
    r.pending = compute();
    hooks.computed?.();
    d.flush(); // computed
  }
  const { payouts, result } = r.pending;
  let resultSeq: number | null = null;
  try {
    resultSeq = (await d.admin({ RoundResult: { round: r.round, payouts: payouts.map(([p, a]) => [p, BigInt(a)] as [number, bigint]) } })).seq;
  } catch (e) {
    if ((e as { code?: string }).code !== "BadRound") throw e;
    if ((await d.lastResult()) < r.round) throw e; // not applied: a real fault, retried next tick
  }
  d.record(result, resultSeq);
  hooks.recorded();
  d.flush(); // recorded
}
