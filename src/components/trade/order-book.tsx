"use client";

import { memo, useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { LiveFigure } from "@/components/common/bits";
import {
  formatPct,
  formatPrice,
  formatTokensCompact,
  formatUsdCompact,
} from "@/lib/format";
import type { BookLevel } from "@score/core";
import type { LimitOrder, PlayerDetail } from "@/lib/protocol/types";
import { useRecentTrades } from "@/lib/protocol/react/hooks";
import { useBookPick } from "@/lib/protocol/react/ui-store";
import { cn } from "@/lib/utils";

/**
 * The pool's liquidity as an order book: asks above, bids below, the mid large with the way it last moved and the
 * spread beside it, buy against sell pressure at the foot. Levels sit on a fixed price grid (packages/core
 * `gridBook`), so a trade changes the level touching the mid while the ones behind it hold still, and the ladder
 * steps a level when the price crosses a tick, the way an exchange book behaves.
 *
 * Each row carries two depth layers (after Backpack and Bullet): the running total as a faint fill and that level's
 * own size as a stronger bar over it, both right-anchored and sliding by scaleX (transform only, 240 ms strong
 * ease-out, retargeting mid-slide). A level whose size just changed flashes its side's colour once (an opacity
 * fade on its own layer, after Hyperliquid). Rows are keyed by price, so a level keeps its bar and its flash as the
 * ladder steps around it. The stream moves this book directly (a `tick` event patches the cache), no refetch.
 */
export function OrderBook({
  player,
  orders,
  levels = 6,
  className,
}: {
  player: PlayerDetail;
  orders: LimitOrder[];
  levels?: number;
  className?: string;
}) {
  const book = player.book;
  const mid = book?.mid ?? player.price;
  const prevMid = useRef(mid);
  const [dir, setDir] = useState<"up" | "down">("up");
  useEffect(() => {
    if (mid !== prevMid.current) setDir(mid > prevMid.current ? "up" : "down");
    prevMid.current = mid;
  }, [mid]);

  const a = book ? book.asks.slice(0, levels) : [];
  const b = book ? book.bids.slice(0, levels) : [];

  if (!book) {
    return (
      <p
        className={cn(
          "py-3 text-[0.90625rem] leading-[1.5] text-soft",
          className
        )}
      >
        The book opens when {player.name.split(" ").slice(-1)[0]} bonds. Until
        then, buys fill on the launch curve.
      </p>
    );
  }
  const maxCum = Math.max(
    a.at(-1)?.cumulativeTokens ?? 0,
    b.at(-1)?.cumulativeTokens ?? 0,
    1
  );
  const maxSize = Math.max(
    ...a.map((l) => l.tokens),
    ...b.map((l) => l.tokens),
    1
  );
  const mine = orders.filter((o) => o.playerId === player.id);
  const markAt = (rows: BookLevel[], side: "buy" | "sell") => {
    const marks = new Set<number>();
    for (const o of mine.filter((x) => x.side === side)) {
      let best = 0;
      rows.forEach((l, i) => {
        if (Math.abs(l.price - o.price) < Math.abs(rows[best]!.price - o.price))
          best = i;
      });
      marks.add(best);
    }
    return marks;
  };
  const askMarks = markAt(a, "sell");
  const bidMarks = markAt(b, "buy");
  const spread = a[0] && b[0] ? a[0].price - b[0].price : 0;
  const row = (l: BookLevel, side: "ask" | "bid", marked: boolean) => (
    <Row
      key={`${side}${l.price}`}
      price={l.price}
      tokens={l.tokens}
      usdc={l.usdc}
      cum={Math.min(1, l.cumulativeTokens / maxCum)}
      size={Math.min(1, l.tokens / maxSize)}
      side={side}
      mine={marked}
      playerId={player.id}
    />
  );

  return (
    <div className={cn("flex flex-col text-[0.84375rem]", className)}>
      {/* The table holds only rows (axe aria-required-children); the pressure strip sits after it. */}
      <div
        role="table"
        aria-label={`Order book for $${player.ticker}`}
        className="flex flex-col"
      >
        <div
          role="row"
          className="grid h-8 grid-cols-[1fr_1fr_1fr] items-center px-3 text-[0.78125rem] text-faint"
        >
          <span role="columnheader">Price</span>
          <span role="columnheader" className="text-right">
            Size
          </span>
          <span role="columnheader" className="text-right">
            Total
          </span>
        </div>
        {a.map((l, i) => row(l, "ask", askMarks.has(i))).reverse()}
        <div
          role="row"
          className="flex h-11 items-center justify-between gap-3 border-y border-rule px-3"
        >
          <span
            role="cell"
            className={cn(
              "flex items-center gap-1",
              dir === "up" ? "text-up" : "text-down"
            )}
          >
            <LiveFigure
              value={mid}
              format={formatPrice}
              className="fig-prop text-[1.25rem] leading-none"
            />
            {dir === "up" ? (
              <ArrowUp className="size-4" aria-label="last move up" />
            ) : (
              <ArrowDown className="size-4" aria-label="last move down" />
            )}
          </span>
          <span
            role="cell"
            className="flex shrink-0 items-center gap-2 text-[0.78125rem]"
          >
            <span className="rounded-[3px] px-1.5 py-0.5 text-soft ring-1 ring-edge ring-inset">
              Spread
            </span>
            <span
              className="fig text-soft"
              title={`${formatPrice(spread)} between the best ask and the best bid`}
            >
              {formatPct(mid > 0 ? spread / mid : 0, { decimals: 2 })}
            </span>
          </span>
        </div>
        {b.map((l, i) => row(l, "bid", bidMarks.has(i)))}
      </div>
      <Pressure playerId={player.id} />
    </div>
  );
}

/** One level. Memoised on its numbers, so a trade re-renders only the levels it changed. */
const Row = memo(function Row({
  price,
  tokens,
  usdc,
  cum,
  size,
  side,
  mine,
  playerId,
}: {
  price: number;
  tokens: number;
  usdc: number;
  cum: number;
  size: number;
  side: "ask" | "bid";
  mine: boolean;
  playerId: string;
}) {
  const setPick = useBookPick((s) => s.setPick);
  // The size this level last showed and how often it has changed (the flash's key): the previous-value pattern,
  // so a re-render that changes nothing never replays the flash.
  const [last, setLast] = useState(tokens);
  const [flash, setFlash] = useState(0);
  if (tokens !== last) {
    setLast(tokens);
    if (Math.abs(tokens - last) > Math.max(tokens, last) * 0.005)
      setFlash(flash + 1);
  }
  const use = () => setPick(playerId, price);
  return (
    // The whole level picks its price for a limit order (the price is also a real button, for the keyboard).
    <div
      role="row"
      onClick={use}
      className="group/level relative grid h-7 cursor-pointer grid-cols-[1fr_1fr_1fr] items-center px-3"
    >
      {/* Running total: faint, square, right-anchored, a hairline of ground between rows. */}
      <span
        aria-hidden="true"
        className={cn(
          "absolute top-px right-0 bottom-0 left-0 origin-right transition-transform duration-[240ms] ease-out-strong motion-reduce:transition-none",
          side === "ask" ? "bg-ask-fill" : "bg-bid-fill"
        )}
        style={{ transform: `scaleX(${cum})` }}
      />
      {/* This level's own size, stronger, over the total. */}
      <span
        aria-hidden="true"
        className={cn(
          "absolute top-px right-0 bottom-0 left-0 origin-right transition-transform duration-[240ms] ease-out-strong motion-reduce:transition-none",
          side === "ask" ? "bg-ask-bar" : "bg-bid-bar"
        )}
        style={{ transform: `scaleX(${size})` }}
      />
      {/* Changed just now: one flash of the side's colour, remounted by its count so each change replays it. */}
      {flash > 0 ? (
        <span
          key={flash}
          aria-hidden="true"
          className={cn(
            "level-flash absolute top-px right-0 bottom-0 left-0",
            side === "ask" ? "bg-down/10" : "bg-up/10"
          )}
        />
      ) : null}
      {/* Hover: a neutral lift over the bars, so the level reads as something you can pick. */}
      <span
        aria-hidden="true"
        className="absolute top-px right-0 bottom-0 left-0 bg-white/[0.06] opacity-0 transition-opacity duration-150 group-hover/level:opacity-100"
      />
      <span
        role="cell"
        className={cn(
          "fig relative flex items-center gap-1.5",
          side === "ask" ? "text-down" : "text-up"
        )}
      >
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            use();
          }}
          aria-label={`Use ${formatPrice(price)} as the limit price`}
          className="rounded-[3px] focus-visible:outline-2 focus-visible:outline-offset-1"
        >
          {formatPrice(price)}
        </button>
        {mine ? (
          <span
            className="size-1.5 rounded-full bg-ink"
            role="img"
            aria-label="Your order"
          />
        ) : null}
      </span>
      <span role="cell" className="fig relative text-right text-ink">
        {formatTokensCompact(tokens)}
      </span>
      <span role="cell" className="fig relative text-right text-soft">
        {formatUsdCompact(usdc)}
      </span>
    </div>
  );
});

