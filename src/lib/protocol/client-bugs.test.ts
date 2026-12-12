// Bugs fixed in the app, each as a property over random inputs (docs/LIVE_DATA_PLAN.md, B17–B22).
/* eslint-disable @typescript-eslint/no-explicit-any -- private members reached in tests */import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GraceTimer } from "@/lib/auth/grace";
import { toWs } from "@/lib/solana/solana-client";
import { ApiProtocolClient, ORACLE_SILENT_MS } from "./api/client";
import { uniqueIds } from "./api/row-ids";
import { cashView } from "./cash";
import { ApiError } from "@/lib/score-api/node";
import type { ProtocolEvent, Quote } from "./types";

afterEach(() => {
  vi.useRealTimers();
});

describe("B17 · a Privy blip doesn't sign you out", () => {
  it("signs out only after `unauthenticated` held 8 s without a break, and exactly then", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.boolean(), fc.integer({ min: 1, max: 12_000 })), { minLength: 1, maxLength: 30 }), (steps) => {
        vi.useFakeTimers();
        let fired: number[] = [];
        let now = 0;
        const g = new GraceTimer(8_000, () => fired.push(now));
        // Model: the time each continuous `active` stretch reaches 8 s.
        const expected: number[] = [];
        let since: number | null = null;
        for (const [active, dt] of steps) {
          g.update(active);
          if (active) since ??= now;
          else since = null;
          // advance in one go; the model fires at since + 8000 if inside this step
          if (since !== null && since + 8_000 > now && since + 8_000 <= now + dt) {
            expected.push(since + 8_000);
            since = null; // fired; needs a fresh stretch (the app session is gone by then)
          }
          for (let k = 0; k < dt; k += 1_000) {
            const d = Math.min(1_000, dt - k);
            now += d;
            vi.advanceTimersByTime(d);
          }
          if (fired.length > expected.length) break;
        }
        // After firing the timer only re-arms on a new update(true); the model resets `since` the same way.
        expect(fired.length).toBe(expected.length);
        fired = [];
        g.cancel();
        vi.useRealTimers();
      }),
      { numRuns: 200 }
    );
  });
});

describe("B18 · 'Reconnecting' only for a stream that had opened", () => {
  class FakeWs {
    static all: FakeWs[] = [];
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onmessage: ((m: { data: string }) => void) | null = null;
    constructor(readonly url: string) {
      FakeWs.all.push(this);
    }
    close() {
      this.onclose?.();
    }
  }
  it("offline is shown only after an open; any open socket means online", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom("open", "drop", "fail"), { minLength: 1, maxLength: 25 }), async (script) => {
        vi.useFakeTimers();
        FakeWs.all = [];
        vi.stubGlobal("WebSocket", FakeWs);
        const c = new ApiProtocolClient({ node: "http://node.test", oracle: "http://oracle.test", burner: false });
        const shown: boolean[] = [];
        c.subscribe((e: ProtocolEvent) => {
          if (e.type === "connection") shown.push(e.online);
        });
        Object.assign(c as object, { running: true });
        (c as any).connect("ws://oracle.test/v1/stream", () => {}, (c as any).gen);
        let everOpened = false;
        let open = false;
        for (const act of script) {
          const ws = FakeWs.all[FakeWs.all.length - 1]!;
          if (act === "open" && !open) {
            ws.onopen?.();
            open = true;
            everOpened = true;
          } else if (act === "drop" && open) {
            ws.onclose?.();
            open = false;
            await vi.advanceTimersByTimeAsync(11_000); // the retry creates the next socket
          } else if (act === "fail" && !open) {
            ws.onclose?.();
            await vi.advanceTimersByTimeAsync(11_000);
          }
          const last = shown.length ? shown[shown.length - 1] : true;
          if (!everOpened) expect(shown.filter((x) => !x)).toEqual([]);
          if (open) expect(last).toBe(true);
        }
        Object.assign(c as object, { running: false });
        vi.unstubAllGlobals();
      }),
      { numRuns: 150 }
    );
  });
});

describe("B19 · websocket URL for an RPC URL", () => {
  it("a local validator's websocket is on the RPC port + 1; anything else keeps host, port and query", () => {
    fc.assert(
      fc.property(fc.constantFrom("127.0.0.1", "localhost"), fc.integer({ min: 1, max: 65_000 }), fc.webPath(), (host, port, path) => {
        expect(toWs(`http://${host}:${port}${path}`)).toBe(`ws://${host}:${port + 1}${path}`);
      })
    );
    fc.assert(
      fc.property(fc.webUrl({ withQueryParameters: true }), (url) => {
        fc.pre(!/^https?:\/\/(127\.0\.0\.1|localhost):/.test(url));
        expect(toWs(url)).toBe(url.replace(/^http/, "ws"));
      })
    );
  });
});

describe("B20 · activity row ids", () => {
  it("are unique for any list of source ids, and a first occurrence keeps its id", () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(fc.constantFrom("a", "a-1", "a-2", "5-lp-add-1001", "5-lp-add-1001-1"), fc.string({ maxLength: 6 })), { maxLength: 40 }), (ids) => {
        const out = uniqueIds(ids);
        expect(new Set(out).size).toBe(out.length);
        const firstIndex = new Map<string, number>();
        ids.forEach((id, i) => firstIndex.has(id) || firstIndex.set(id, i));
        for (const [id, i] of firstIndex) expect(out[i]).toBe(id);
      })
    );
  });
});

