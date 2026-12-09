// Bug B23 (Dec 2026): a float `bps` (100 × 1.1 = 110.00000000000001) made Neon refuse a round row, and the
// in-order flusher then blocked every user and round behind it. Property: every outbox row becomes
// parameters that fit the column types in schema.sql, whatever float noise the maths produced.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { rowParams, type OutboxRow } from "../db";

const isInt = (v: unknown) => typeof v === "number" && Number.isInteger(v);
const isIntText = (v: unknown) => typeof v === "string" && /^-?\d+$/.test(v);

const roundRow = fc.record({
  kind: fc.constant("round" as const),
  round: fc.integer({ min: 1, max: 2 ** 31 - 1 }),
  roundKind: fc.constantFrom(0 as const, 1 as const),
  windowLabel: fc.string(),
  settledAt: fc.integer({ min: 0, max: 4_102_444_800_000 }),
  // What the controller can produce: a clamp of prevBps × (1 ± 0.1), so any double in range.
  pool: fc.double({ min: 0, max: 1e15, noNaN: true }).map((x) => String(Math.round(x))),
  bps: fc.oneof(fc.double({ min: 20, max: 250, noNaN: true }), fc.constant(100 * 1.1), fc.constant(110 * 0.9)),
  resultSeq: fc.option(fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }), { nil: null }),
  boards: fc.jsonValue(),
});

const userRow = fc.record({
  kind: fc.constant("user" as const),
  did: fc.string({ minLength: 1 }),
  pubkey: fc.option(fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => Buffer.from(b).toString("hex")), { nil: null }),
  status: fc.constantFrom(0 as const, 1 as const, 2 as const),
  country: fc.option(fc.stringMatching(/^[A-Z]{2}$/), { nil: null }),
  termsVersion: fc.option(fc.integer({ min: 1, max: 32_767 }), { nil: null }),
  termsAt: fc.option(fc.integer({ min: 0, max: 4_102_444_800_000 }), { nil: null }),
  loginAt: fc.integer({ min: 0, max: 4_102_444_800_000 }),
});

describe("outbox rows fit schema.sql", () => {
  it("round rows: integer round, kind, bps; bigint pool; jsonb boards", () => {
    fc.assert(
      fc.property(roundRow, (row) => {
        const [round, kind, label, settled, pool, bps, seq, boards] = rowParams(row as OutboxRow);
        expect(isInt(round)).toBe(true);
        expect([0, 1]).toContain(kind);
        expect(typeof label).toBe("string");
        expect(Number.isNaN(Date.parse(String(settled)))).toBe(false);
        expect(isIntText(pool)).toBe(true);
        expect(isInt(bps)).toBe(true);
        expect(seq === null || isInt(seq)).toBe(true);
        expect(() => JSON.parse(String(boards))).not.toThrow();
      })
    );
  });

  it("the production row that blocked the outbox now writes bps = 110", () => {
    const row: OutboxRow = { kind: "round", round: 3200, roundKind: 0, windowLabel: "R", settledAt: 0, pool: "1", bps: 110.00000000000001, resultSeq: 1, boards: {} };
    expect(rowParams(row)[5]).toBe(110);
  });

  it("user rows: smallint status/terms, char(2) country, 32-byte hex pubkey", () => {
    fc.assert(
      fc.property(userRow, (row) => {
        const [did, pubkey, status, country, terms] = rowParams(row as OutboxRow);
        expect(typeof did).toBe("string");
        expect(pubkey === null || /^[0-9a-f]{64}$/.test(String(pubkey))).toBe(true);
        expect([0, 1, 2]).toContain(status);
        expect(country === null || /^[A-Z]{2}$/.test(String(country))).toBe(true);
        expect(terms === null || (isInt(terms) && (terms as number) < 32_768)).toBe(true);
      })
    );
  });
});
