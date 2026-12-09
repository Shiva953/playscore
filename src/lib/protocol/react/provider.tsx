"use client";

import {
  QueryClient,
  QueryClientProvider,
  type QueryKey,
} from "@tanstack/react-query";
import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { toast } from "@/components/ui/toast";
import { OrbLink } from "@/components/common/orb-link";
import { PLAYERS_BY_ID } from "@score/core";
import { PRIVY_APP_ID } from "@/lib/auth/privy-config";
import { ApiProtocolClient } from "../api/client";
import { MockProtocolClient } from "../mock/client";
import type {
  TradeRecord,
  AuthClient,
  MatchEventView,
  PlayerDetail,
  PlayerSummary,
  Portfolio,
  PricePoint,
  ProtocolClient,
  ProtocolEvent,
} from "../types";
import { momentToast } from "@/components/live/moment-toast";
import { formatUsd } from "@/lib/format";
import { qk } from "./keys";
import { useLink, useUi } from "./ui-store";
import { play, setSoundEnabled } from "@/lib/sounds";

/** What every screen talks to: the in-browser mock, or the real devnet backend. */
export type AppClient = ProtocolClient &
  AuthClient & {
    readonly mode: "mock" | "devnet";
    start(): void;
    stop(): void;
  };

const ClientContext = createContext<AppClient | null>(null);

export function useProtocolClient(): AppClient {
  const c = useContext(ClientContext);
  if (!c)
    throw new Error("useProtocolClient must be used inside <ProtocolProvider>");
  return c;
}

/** The mock's demo controls, or null on the real backend (demo settings, lab, "+30 days"). */
export function useMockClient(): MockProtocolClient | null {
  const c = useProtocolClient();
  return c instanceof MockProtocolClient ? c : null;
}

/** The real backend client, or null on the mock. */
export function useApiClient(): ApiProtocolClient | null {
  const c = useProtocolClient();
  return c instanceof ApiProtocolClient ? c : null;
}