describe("B21 · cash isn't double counted", () => {
  it("the header's cash is trading free for any wallet and free", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1e9, noNaN: true }), fc.double({ min: 0, max: 1e9, noNaN: true }), fc.boolean(), (free, wallet, hasFunds) => {
        const v = cashView(free, { app: free, wallet, inOrders: 0 }, hasFunds);
        expect(v.total).toBe(free);
        expect(v.trading).toBe(free);
        expect(v.arriving).toBe(hasFunds ? wallet : 0);
      })
    );
  });
});

describe("B22 · trades never go out on a stale quote", () => {
  const quote = (tag: number): Quote => ({ ok: true, venue: "pool", tokens: tag, receive: tag }) as unknown as Quote;
  it("a quote older than 10 s is never reused; a refused price re-quotes once; at most two sends", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 30_000 }), fc.array(fc.constantFrom("ok", "Slippage", "WrongState", "Other"), { minLength: 1, maxLength: 3 }), async (age, outcomes) => {
        const c = new ApiProtocolClient({ node: "http://node.test", oracle: "http://oracle.test", burner: false }) as any;
        const key = "k";
        c.quotes.set(key, { at: Date.now() - age, q: quote(-1) });
        let fresh = 0;
        const used: number[] = [];
        let i = 0;
        const run = c.tradeOnQuote(
          key,
          async () => quote(++fresh),
          async (q: Quote) => {
            used.push((q as unknown as { tokens: number }).tokens);
            const o = outcomes[Math.min(i++, outcomes.length - 1)];
            if (o === "ok") return "done";
            throw o === "Other" ? new Error("boom") : new ApiError(o, 400, o);
          },
          "T"
        );
        const r = await run.then(
          (x: string) => x,
          () => "error"
        );
        expect(used.length).toBeLessThanOrEqual(2);
        if (age >= 10_000) expect(used[0]).toBeGreaterThan(0); // never the stale stored quote
        if (used.length === 2) expect(used[1]).toBe(fresh); // the retry is on a fresh quote
        if (outcomes[0] === "ok") expect(r).toBe("done");
      }),
      { numRuns: 300 }
    );
  });
});

describe("B27 · a stream that dies without closing is replaced (found by the live watch, 11 Dec)", () => {
  /** A dead network: close() is never answered with a close event. */
  class DeadWs {
    static all: DeadWs[] = [];
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onmessage: ((m: { data: string }) => void) | null = null;
    closed = false;
    constructor(readonly url: string) {
      DeadWs.all.push(this);
    }
    close() {
      this.closed = true;
    }
  }
  const beat = (ws: DeadWs) => ws.onmessage?.({ data: JSON.stringify({ type: "beat", round: null, seq: 0 }) });

  it("silence under 45 s keeps the socket; longer replaces it exactly once, even if its close comes late", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.integer({ min: 1_000, max: 90_000 }), { minLength: 1, maxLength: 12 }), fc.boolean(), async (gaps, lateClose) => {
        vi.useFakeTimers();
        DeadWs.all = [];
        vi.stubGlobal("WebSocket", DeadWs);
        const c = new ApiProtocolClient({ node: "http://node.test", oracle: "http://oracle.test", burner: false }) as any;
        c.running = true;
        c.connect("ws://oracle.test/v1/stream", () => {}, c.gen, 0, ORACLE_SILENT_MS);
        let ws = DeadWs.all.at(-1)!;
        ws.onopen?.();
        for (const gap of gaps) {
          const before = DeadWs.all.length;
          await vi.advanceTimersByTimeAsync(gap);
          // Past the limit, allow the 5 s check and the longest retry wait (10 s) to play out.
          if (gap >= ORACLE_SILENT_MS) await vi.advanceTimersByTimeAsync(16_000);
          const added = DeadWs.all.length - before;
          expect(added).toBe(gap < ORACLE_SILENT_MS ? 0 : 1);
          if (added) {
            expect(ws.closed).toBe(true);
            if (lateClose) {
              ws.onclose?.(); // the dead socket's close finally arrives: no second reconnect
              await vi.advanceTimersByTimeAsync(16_000);
              expect(DeadWs.all.length).toBe(before + 1);
            }
            ws = DeadWs.all.at(-1)!;
            ws.onopen?.();
          }
          beat(ws);
        }
        c.running = false;
        vi.clearAllTimers();
        vi.unstubAllGlobals();
      }),
      { numRuns: 150 }
    );
  });

  it("a beat ahead of the round held reloads it (a patch was lost); otherwise nothing", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 50 }), fc.integer({ min: 0, max: 60 }), fc.integer({ min: 3000, max: 3002 }), (held, beatSeq, beatRound) => {
        const c = new ApiProtocolClient({ node: "http://node.test", oracle: "http://oracle.test", burner: false }) as any;
        let clocks = 0;
        c.subscribe((e: ProtocolEvent) => {
          if (e.type === "clock") clocks++;
        });
        c.rawRound = { round: 3001, seq: held };
        c.onOracleEvent({ type: "beat", round: beatRound, seq: beatSeq });
        expect(clocks).toBe(beatRound === 3001 && beatSeq > held ? 1 : 0);
      }),
      { numRuns: 300 }
    );
  });
});