/** Buy against sell pressure over this player's latest trades, by dollars (ordr's foot of the book). */
function Pressure({ playerId }: { playerId: string }) {
  const q = useRecentTrades(playerId, 50);
  const trades = q.data ?? [];
  const buy = trades
    .filter((t) => t.side === "buy")
    .reduce((x, t) => x + t.usdc, 0);
  const sell = trades
    .filter((t) => t.side === "sell")
    .reduce((x, t) => x + t.usdc, 0);
  const share = buy + sell > 0 ? buy / (buy + sell) : 0.5;
  return (
    <div
      className="flex flex-col gap-2 border-t border-rule px-3 pt-3 pb-1"
      aria-label={`Buys ${Math.round(share * 100)}% of the last ${trades.length} trades by value`}
    >
      <div className="flex items-baseline justify-between text-[0.78125rem]">
        <span className="text-up">
          Buy <span className="fig">{formatPct(share, { decimals: 0 })}</span>
        </span>
        <span className="text-down">
          <span className="fig">{formatPct(1 - share, { decimals: 0 })}</span>{" "}
          Sell
        </span>
      </div>
      <div
        className="relative h-1 overflow-hidden rounded-full bg-down"
        aria-hidden="true"
      >
        <span
          className="absolute inset-0 origin-left bg-up transition-transform duration-300 ease-out-strong motion-reduce:transition-none"
          style={{ transform: `scaleX(${share})` }}
        />
      </div>
    </div>
  );
}
