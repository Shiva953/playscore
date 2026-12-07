"use client";

import { useArrivals } from "@/components/live/use-arrivals";
import { formatPrice, formatTokensCompact, formatUsd } from "@/lib/format";
import { useNow, useRecentTrades } from "@/lib/protocol/react/hooks";
import { cn } from "@/lib/utils";

/**
 * This player's trades as a terminal prints them: price in the colour of its side, size, value, age.
 * One 28px row each, newest on top; a trade that arrives tints toward its side once. Yours carry a dot.
 */
export function CompactTrades({ playerId, limit = 40 }: { playerId: string; limit?: number }) {
  const q = useRecentTrades(playerId, limit);
  const now = useNow();
  const trades = q.data ?? [];
  const arrived = useArrivals(q.data?.map((t) => t.id));
  if (q.isPending) return <p className="px-3 py-3 text-[0.84375rem] text-faint">Loading trades</p>;
  if (!trades.length) return <p className="px-3 py-3 text-[0.84375rem] text-soft">No trades yet. The first one shows here as it lands.</p>;
  return (
    <div role="table" aria-label="Recent trades" className="flex flex-col text-[0.84375rem]">
      <div role="row" className="sticky top-0 z-10 grid h-8 grid-cols-[1.1fr_0.9fr_0.9fr_0.8fr] items-center glass-bar px-3 text-faint">
        <span role="columnheader">Price</span>
        <span role="columnheader" className="text-right">
          Size
        </span>
        <span role="columnheader" className="text-right">
          Value
        </span>
        <span role="columnheader" className="text-right">
          Age
        </span>
      </div>
      {trades.map((t) => (
        <div
          role="row"
          key={t.id}
          className={cn("grid h-7 grid-cols-[1.1fr_0.9fr_0.9fr_0.8fr] items-center px-3", arrived(t.id) && (t.side === "buy" ? "tint-up" : "tint-down"))}
        >
          <span role="cell" className={cn("fig flex items-center gap-1.5", t.side === "buy" ? "text-up" : "text-down")}>
            {formatPrice(t.price)}
            {t.mine ? <span className="size-1.5 rounded-full bg-ink" role="img" aria-label="Your trade" /> : null}
          </span>
          <span role="cell" className="fig text-right text-soft">
            {formatTokensCompact(t.tokens)}
          </span>
          <span role="cell" className="fig text-right text-ink">
            {formatUsd(t.usdc, { decimals: t.usdc >= 100 ? 0 : 2 })}
          </span>
          <span role="cell" className="fig truncate text-right whitespace-nowrap text-faint" title={new Date(t.at).toUTCString()}>
            {now ? compactAge(t.at, now) : ""}
          </span>
        </div>
      ))}
    </div>
  );
}

/**
 * A trade's age the way a terminal prints it: one short token that always fits the column (12s, 4m, 3h, 27d, 14w).
 * 6 Dec: the shared relative formatter switches to a full date ("Sun 8 Nov") after a day, which wrapped onto two
 * lines here and ran into the row below. The full time is on hover (title).
 */
function compactAge(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3_600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3_600)}h`;
  if (s < 86_400 * 14) return `${Math.floor(s / 86_400)}d`;
  return `${Math.floor(s / (86_400 * 7))}w`;
}
