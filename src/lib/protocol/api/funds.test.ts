// B24 / I13: a withdrawal to an address debits trading by exactly the amount, whichever path it takes
// (all from the wallet, instant withdraw-and-send, or a request over the instant cap).
// B-faucet / I14: the faucet and "Add to trading" never interleave over the same wallet USDC.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ApiProtocolClient } from "./client";

const ADDR = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const DEST = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const M = 1_000_000;

/** A model of the node: trading free, wallet, and request payouts landing a tick later. */
function harness(opts: { wallet: number; free: number; cap: number }) {
  const st = { wallet: opts.wallet, free: opts.free, sent: 0, debited: 0 };
  const node = {
    get: async (path: string) => {
      if (path.startsWith(`/v1/wallet/${ADDR}`)) return { confirmed: st.wallet };
      if (path.startsWith("/v1/wallet/")) return { exists: true, confirmed: 0 };
      if (path.startsWith("/v1/view/users/")) return { free: st.free, locked: 0, inOrders: 0 };
      if (path.startsWith("/v1/tx/")) return { status: "finalized" };
      throw new Error(`unexpected GET ${path}`);
    },
    withdraw: async (_s: unknown, amount: bigint, o: { to?: string; send?: bigint } = {}) => {
      const a = Number(amount);
      const out = Number(o.send ?? amount);
      if (a > st.free) throw new Error("overdraw");
      st.free -= a;
      st.debited += a;
      if (a <= opts.cap) {
        // Instant: custody → wallet (→ destination when `to` is set) in one transaction.
        // (the send leg spends from the wallet, so it fails the whole tx if the wallet is short)
        if (o.to) {
          if (st.wallet + a < out) throw new Error("wallet short in withdraw+send");
          st.wallet -= out - a;
          st.sent += out;
        } else st.wallet += a;
        return { mode: "instant" as const, signature: `i${st.debited}` };
      }
      setTimeout(() => (st.wallet += a), 5); // request: paid to the wallet after the batch
      return { mode: "request" as const, signature: `r${st.debited}` };
    },
    send: async (_s: unknown, _to: string, amount: bigint) => {
      const a = Number(amount);
      if (a > st.wallet) throw new Error("wallet short");
      st.wallet -= a;
      st.sent += a;
      return `s${st.sent}`;
    },
  };
  const c = new ApiProtocolClient({ node: "http://node.test", oracle: "http://oracle.test", burner: false });
  Object.assign(c, { node });
  const signer = { address: ADDR, signMessage: async () => new Uint8Array(64), signTransaction: async () => new Uint8Array() };
  Object.assign(c as object, { session: { address: ADDR }, signer });
  // Waiting loops poll every second; speed them up for the test.
  Object.assign(c as object, {
    untilFinal: async () => true,
    walletReaches: async (_a: string, target: number) => {
      for (let i = 0; i < 5_000; i++) {
        if (st.wallet >= target) return true;
        await new Promise((ok) => setTimeout(ok, 2));
      }
      return false;
    },
  });
  return { c, st };
}

describe("withdraw to an address (I13)", () => {
  it("debits trading by exactly amount − wallet, and the destination gets exactly amount", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 500 }),
        fc.integer({ min: 0, max: 2_000 }),
        fc.integer({ min: 1, max: 1_000 }),
        fc.integer({ min: 1, max: 1_500 }),
        async (wallet, free, cap, amount) => {
          const { c, st } = harness({ wallet: wallet * M, free: free * M, cap: cap * M });
          const before = { wallet: st.wallet, free: st.free };
          const ok = await c.funds.withdraw(DEST, amount).then(
            () => true,
            () => false
          );
          if (wallet + free < amount) {
            expect(ok).toBe(false);
            expect(st.free).toBe(before.free);
            return;
          }
          expect(ok).toBe(true);
          expect(st.sent).toBe(amount * M);
          // Trading pays exactly what the wallet couldn't, never more, never twice.
          expect(st.debited).toBe(Math.max(0, amount - wallet) * M);
          expect(before.wallet + before.free - (st.wallet + st.free)).toBe(amount * M);
        }
      ),
      { numRuns: 150 }
    );
  });
});

describe("faucet and Add to trading (I14)", () => {
  it("never run their deposits at the same time, in any order", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom("faucet", "add"), { minLength: 2, maxLength: 5 }), async (ops) => {
        const { c, st } = harness({ wallet: 5_000 * M, free: 0, cap: 1 });
        let running = 0;
        let overlap = false;
        Object.assign(c as object, {
          accessToken: null,
          depositAndWait: async (_s: unknown, amount: number) => {
            if (running++ > 0) overlap = true;
            await new Promise((ok) => setTimeout(ok, 3));
            st.wallet -= amount * M;
            running--;
            return { ok: true, id: "d", signature: "d", summary: "", usdc: amount };
          },
        });
        const realFetch = globalThis.fetch;
        globalThis.fetch = (async () => new Response(JSON.stringify({ amount: 100 }), { status: 200 })) as unknown as typeof fetch;
        try {
          await Promise.allSettled(ops.map((o) => (o === "faucet" ? c.faucet(100) : c.funds.toTrading(10))));
        } finally {
          globalThis.fetch = realFetch;
        }
        expect(overlap).toBe(false);
      }),
      { numRuns: 60 }
    );
  });
});
