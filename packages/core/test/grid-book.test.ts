import { describe, expect, it } from "vitest";
import {
  bookTick,
  gridBook,
  spotPrice,
  tickFits,
  type PoolState,
} from "../src/pool";

const pool = (usdc: number, tokens: number): PoolState => ({
  usdc,
  tokens,
  totalShares: 1,
  protocolShares: 1,
  feeGrowthPerShare: 0,
});

describe("gridBook (the pool on a fixed price grid)", () => {
  it("picks a nice tick near 0.3% of the price, never finer than the printed decimals", () => {
    expect(bookTick(0.024)).toBe(0.00005);
    expect(bookTick(0.0081)).toBeCloseTo(0.00002, 12);
    expect(bookTick(0.002)).toBe(0.00001);
    expect(tickFits(0.00005, 0.024)).toBe(true);
    expect(tickFits(0.00005, 0.2)).toBe(false);
  });

  it("puts levels on tick multiples, asks above and bids below the mid", () => {
    const p = pool(24_000, 1_000_000); // mid 0.024
    const tick = bookTick(spotPrice(p));
    const b = gridBook(p, 6, tick);
    for (const l of [...b.asks, ...b.bids])
      expect(
        Math.abs(l.price / tick - Math.round(l.price / tick))
      ).toBeLessThan(1e-6);
    expect(b.asks[0]!.price).toBeGreaterThan(b.mid);
    expect(b.bids[0]!.price).toBeLessThan(b.mid);
    expect(
      b.asks.every(
        (l, i) => !i || l.cumulativeTokens > b.asks[i - 1]!.cumulativeTokens
      )
    ).toBe(true);
  });

  it("a trade inside a tick changes only the level touching the mid", () => {
    const k = 24_000 * 1_000_000;
    const a = pool(24_000, 1_000_000);
    // Nudge the price up 0.05% (well inside one 0.2% tick) along x·y=k.
    const p2 = spotPrice(a) * 1.0005;
    const b = pool(Math.sqrt(k * p2), Math.sqrt(k / p2));
    const tick = bookTick(spotPrice(a));
    const x = gridBook(a, 6, tick),
      y = gridBook(b, 6, tick);
    expect(y.asks.map((l) => l.price)).toEqual(x.asks.map((l) => l.price));
    expect(y.asks[0]!.tokens).toBeLessThan(x.asks[0]!.tokens);
    for (let i = 1; i < 6; i++)
      expect(y.asks[i]!.tokens).toBeCloseTo(x.asks[i]!.tokens, 6);
  });
});
