"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import type * as React from "react";
import { Search, X } from "lucide-react";
import { ActionButton, usePhase } from "@/components/ui/action-button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Toggle, ToggleGroup } from "@/components/ui/toggle";
import { Delta, LiveFigure } from "@/components/common/bits";
import { EmptyState, SignedOutState } from "@/components/common/states";
import {
  TerminalSkeleton,
  WatchlistRowsSkeleton,
} from "@/components/common/skeletons";
import {
  BondingCurveChart,
  PriceChart,
  RangeControl,
  type Indicators,
} from "@/components/player/charts";
import { TradeFeed } from "@/components/live/trade-feed";
import { QuickBuy, QuickBuyAmount } from "@/components/live/quick-buy";
import { PlayerAvatar } from "@/components/common/kit";
import { PositionsMini } from "@/components/player/positions-mini";
import { LiquidityPanel } from "@/components/player/liquidity-panel";
import { TradePanel } from "@/components/player/trade-panel";
import { Segment, Segmented } from "@/components/ui/segmented";
import { formatPct, formatPrice, formatUsd } from "@/lib/format";
import type {
  LimitOrder,
  PlayerDetail,
  PlayerSummary,
  PriceRange,
} from "@/lib/protocol/types";
import {
  useCancelOrder,
  usePlayer,
  usePlayers,
  usePortfolio,
  useRecentTrades,
  useSession,
} from "@/lib/protocol/react/hooks";
import { cn } from "@/lib/utils";
import { OrderBook } from "./order-book";
import { MarketBar } from "./market-bar";
import { CompactTrades } from "./compact-trades";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  SORT_LABEL,
  filterPlayers,
  neighbours,
  orderPlayers,
  sortPlayers,
  type PlayerSort,
  type PositionFilter,
} from "./player-order";

const POSITIONS: PositionFilter[] = ["ALL", "FWD", "MID", "DEF", "GK"];
/** A chosen position is shown in that position's hue, the pair its badge uses everywhere else. */
const POSITION_ON: Record<PositionFilter, string> = {
  ALL: "ring-1 ring-inset ring-ink/25 text-ink",
  FWD: "bg-pos-fwd/14 text-pos-fwd",
  MID: "bg-pos-mid/14 text-pos-mid",
  DEF: "bg-pos-def/14 text-pos-def",
  GK: "bg-pos-gk/14 text-pos-gk",
};

/** True from the given width up; false on the server and until mounted (phone-first). */
function useMinWidth(px: number) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(`(min-width: ${px}px)`);
    const set = () => setOn(mq.matches);
    set();
    mq.addEventListener("change", set);
    return () => mq.removeEventListener("change", set);
  }, [px]);
  return on;
}

/**
 * The trade terminal. Desktop is one screen with no page scroll, laid out the way trading terminals are
 * (JTX, ordr, Hyperliquid): panes edge to edge, split by hairlines, each scrolling on its own.
 *
 *   list | market bar                  | ticket
 *        | chart        | book · trades | (the book sits under the ticket below 1280px)
 *        | positions · orders · liquidity
 *
 * The list switches players (click, or ↑/↓ and j/k; the URL follows). Phones stack the same panes:
 * market bar, chart, ticket, the dock, then the list.
 */
