"use client";

import { formatUsd, formatUsdCompact } from "@/lib/format";
import { useRecentTrades } from "@/lib/protocol/react/hooks";
import { cn } from "@/lib/utils";

/**
 * Who's winning the tape (pump.fun's coin-page Stats): buys against sells over this player's latest trades,
 * by count and by dollars, the net flow, and one split bar under them, green against red. Counted from the
 * trade feed, so it says which trades it counts rather than inventing a 24h total.
 */
export function FlowStats({
  playerId,
  className,
  limit = 50,
}: {
  playerId: string;
  className?: string;
  limit?: number;
}) {
  const q = useRecentTrades(playerId, limit);
  const trades = q.data ?? [];
  const buys = trades.filter((t) => t.side === "buy");
  const sells = trades.filter((t) => t.side === "sell");
  const bUsd = buys.reduce((a, t) => a + t.usdc, 0);
  const sUsd = sells.reduce((a, t) => a + t.usdc, 0);
  const net = bUsd - sUsd;
  const total = bUsd + sUsd;
  const share = total > 0 ? bUsd / total : 0.5;
  return (
    <section
      aria-label="Buys and sells"
      className={cn("flex flex-col gap-2.5", className)}
    >
      <div className="flex items-baseline justify-between text-[0.84375rem]">
        <h2 className="font-medium text-ink">Flow</h2>
        <span className="text-[0.78125rem] text-faint">
          {trades.length ? `last ${trades.length} trades` : "no trades yet"}
        </span>
      </div>
      <dl className="grid grid-cols-3 gap-2 text-[0.78125rem]">
        <div className="flex flex-col gap-1">
          <dt className="text-faint">Buys</dt>
          <dd className="fig text-[0.84375rem] text-up">
            {buys.length}{" "}
            <span className="text-soft">/ {formatUsdCompact(bUsd)}</span>
          </dd>
        </div>
        <div className="flex flex-col gap-1">
          <dt className="text-faint">Sells</dt>
          <dd className="fig text-[0.84375rem] text-down">
            {sells.length}{" "}
            <span className="text-soft">/ {formatUsdCompact(sUsd)}</span>
          </dd>
        </div>
        <div className="flex flex-col items-end gap-1">
          <dt className="text-faint">Net</dt>
          <dd
            className={cn(
              "fig text-[0.84375rem] font-medium",
              net > 0.005 ? "text-up" : net < -0.005 ? "text-down" : "text-soft"
            )}
          >
            {formatUsd(net, {
              signed: true,
              decimals: Math.abs(net) >= 100 ? 0 : 2,
            })}
          </dd>
        </div>
      </dl>
      {/* Sells are the track, buys scale over it from the left (transform only, so the split can move every trade). */}
      <div
        className="relative h-1 overflow-hidden rounded-full bg-down"
        role="img"
        aria-label={`Buys ${Math.round(share * 100)}% of the dollars traded`}
      >
        <span
          className="absolute inset-0 origin-left rounded-full bg-up transition-transform duration-300 ease-out-strong"
          style={{ transform: `scaleX(${share})` }}
        />
      </div>
    </section>
  );
}
