"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Delta, LiveFigure, PositionBadge, StatusBadge } from "@/components/common/bits";
import { PlayerAvatar } from "@/components/common/kit";
import { RollingFigure } from "@/components/common/rolling-figure";
import { formatDateTime, formatPct, formatPrice, formatScore, formatUsd, formatUsdCompact } from "@/lib/format";
import type { PlayerDetail } from "@/lib/protocol/types";
import { cn } from "@/lib/utils";

/**
 * The terminal's market bar (JTX, ordr, Hyperliquid): who, the price, and the market's facts on one line
 * across the top of the chart. The price is the one figure that rolls; everything else is label over value,
 * quiet, in one row that scrolls sideways when the column is narrow.
 */
export function MarketBar({ p, onPrev, onNext, className }: { p: PlayerDetail; onPrev: () => void; onNext: () => void; className?: string }) {
  const dir = Math.abs(p.change24h) < 1e-9 ? "flat" : p.change24h > 0 ? "up" : "down";
  return (
    <div className={cn("flex min-w-0 flex-wrap items-center gap-x-7 gap-y-3 px-4 py-3 min-[1400px]:h-[76px] min-[1400px]:flex-nowrap min-[1400px]:py-0", className)}>
      <div className="flex min-w-0 shrink-0 items-center gap-3">
        <div className="flex flex-col max-lg:hidden">
          <Button variant="ghost" size="icon-xs" onClick={onPrev} aria-label="Previous player" title="Previous player (↑)" className="h-4">
            <ChevronUp aria-hidden="true" />
          </Button>
          <Button variant="ghost" size="icon-xs" onClick={onNext} aria-label="Next player" title="Next player (↓)" className="h-4">
            <ChevronDown aria-hidden="true" />
          </Button>
        </div>
        <PlayerAvatar id={p.id} size={44} />
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex items-center gap-2">
            <h1 className="font-sans text-[1.125rem] leading-[1.25] font-semibold tracking-normal text-ink">${p.ticker}</h1>
            <PositionBadge position={p.position} />
            {p.status !== "trading" ? <StatusBadge status={p.status} progress={p.bondProgress} /> : null}
          </div>
          <Link href={`/player/${p.id}`} className="truncate text-[0.90625rem] text-soft hover:text-ink">
            {p.name} <span className="text-faint">{p.club}</span>
          </Link>
        </div>
      </div>

      <div className="flex min-w-0 flex-1 items-center gap-7 overflow-x-auto max-[1399px]:basis-full [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {p.status === "trading" ? (
          <>
            <span className={cn("shrink-0", dir === "up" ? "text-up" : dir === "down" ? "text-down" : "text-ink")}>
              <RollingFigure value={p.price} format={formatPrice} className="fig-prop text-[2rem] leading-none" />
            </span>
            <Facts>
              <Fact label="24h change">
                <Delta value={p.change24h} className="fig-prop" />
              </Fact>
              <Fact label="Market cap">
                <LiveFigure value={p.marketCap} format={formatUsdCompact} flash={false} className="fig-prop" />
              </Fact>
              <Fact label="24h volume">
                <LiveFigure value={p.volume24h} format={formatUsdCompact} flash={false} className="fig-prop" />
              </Fact>
              <Fact label="Pool depth">
                <LiveFigure value={p.liquidityUsd ?? 0} format={formatUsdCompact} flash={false} className="fig-prop" />
              </Fact>
              {/* Only where the bar has room for them (wide screens), so the facts stay a scannable group. */}
              <Fact label="Form" className="max-[1759px]:hidden">
                {formatScore(p.avgScore)}
              </Fact>
              <Fact label="Last score" hint={p.lastBoardRank ? `#${p.lastBoardRank}` : undefined} className="max-[1759px]:hidden">
                {formatScore(p.lastScore)}
              </Fact>
            </Facts>
          </>
        ) : p.status === "launching" ? (
          <>
            <span className="shrink-0 text-ink">
              <RollingFigure value={p.price} format={formatPrice} className="fig-prop text-[2rem] leading-none" />
            </span>
            {/* The raise is the launch's whole story, so it takes the free width of the bar: a long track from $0
                to $25,000 with what's raised at its start and what's left at its end. */}
            <div className="flex min-w-[220px] max-w-[520px] flex-1 flex-col gap-1.5">
              <div className="flex items-baseline justify-between text-[0.78125rem] whitespace-nowrap text-faint">
                <span>
                  Raised <span className="fig fig-prop ml-1 text-[1.375rem] leading-none text-ink"><LiveFigure value={p.raised} format={(n) => formatUsd(n, { decimals: 0 })} className="fig-prop" /></span>
                  <span className="fig fig-prop ml-2 text-[1.125rem] leading-none text-brand">{formatPct(p.bondProgress, { decimals: 0 })}</span>
                </span>
                <span>
                  <span className="fig text-soft">
                    <LiveFigure value={Math.max(0, p.curve.threshold - p.raised)} format={(n) => formatUsd(n, { decimals: 0 })} flash={false} />
                  </span>{" "}
                  to bond
                </span>
              </div>
              <span className="relative h-1.5 overflow-hidden rounded-full bg-raised" role="progressbar" aria-label="Raised toward $25,000" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(p.bondProgress * 100)}>
                <span className="absolute inset-y-0 left-0 w-full origin-left rounded-full bg-brand transition-transform duration-500 ease-out-strong motion-reduce:transition-none" style={{ transform: `scaleX(${Math.min(1, p.bondProgress)})` }} />
              </span>
            </div>
          </>
        ) : (
          <Facts>
            <Fact label="Launches">{p.launchAt ? formatDateTime(p.launchAt) : "Soon"}</Fact>
          </Facts>
        )}
      </div>
    </div>
  );
}

/**
 * The facts take all the width after the price and spread evenly across it (6 Dec: at fixed gaps they bunched on
 * the left and left the right half of the bar empty). The gap never drops under 28px; when the column is too narrow
 * for that, the row scrolls sideways as before instead of squeezing the figures together.
 */
function Facts({ children }: { children: ReactNode }) {
  return <dl className="grid flex-1 grid-cols-2 gap-x-7 gap-y-3 sm:flex sm:min-w-max sm:items-center sm:justify-between">{children}</dl>;
}

function Fact({ label, hint, children, className }: { label: string; hint?: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex shrink-0 flex-col gap-2", className)}>
      <dt className="text-[0.78125rem] leading-none whitespace-nowrap text-faint">{label}</dt>
      <dd className="fig fig-prop flex items-baseline gap-1.5 text-[1.375rem] leading-none whitespace-nowrap text-ink">
        {children}
        {hint ? <span className="font-sans text-[0.78125rem] font-normal text-faint">{hint}</span> : null}
      </dd>
    </div>
  );
}