export function TradeTerminal({ id }: { id: string }) {
  const router = useRouter();
  const players = usePlayers();
  const pf = usePortfolio();
  const wide = useMinWidth(1280);
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState<PositionFilter>("ALL");
  const [sort, setSort] = useState<PlayerSort>("default");
  const ordered = useMemo(
    () => orderPlayers(players.data ?? []),
    [players.data]
  );
  // ↑/↓ follow the list as shown, so they step through whatever filter and sort are on.
  const list = useMemo(
    () => sortPlayers(filterPlayers(ordered, query, position, "ALL"), sort),
    [ordered, query, position, sort]
  );
  const nav = neighbours(list.length ? list : ordered, id);
  const go = (pid: string | null) =>
    pid && router.replace(`/trade/${pid}`, { scroll: false });

  // Switching keeps the last player on screen until the next one has loaded (no empty flash).
  const q = usePlayer(id, { keepPrevious: true });
  const p = q.data ?? null;

  // ↑/↓ (and k/j) move through the visible list, except while typing.
  const navRef = useRef(nav);
  useEffect(() => {
    navRef.current = nav;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (
        t &&
        (t.closest(
          "input, textarea, select, [contenteditable=true], [role=combobox], [role=menu], [role=dialog], [role=listbox]"
        ) ||
          e.metaKey ||
          e.ctrlKey ||
          e.altKey)
      )
        return;
      if (e.key === "/") {
        e.preventDefault();
        document.getElementById("terminal-search")?.focus();
        return;
      }
      const up = e.key === "ArrowUp" || e.key === "k";
      const down = e.key === "ArrowDown" || e.key === "j";
      if (!up && !down) return;
      e.preventDefault();
      const target = up ? navRef.current.prev : navRef.current.next;
      if (target) router.replace(`/trade/${target}`, { scroll: false });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [router]);

  if (!p) {
    return <TerminalSkeleton />;
  }

  const orders = pf.data?.orders ?? [];
  return (
    <div
      data-fullbleed
      data-terminal
      // While the next player loads, the last one stays on screen (no empty flash) but reads as stale.
      aria-busy={q.isPlaceholderData || undefined}
      className={cn(
        "content-in flex w-full flex-col pb-20 transition-opacity duration-150 lg:h-full lg:min-h-0 lg:border-t lg:border-rule lg:pb-0",
        q.isPlaceholderData && "opacity-60"
      )}
    >
      <div className="flex flex-col max-lg:divide-y max-lg:divide-rule lg:grid lg:h-full lg:min-h-0 lg:grid-cols-[272px_minmax(0,1fr)_320px] lg:divide-x lg:divide-rule">
        <aside
          aria-label="Players"
          className="glass order-5 flex min-h-0 flex-col max-lg:h-[560px] lg:order-none"
        >
          <Watchlist
            list={list}
            selected={p.id}
            query={query}
            setQuery={setQuery}
            position={position}
            setPosition={setPosition}
            sort={sort}
            setSort={setSort}
            onPick={(pid) => go(pid)}
            loading={players.isPending}
          />
        </aside>

        <section
          aria-label={`${p.name} market`}
          className="contents lg:flex lg:min-h-0 lg:min-w-0 lg:flex-col"
        >
          <MarketBar
            p={p}
            onPrev={() => go(nav.prev)}
            onNext={() => go(nav.next)}
            className="order-1 lg:order-none lg:border-b lg:border-rule"
          />
          <div className="order-2 flex min-h-0 flex-col lg:order-none lg:grid lg:flex-1 xl:grid-cols-[minmax(0,1fr)_288px] xl:divide-x xl:divide-rule">
            <ChartPane p={p} />
            {wide ? <BookPane p={p} orders={orders} /> : null}
          </div>
          <Dock
            p={p}
            orders={orders}
            wide={wide}
            className="glass order-4 lg:order-none lg:h-[248px] lg:shrink-0 lg:border-t lg:border-rule"
          />
        </section>

        <aside
          aria-label="Order ticket"
          className="glass order-3 flex min-h-0 flex-col lg:order-none lg:overflow-y-auto lg:overscroll-contain"
        >
          <TradePanel key={p.id} player={p} compact allowLimit shortcuts bare />
          {!wide ? (
            <section
              aria-label="Order book"
              className="border-t border-rule px-4 py-4"
            >
              <h2 className="pb-2 text-[0.84375rem] font-medium text-soft">
                Book
              </h2>
              <OrderBook player={p} orders={orders} />
            </section>
          ) : null}
        </aside>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- the chart pane

// Three a trader reaches for; EMA and Bollinger bands left the toolbar (5 Dec, fewer things on screen).
const INDICATORS = [
  ["vol", "Volume"],
  ["ma", "MA 7"],
  ["rsi", "RSI"],
] as const;

/** A toolbar (range, indicators) over the chart, which takes the rest of the pane's height. */
function ChartPane({ p }: { p: PlayerDetail }) {
  const [range, setRange] = useState<PriceRange>("6D");
  const [ind, setInd] = useState<Indicators>({
    ma: false,
    ema: false,
    bb: false,
    rsi: false,
    vol: true,
  });
  return (
    <div className="flex min-h-0 min-w-0 flex-col">
      <h2 className="sr-only">
        {p.status === "trading"
          ? "Price chart"
          : p.status === "launching"
            ? "Launch curve"
            : "Upcoming launch"}
      </h2>
      {p.status === "trading" ? (
        <>
          <div className="flex h-11 shrink-0 items-center justify-between gap-4 overflow-x-auto border-y border-rule px-3 [scrollbar-width:none] lg:border-t-0 [&::-webkit-scrollbar]:hidden">
            <RangeControl value={range} onChange={setRange} compact />
            <ToggleGroup
              multiple
              aria-label="Indicators"
              className="shrink-0 gap-0.5"
              value={INDICATORS.filter(([k]) => ind[k]).map(([k]) => k)}
              onValueChange={(on) => setInd((s) => ({ ...s, ...Object.fromEntries(INDICATORS.map(([k]) => [k, on.includes(k)])) }))}
            >
              {INDICATORS.map(([k, label]) => (
                <Toggle
                  key={k}
                  value={k}
                  size="sm"
                  className="h-7 rounded-md px-2.5 text-[0.78125rem] pointer-coarse:h-9"
                >
                  {label}
                </Toggle>
              ))}
            </ToggleGroup>
          </div>
          <div className="h-[300px] min-h-0 px-1 pt-2 lg:h-auto lg:flex-1">
            <PriceChart
              key={`${p.id}-${ind.rsi}`}
              playerId={p.id}
              range={range}
              indicators={ind}
              fill
            />
          </div>
        </>
      ) : p.status === "launching" ? (
        <div className="flex min-h-0 flex-1 flex-col justify-center px-4 py-4">
          <BondingCurveChart
            sold={p.curve.sold}
            myAvgEntry={
              p.holding && p.holding.tokens > 0
                ? p.holding.costBasis / p.holding.tokens
                : null
            }
          />
        </div>
      ) : (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState title="Not launched yet">
            Charts appear when the launch opens.
          </EmptyState>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- the book pane (1280px and up)

function PaneTabs({ children }: { children: React.ReactNode }) {
  return (
    <TabsList className="h-11 w-full shrink-0 justify-start gap-5 overflow-x-auto border-b border-rule px-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {children}
    </TabsList>
  );
}

function BookPane({ p, orders }: { p: PlayerDetail; orders: LimitOrder[] }) {
  return (
    <Tabs defaultValue="book" className="min-h-0 gap-0">
      <PaneTabs>
        <TabsTrigger value="book" className="text-[0.84375rem]">
          Book
        </TabsTrigger>
        <TabsTrigger value="trades" className="text-[0.84375rem]">
          <span
            className="live-dot relative mr-1 inline-block size-1.5 rounded-full bg-brand text-brand"
            aria-hidden="true"
          />
          Trades
        </TabsTrigger>
      </PaneTabs>
      <TabsContent
        value="book"
        className="min-h-0 overflow-y-auto overscroll-contain py-1"
      >
        <OrderBook player={p} orders={orders} levels={6} />
      </TabsContent>
      <TabsContent
        value="trades"
        className="min-h-0 overflow-y-auto overscroll-contain"
      >
        <CompactTrades playerId={p.id} />
      </TabsContent>
    </Tabs>
  );
}

// ---------------------------------------------------------------- the dock (under the chart)

function Dock({
  p,
  orders,
  wide,
  className,
}: {
  p: PlayerDetail;
  orders: LimitOrder[];
  wide: boolean;
  className?: string;
}) {
  // On wide screens the book pane carries this player's trades, so the dock opens on positions.
  const [tab, setTab] = useState<string | null>(null);
  const value = tab ?? (wide ? "positions" : "trades");
  return (
    <Tabs
      value={value}
      onValueChange={setTab}
      className={cn("min-h-0 gap-0", className)}
    >
      <PaneTabs>
        {!wide ? (
          <TabsTrigger value="trades" className="text-[0.84375rem]">
            <span
              className="live-dot relative mr-1 inline-block size-1.5 rounded-full bg-brand text-brand"
              aria-hidden="true"
            />
            Trades
          </TabsTrigger>
        ) : null}
        <TabsTrigger value="positions" className="text-[0.84375rem]">
          Positions
        </TabsTrigger>
        <TabsTrigger value="orders" className="text-[0.84375rem]">
          Open orders
          {orders.length ? (
            <span className="fig ml-1 text-soft">{orders.length}</span>
          ) : null}
        </TabsTrigger>
        {p.status === "trading" ? (
          <TabsTrigger value="liquidity" className="text-[0.84375rem]">
            Liquidity
          </TabsTrigger>
        ) : null}
      </PaneTabs>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
        {!wide ? (
          <TabsContent value="trades">
            <TerminalTrades p={p} />
          </TabsContent>
        ) : null}
        <TabsContent value="positions">
          <PositionsMini />
        </TabsContent>
        <TabsContent value="orders">
          <OpenOrders orders={orders} current={p.id} />
        </TabsContent>
        {p.status === "trading" ? (
          <TabsContent value="liquidity">
            <LiquidityPanel player={p} />
          </TabsContent>
        ) : null}
      </div>
    </Tabs>
  );
}

// ---------------------------------------------------------------- the list

function Watchlist({
  list,
  selected,
  query,
  setQuery,
  position,
  setPosition,
  sort,
  setSort,
  onPick,
  loading,
}: {
  list: PlayerSummary[];
  selected: string;
  query: string;
  setQuery: (q: string) => void;
  position: PositionFilter;
  setPosition: (p: PositionFilter) => void;
  sort: PlayerSort;
  setSort: (s: PlayerSort) => void;
  onPick: (id: string) => void;
  loading: boolean;
}) {
  const box = useRef<HTMLUListElement>(null);
  // Keep the selected row in view as ↑/↓ move through the list. Scroll the list only, never the page:
  // scrollIntoView also scrolled the window, which on a phone (list at the bottom) jumped the page on load.
  useEffect(() => {
    const ul = box.current;
    const row = ul?.querySelector<HTMLElement>(`[data-id="${selected}"]`);
    if (!ul || !row) return;
    const top = row.offsetTop - ul.offsetTop;
    if (top < ul.scrollTop) ul.scrollTop = top;
    else if (top + row.offsetHeight > ul.scrollTop + ul.clientHeight)
      ul.scrollTop = top + row.offsetHeight - ul.clientHeight;
  }, [selected]);
  return (
    <>
      <div className="flex shrink-0 flex-col gap-2 border-b border-rule p-3">
        <label className="flex h-8 items-center gap-2 rounded-md px-2.5 ring-1 ring-edge transition-[box-shadow] duration-150 focus-within:ring-ink pointer-coarse:h-11">
          <Search className="size-4 shrink-0 text-faint" aria-hidden="true" />
          <span className="sr-only">Search players</span>
          <input
            id="terminal-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search"
            className="w-full min-w-0 bg-transparent text-base text-ink outline-none placeholder:text-faint sm:text-[0.84375rem]"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear search"
              className="text-faint hover:text-ink"
            >
              <X className="size-3.5" />
            </button>
          ) : (
            <kbd className="hidden h-5 items-center rounded border border-control px-1.5 font-sans text-[0.75rem] text-faint lg:inline-flex">
              /
            </kbd>
          )}
        </label>
        <Segmented value={position} onValueChange={setPosition} aria-label="Position" className="flex w-full gap-1">
          {POSITIONS.map((x) => (
            <Segment
              key={x}
              value={x}
              className={cn(
                "h-7 flex-1 rounded-md text-[0.78125rem] font-semibold pointer-coarse:h-10",
                position === x ? POSITION_ON[x] : "hover:bg-white/[0.04]"
              )}
            >
              {x === "ALL" ? "All" : x}
            </Segment>
          ))}
        </Segmented>
        <div className="flex items-center gap-2">
          <Select
            value={sort}
            onValueChange={(v) => setSort(v as PlayerSort)}
            items={(Object.keys(SORT_LABEL) as PlayerSort[]).map((k) => ({ value: k, label: SORT_LABEL[k] }))}
          >
            <SelectTrigger
              aria-label="Sort by"
              title={`Sort by ${SORT_LABEL[sort].toLowerCase()}`}
              size="sm"
              className="min-w-0 flex-1 rounded-md pl-2.5 text-[0.84375rem] pointer-coarse:h-10"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(SORT_LABEL) as PlayerSort[]).map((k) => (
                <SelectItem key={k} value={k}>
                  {SORT_LABEL[k]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <QuickBuyAmount className="shrink-0" />
        </div>
      </div>
      <div
        className="flex h-7 shrink-0 items-center justify-between px-4 text-[0.78125rem] text-faint"
        aria-hidden="true"
      >
        <span>Player</span>
        <span>Price · 24h</span>
      </div>
      <ul
        ref={box}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pb-2"
        aria-label="Players"
      >
        {loading ? <WatchlistRowsSkeleton /> : null}
        {!loading && list.length === 0 ? (
          <li className="px-2 py-3 text-[0.84375rem] text-soft">
            No players match
          </li>
        ) : null}
        {list.map((p) => (
          <li key={p.id} data-id={p.id} className="group/row relative">
            <button
              type="button"
              onClick={() => onPick(p.id)}
              aria-current={p.id === selected ? "true" : undefined}
              className={cn(
                "flex h-12 w-full items-center justify-between gap-2 rounded-md px-2.5 text-left transition-colors duration-150 hover:bg-white/[0.04] pointer-coarse:h-12",
                p.id === selected &&
                  "bg-white/[0.05] ring-1 ring-edge ring-inset"
              )}
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <PlayerAvatar id={p.id} size={32} />
                <span className="flex min-w-0 flex-col">
                  <span className="text-[0.84375rem] font-semibold text-ink">
                    ${p.ticker}
                  </span>
                  <span className="truncate text-[0.78125rem] text-faint">
                    {p.name}
                  </span>
                </span>
              </span>
              <span className="flex shrink-0 flex-col items-end transition-opacity duration-150 [@media(hover:hover)]:group-focus-within/row:opacity-0 [@media(hover:hover)]:group-hover/row:opacity-0">
                <LiveFigure
                  value={p.price}
                  format={formatPrice}
                  className="text-[0.78125rem] text-ink"
                />
                {p.status === "trading" ? (
                  <Delta
                    value={p.change24h}
                    decimals={1}
                    className="text-[0.78125rem]"
                  />
                ) : (
                  <span className="text-[0.78125rem] text-soft">
                    {formatPct(p.bondProgress, { decimals: 0 })} bonded
                  </span>
                )}
              </span>
            </button>
            {/* One-tap buy takes the price's place while the pointer is on the row (pointer devices only). */}
            <QuickBuy
              playerId={p.id}
              ticker={p.ticker}
              className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 opacity-0 [@media(hover:hover)]:group-focus-within/row:pointer-events-auto [@media(hover:hover)]:group-focus-within/row:opacity-100 [@media(hover:hover)]:group-hover/row:pointer-events-auto [@media(hover:hover)]:group-hover/row:opacity-100"
            />
          </li>
        ))}
      </ul>
    </>
  );
}

/** This player's trades; while they're few, the rest of the market fills in under them. */
function TerminalTrades({ p }: { p: PlayerDetail }) {
  const own = useRecentTrades(p.id, 10);
  const n = own.data?.length ?? 0;
  return (
    <div className="flex flex-col gap-3">
      <TradeFeed playerId={p.id} limit={10} />
      {own.data && n < 6 ? (
        <section
          aria-labelledby="market-trades"
          className="flex flex-col gap-1"
        >
          <h3
            id="market-trades"
            className="px-2 text-[0.84375rem] font-medium text-soft"
          >
            Across the market
          </h3>
          <TradeFeed playerId={null} limit={8 - n} />
        </section>
      ) : null}
    </div>
  );
}

function OpenOrders({
  orders,
  current,
}: {
  orders: LimitOrder[];
  current: string;
}) {
  const session = useSession();
  const cancel = useCancelOrder();
  const cancelPhase = usePhase(cancel, { hold: 900 });
  if (!session.data)
    return <SignedOutState title="Sign in to place limit orders" />;
  if (!orders.length)
    return (
      <p className="py-3 text-[0.90625rem] text-soft">
        No open orders. Switch the ticket to Limit to rest one on the pool.
      </p>
    );
  const sorted = [...orders].sort(
    (a, b) =>
      Number(b.playerId === current) - Number(a.playerId === current) ||
      b.createdAt - a.createdAt
  );
  return (
    <ul className="flex flex-col divide-y divide-rule text-[0.84375rem]">
      {sorted.map((o) => (
        <li
          key={o.id}
          className="flex items-center justify-between gap-3 py-2.5"
        >
          <span className="flex items-center gap-2">
            <span
              className={cn(
                "font-semibold",
                o.side === "buy" ? "text-up" : "text-down"
              )}
            >
              {o.side === "buy" ? "Buy" : "Sell"}
            </span>
            <Link
              href={`/trade/${o.playerId}`}
              className="font-medium text-ink hover:underline"
            >
              ${o.ticker}
            </Link>
            <span className="text-soft">
              {o.side === "buy" ? (
                <span className="fig">{formatUsd(o.usdc)}</span>
              ) : (
                <span className="fig">
                  {Math.floor(o.tokens).toLocaleString("en-US")} tokens
                </span>
              )}{" "}
              at <span className="fig text-ink">{formatPrice(o.price)}</span>
            </span>
          </span>
          <ActionButton
            variant="ghost"
            size="xs"
            onClick={() => cancel.mutate(o.id)}
            phase={cancel.variables === o.id ? cancelPhase : "idle"}
            disabled={cancelPhase !== "idle" && cancel.variables !== o.id}
            pending="Cancelling"
            success="Cancelled"
            error="Try again"
          >
            Cancel
          </ActionButton>
        </li>
      ))}
    </ul>
  );
}