/** NEXT_PUBLIC_SCORE_NODE + NEXT_PUBLIC_SCORE_ORACLE set: the real devnet backend. Otherwise the mock. */
function createClient(): AppClient {
  const node = process.env.NEXT_PUBLIC_SCORE_NODE;
  const oracle = process.env.NEXT_PUBLIC_SCORE_ORACLE;
  if (node && oracle) {
    const burner = !PRIVY_APP_ID || process.env.NEXT_PUBLIC_DEV_BURNER === "1";
    // Read-only replicas in other regions (comma-separated); the client reads from the fastest.
    const readers = (process.env.NEXT_PUBLIC_SCORE_READERS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return new ApiProtocolClient({ node, oracle, burner, readers });
  }
  return new MockProtocolClient();
}

const FLUSH_MS = 350;
const SLOW_MS = 1500;
const LAZY_MS = 5000;

/** Match events big enough to interrupt you about, when they happen to a player you hold. */
const MOMENTS: Partial<
  Record<MatchEventView["code"], { title: string; tone: "up" | "down" }>
> = {
  goal: { title: "Goal", tone: "up" },
  assist: { title: "Assist", tone: "up" },
  penaltySaved: { title: "Penalty saved", tone: "up" },
  penaltyMissed: { title: "Penalty missed", tone: "down" },
  ownGoal: { title: "Own goal", tone: "down" },
};

function surname(name: string | null): string {
  return name ? name.split(" ").slice(-1)[0]! : "";
}

/** Which cached reads each protocol event makes stale. Only those refetch; the page never re-renders wholesale. */
function keysFor(e: ProtocolEvent): QueryKey[] {
  switch (e.type) {
    // Someone else's activity. Your portfolio and value only drift with prices, so they ride the lazy tier (see
    // lazyKeysFor): refetching them on every trade in a busy market cancelled and restarted them forever.
    case "market":
      return [
        qk.players(),
        qk.stats(),
        ...e.playerIds.flatMap((id) => [qk.player(id), qk.historyAll(id)]),
      ];
    case "trade":
      return [
        qk.players(),
        qk.stats(),
        qk.player(e.trade.playerId),
        qk.historyAll(e.trade.playerId),
        qk.trades(e.trade.playerId),
        qk.trades(null),
        ...(e.trade.mine ? [qk.portfolio(), qk.valueAll()] : []),
      ];
    case "match":
      return e.patched ? [qk.players()] : [qk.round(), qk.players()];
    case "round":
      return []; // patched straight into the cache (see the provider)
    case "clock":
      return [qk.round()];
    case "order-filled":
      return [qk.portfolio(), qk.player(e.order.playerId), qk.players()];
    case "snapshot":
      return [qk.round(), qk.portfolio(), qk.playersAll()];
    case "bonded":
    case "launched":
      return [qk.players(), qk.stats(), qk.round(), qk.playersAll()];
    case "user":
      return [
        qk.portfolio(),
        qk.valueAll(),
        qk.playersAll(),
        qk.round(),
        qk.session(),
      ];
    case "funds":
      return [qk.portfolio(), qk.funds(), qk.valueAll()];
    case "tick":
      return []; // patched straight into the cache (see the provider), nothing to refetch
    case "connection":
      return e.online ? [[]] : [];
    case "phase":
    case "settled":
    case "session":
    case "reset":
      return [[]]; // everything
  }
}

/** Reads that other people's trades move only a little (your holdings' value): refreshed every few seconds at most. */
function lazyKeysFor(e: ProtocolEvent): QueryKey[] {
  return e.type === "market" || (e.type === "trade" && !e.trade.mine)
    ? [qk.portfolio(), qk.valueAll()]
    : [];
}

export function ProtocolProvider({ children }: { children: ReactNode }) {
  const [client] = useState(createClient);
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: Infinity,
            refetchOnWindowFocus: false,
            retry: 1,
          },
          mutations: { retry: false },
        },
      })
  );

  useEffect(() => {
    void useUi.persist.rehydrate();
    client.start();
    // Refetch tiers. Fast (350 ms): what you did. Slow (1.5 s): stats, rounds, value history and, once the stream
    // sends prices, the player read (market cap, resting orders). Lazy (5 s): what the stream already patched in
    // place (the trade feeds, the market list's prices, the chart tip) and what others' trades only nudge (your
    // portfolio's value). A busy market (several trades a second) costs a handful of reads every few seconds,
    // never a burst per trade.
    const pending: QueryKey[] = [];
    const slowPending: QueryKey[] = [];
    const lazyPending: QueryKey[] = [];
    let lazyTimer: ReturnType<typeof setTimeout> | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let slowTimer: ReturnType<typeof setTimeout> | null = null;
    let ticking = false;
    const SLOW = new Set(["players", "stats", "value", "rounds"]);
    const SLOW_WHEN_TICKING = new Set(["player"]);
    const LAZY_WHEN_TICKING = new Set(["players", "history", "trades"]);
    const tierOf = (k: QueryKey): "fast" | "slow" | "lazy" => {
      if (!k.length) return "fast";
      const head = String(k[0]);
      if (ticking && LAZY_WHEN_TICKING.has(head)) return "lazy";
      if (SLOW.has(head) || (ticking && SLOW_WHEN_TICKING.has(head)))
        return "slow";
      return "fast";
    };
    const flushLazy = () => {
      lazyTimer = null;
      run(lazyPending.splice(0));
    };
    const flushSlow = () => {
      slowTimer = null;
      run(slowPending.splice(0));
    };
    const flush = () => {
      timer = null;
      run(pending.splice(0));
    };
    const run = (keys: QueryKey[]) => {
      // Event-driven invalidations never cancel a read already in flight: under a stream of events, a read slower than
      // the flush interval was cancelled and restarted each time and never landed (6 Dec: claims and route switches
      // hung while bots traded). The read in flight finishes; the next event marks it stale again.
      if (keys.some((k) => k.length === 0)) {
        void queryClient.invalidateQueries(undefined, { cancelRefetch: false });
        return;
      }
      const seen = new Set<string>();
      for (const k of keys) {
        const h = JSON.stringify(k);
        if (seen.has(h)) continue;
        seen.add(h);
        void queryClient.invalidateQueries(
          { queryKey: k },
          { cancelRefetch: false }
        );
      }
    };
    // The speaker switch lives in the persisted UI store; the sound module reads a plain flag.
    setSoundEnabled(useUi.getState().sound);
    const unsubSound = useUi.subscribe((s) => setSoundEnabled(s.sound));
    const unsub = client.subscribe((e) => {
      if (e.type === "tick") {
        ticking = true;
        // The book, price, chart tip and list price move the moment the stream says so; the slow tier's refetch
        // then settles anything the price alone can't say (market cap, 24h change, resting orders).
        queryClient.setQueryData<PlayerDetail | null>(
          qk.player(e.playerId),
          (old) => (old ? { ...old, price: e.price, book: e.book } : old)
        );
        queryClient.setQueriesData<PricePoint[]>(
          { queryKey: qk.historyAll(e.playerId) },
          (old) =>
            old && old.length
              ? [...old.slice(0, -1), { ...old[old.length - 1]!, p: e.price }]
              : old
        );
        queryClient.setQueriesData<PlayerSummary[]>(
          { queryKey: qk.players() },
          (old) =>
            Array.isArray(old)
              ? old.map((p) =>
                  p.id === e.playerId ? { ...p, price: e.price } : p
                )
              : old
        );
        useLink.getState().touch();
        return;
      }
      if (e.type === "round") {
        queryClient.setQueryData(qk.round(), e.round);
        useLink.getState().touch();
        return;
      }
      if (e.type === "trade" && ticking) {
        // The trade itself is in the event: put it at the top of every feed it belongs to, now, instead of
        // refetching the feeds on each trade. The lazy tier's read reconciles them every few seconds.
        for (const [key, old] of queryClient.getQueriesData<TradeRecord[]>({
          queryKey: ["trades"],
        })) {
          if (!Array.isArray(old)) continue;
          const pid = key[1] as string | null;
          if (pid !== null && pid !== e.trade.playerId) continue;
          if (old.some((t) => t.id === e.trade.id)) continue;
          const limit = typeof key[2] === "number" ? key[2] : 20;
          queryClient.setQueryData(key, [e.trade, ...old].slice(0, limit));
        }
      }
      for (const k of keysFor(e)) {
        const tier = tierOf(k);
        (tier === "fast"
          ? pending
          : tier === "slow"
            ? slowPending
            : lazyPending
        ).push(k);
      }
      const link = useLink.getState();
      link.touch();
      if (e.type === "connection") link.setOnline(e.online);
      if (pending.length && !timer) timer = setTimeout(flush, FLUSH_MS);
      if (slowPending.length && !slowTimer)
        slowTimer = setTimeout(flushSlow, SLOW_MS);
      lazyPending.push(...lazyKeysFor(e));
      if (lazyPending.length && !lazyTimer)
        lazyTimer = setTimeout(flushLazy, LAZY_MS);
      const ui = useUi.getState();
      if (e.type === "snapshot") {
        toast("Kickoff: dividend snapshot taken", {
          description:
            e.myTokens > 0
              ? "Your holdings are counted for this round. Trading stays open."
              : "Trading stays open.",
        });
      } else if (e.type === "bonded") {
        const name = PLAYERS_BY_ID[e.playerId]?.name ?? e.playerId;
        if (e.mine) {
          play("payout");
          ui.showBonded({ playerId: e.playerId, split: e.split });
        } else
          toast(`${name} bonded`, { description: "The trading pool is open." });
      } else if (e.type === "settled") {
        // Open the full-time moment once the portfolio has the new claim, so it never flashes "nothing to claim".
        if (e.myDividends > 0.005) play("payout");
        if (e.myDividends > 0.005)
          void queryClient
            .refetchQueries({ queryKey: qk.portfolio() })
            .finally(() =>
              ui.showFullTime({ round: e.round, amount: e.myDividends })
            );
        else
          toast(`Full time · round ${e.round} settled`, {
            description: `Round pool paid ${formatUsd(e.pool)}.`,
          });
      } else if (e.type === "match") {
        const held = new Set(
          (
            queryClient.getQueryData<Portfolio | null>(qk.portfolio())
              ?.positions ?? []
          )
            .filter((p) => p.tokens > 0)
            .map((p) => p.playerId)
        );
        // Two at most per batch: a flurry of toasts is noise, and the live feed has the rest.
        const mine = e.events
          .filter(
            (m) =>
              m.ranked && m.playerId && held.has(m.playerId) && MOMENTS[m.code]
          )
          .slice(0, 2);
        if (mine.length) play("alert");
        for (const m of mine) {
          const k = MOMENTS[m.code]!;
          momentToast({
            playerId: m.playerId!,
            title: `${k.title} · ${surname(m.name)} ${m.minute}'`,
            body: `Your $${m.ticker} ${m.points >= 0 ? "earns" : "loses"} points on the board`,
            figure: `${m.points >= 0 ? "+" : "−"}${Math.abs(m.points).toFixed(1)}`,
            tone: k.tone,
            href: "/matchday",
          });
        }
      } else if (e.type === "order-filled") {
        play("alert");
        momentToast({
          playerId: e.order.playerId,
          title: "Limit order filled",
          body: e.summary,
          tone: "ink",
          href: `/trade/${e.order.playerId}`,
        });
      } else if (e.type === "funds") {
        if (e.stage === "pending") toast.loading(e.message, { id: "funds" });
        else if (e.stage === "done")
          toast.success(e.message, {
            id: "funds",
            ...(e.signature
              ? {
                  description: <OrbLink signature={e.signature} />,
                  duration: 8_000,
                }
              : {}),
          });
        else
          toast.error(e.title ?? "Test USDC didn't arrive", {
            id: "funds",
            description: e.message,
          });
      } else if (e.type === "launched") {
        const names = e.playerIds
          .map((id) => PLAYERS_BY_ID[id]?.name ?? id)
          .join(" and ");
        toast(`Now launching: ${names}`);
      }
    });
    const onHide = () => {
      if (document.visibilityState === "hidden") client.stop();
      else client.start();
    };
    const onPageHide = () => client.stop();
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      unsub();
      unsubSound();
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onPageHide);
      if (timer) clearTimeout(timer);
      if (slowTimer) clearTimeout(slowTimer);
      if (lazyTimer) clearTimeout(lazyTimer);
      client.stop();
    };
  }, [client, queryClient]);

  return (
    <ClientContext.Provider value={client}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </ClientContext.Provider>
  );
}
