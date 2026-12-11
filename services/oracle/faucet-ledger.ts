// The faucet's per-user count. A use is taken (and saved with fsync) before minting, so a crash between
// the two can only lose a use, never hand out an extra one (B16); a mint that certainly failed gives it
// back, one that may have landed ("not confirmed in time") keeps it.
export interface FaucetRecord {
  total: number;
  times: number[];
}

export const DAY_MS = 86_400_000;

/** Take a use if the last 24 h allow one. Mutates `rec`; the caller saves it before minting. */
export function takeUse(rec: FaucetRecord, now: number, perDay: number): boolean {
  rec.times = rec.times.filter((t) => t > now - DAY_MS);
  if (rec.times.length >= perDay) return false;
  rec.times.push(now);
  return true;
}

/** After the mint: count it, or give the use back if it certainly didn't land. */
export function settleUse(rec: FaucetRecord, at: number, outcome: "sent" | "failed" | "unknown", amount: number): void {
  if (outcome === "sent") rec.total += amount;
  else if (outcome === "failed") {
    const i = rec.times.lastIndexOf(at);
    if (i >= 0) rec.times.splice(i, 1);
  }
}
