// The feed keeps working when one ESPN host refuses us (Railway's IPs get 403 from site.api's edge).
import { afterEach, describe, expect, it, vi } from "vitest";
import { feedStats, get } from "../feed/espn";

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

afterEach(() => vi.unstubAllGlobals());

describe("ESPN host failover", () => {
  it("moves to the next host on a 403 and sticks with the one that worked", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (u: string) => {
      calls.push(new URL(u).host);
      return new URL(u).host === "site.web.api.espn.com" ? new Response("no", { status: 403 }) : ok({ events: [] });
    });
    expect(await get("/eng.1/scoreboard")).toEqual({ events: [] });
    expect(await get("/eng.1/scoreboard")).toEqual({ events: [] });
    // First call tried the refused host once; the second went straight to the working one.
    expect(calls).toEqual(["site.web.api.espn.com", "site.api.espn.com", "site.api.espn.com"]);
    expect(feedStats.host).toContain("site.api.espn.com");
  });

  it("does not retry a 404 (no such event on any host)", async () => {
    let n = 0;
    vi.stubGlobal("fetch", async () => (n++, new Response("", { status: 404 })));
    await expect(get("/eng.1/summary?event=1")).rejects.toThrow(/404/);
    expect(n).toBe(1);
  });

  it("survives a network error on one host", async () => {
    vi.stubGlobal("fetch", async (u: string) => {
      if (new URL(u).host === "site.api.espn.com") throw new TypeError("fetch failed");
      return ok({ x: 1 });
    });
    expect(await get("/eng.1/scoreboard")).toEqual({ x: 1 });
  });
});
