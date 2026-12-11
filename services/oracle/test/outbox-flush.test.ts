// The flusher must never let one row Neon refuses for its content block the rows behind it.
// Property: for any mix of good rows and poison rows, repeated flushes write every good row exactly
// once, in order, and every poison row ends up in the dead-letter list; transient failures lose nothing.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.stubEnv("DATABASE_URL", "postgres://u:p@db.example.neon.tech/score");
const { flush } = await import("../db");
const { Store } = await import("../state");

type Kind = "ok" | "poison" | "flaky";
const written: string[] = [];
let flakyLeft = new Map<string, number>();

vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
  const { query, params } = JSON.parse(init.body) as { query: string; params: unknown[] };
  if (!/insert into users/.test(query)) return new Response(JSON.stringify({ rows: [] }));
  const did = String(params[0]);
  if (did.startsWith("poison")) return new Response(JSON.stringify({ message: "invalid input syntax", code: "22P02" }), { status: 400 });
  const left = flakyLeft.get(did) ?? 0;
  if (left > 0) {
    flakyLeft.set(did, left - 1);
    return new Response(JSON.stringify({ message: "timeout" }), { status: 503 });
  }
  written.push(did);
  return new Response(JSON.stringify({ rows: [] }));
});

afterAll(() => vi.unstubAllGlobals());

describe("outbox flush", () => {
  it("drains good rows in order, dead-letters poison rows, survives transient errors", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.tuple(fc.constantFrom<Kind>("ok", "poison", "flaky"), fc.integer({ min: 1, max: 4 })), { maxLength: 12 }), async (spec) => {
        written.length = 0;
        flakyLeft = new Map();
        const store = new Store(join(mkdtempSync(join(tmpdir(), "outbox-")), "state.json"));
        const dids = spec.map(([k, n], i) => {
          const did = `${k}-${i}`;
          if (k === "flaky") flakyLeft.set(did, n);
          return did;
        });
        store.state.outbox = dids.map((did) => ({ kind: "user", did, pubkey: null, status: 0, country: null, termsVersion: null, termsAt: null, loginAt: 0 }));
        for (let i = 0; i < 6 * (spec.length + 1) && store.state.outbox.length; i++) await flush(store);
        expect(store.state.outbox).toHaveLength(0);
        expect(written).toEqual(dids.filter((d) => !d.startsWith("poison")));
        expect(store.state.outboxDead.map((d) => (d.row as { did: string }).did)).toEqual(dids.filter((d) => d.startsWith("poison")));
      }),
      { numRuns: 60 }
    );
  }, 20_000); // 60 runs take ~2–7 s depending on load; the 5 s default made it flaky
});
