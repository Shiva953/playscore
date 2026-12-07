"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import type * as React from "react";
import {
  Countdown,
  Delta,
  LiveFigure,
  PositionBadge,
  Ticker,
} from "@/components/common/bits";
import { Money } from "@/components/common/money";
import { PlayerAvatar } from "@/components/common/kit";
import { FlowStats } from "@/components/live/flow-stats";
import { QuickBuy, QuickBuyPresets } from "@/components/live/quick-buy";
import { EmptyState } from "@/components/common/states";
import { Button } from "@/components/ui/button";
import {
  LaunchFocusSkeleton,
  LaunchSkeleton,
} from "@/components/common/skeletons";
import { BondingCurveChart } from "@/components/player/charts";
import { TradePanel } from "@/components/player/trade-panel";
import {
  formatPct,
  formatPrice,
  formatRelative,
  formatUsd,
  formatUsdCompact,
} from "@/lib/format";
import type { PlayerSummary } from "@/lib/protocol/types";
import { useNow, usePlayer, usePlayers } from "@/lib/protocol/react/hooks";
import { cn } from "@/lib/utils";
import type { PositionCode } from "@score/core";

const PANEL = "rounded-2xl glass ring-1 ring-edge ring-inset";
const THRESHOLD = 25_000;

type Sort = "bonding" | "newest" | "cheapest";
const SORTS: [Sort, string][] = [
  ["bonding", "Closest to bonding"],
  ["newest", "Newest"],
  ["cheapest", "Lowest price"],
];
const POSITIONS: ("ALL" | PositionCode)[] = ["ALL", "FWD", "MID", "DEF", "GK"];

/**
 * Launch: where the ICOs happen. The figures that say the launchpad is alive (pump.fun's and perpspad's
 * headers), one launch in focus with its curve, flow and a ticket, then every live launch as a card with
 * one-tap buys at a size set once for the list, what starts next and what just bonded.
 */
export function LaunchPage({ selected }: { selected?: string }) {
  const router = useRouter();
  const q = usePlayers();
  const [sort, setSort] = useState<Sort>("bonding");
  const [pos, setPos] = useState<"ALL" | PositionCode>("ALL");
  const all = useMemo(() => q.data ?? [], [q.data]);
  const live = useMemo(
    () =>
      all
        .filter((p) => p.status === "launching")
        .sort((a, b) => b.bondProgress - a.bondProgress),
    [all]
  );
  const shown = useMemo(() => {
    const l = live.filter((p) => pos === "ALL" || p.position === pos);
    if (sort === "newest")
      return [...l].sort((a, b) => (b.launchAt ?? 0) - (a.launchAt ?? 0));
    if (sort === "cheapest") return [...l].sort((a, b) => a.price - b.price);
    return l;
  }, [live, sort, pos]);
  const next = useMemo(
    () =>
      all
        .filter((p) => p.status === "scheduled")
        .sort((a, b) => (a.launchAt ?? Infinity) - (b.launchAt ?? Infinity)),
    [all]
  );
  const bonded = useMemo(
    () =>
      all
        .filter((p) => p.status === "trading" && p.bondedAt)
        .sort((a, b) => (b.bondedAt ?? 0) - (a.bondedAt ?? 0)),
    [all]
  );
  const focus = live.find((p) => p.id === selected) ?? live[0];

  if (q.isPending) {
    return <LaunchSkeleton />;
  }

  const raised = live.reduce((a, p) => a + p.raised, 0);

  // Picking a launch swaps the panel at the top, so bring it into view (instant under reduced motion).
  const pick = (id: string) => {
    router.replace(`/launch?p=${id}`, { scroll: false });
    const reduce = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches;
    window.scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" });
  };

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-5">
        <div className="flex max-w-[64ch] flex-col gap-1.5">
          <h1 className="text-[2rem] leading-[1.12] font-semibold text-ink">
            Launch
          </h1>
          <p className="text-[0.90625rem] text-soft">
            Players launch on a bonding curve: the earlier you buy, the cheaper
            they are. At $25,000 raised the curve bonds and a trading pool
            opens.
          </p>
        </div>
        <dl className={cn(PANEL, "grid grid-cols-3 divide-x divide-rule")}>
          <HeadStat label="Live now">{live.length}</HeadStat>
          <HeadStat label="Raised on curves">
            {formatUsdCompact(raised)}
          </HeadStat>
          <HeadStat label="Next launch">
            {next[0]?.launchAt ? (
              <Countdown to={next[0].launchAt} className="text-brand" />
            ) : (
              "–"
            )}
          </HeadStat>
        </dl>
      </header>

      {focus ? (
        <Focus id={focus.id} />
      ) : (
        <EmptyState title="No live launches right now">
          The next players launch at 14:00 and 20:00 UTC. They appear here the
          moment their curve opens.
        </EmptyState>
      )}

      {live.length ? (
        <section
          aria-labelledby="live-title"
          className="flex min-w-0 flex-col gap-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2
              id="live-title"
              className="text-[1.375rem] leading-[1.2] font-semibold text-ink"
            >
              Live launches <span className="fig text-soft">{live.length}</span>
            </h2>
            <QuickBuyPresets />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div role="group" aria-label="Sort launches" className="flex gap-1">
              {SORTS.map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={sort === k}
                  onClick={() => setSort(k)}
                  className={cn(
                    "h-8 rounded-full px-3 text-[0.84375rem] font-medium transition-colors duration-150 pointer-coarse:h-10",
                    sort === k
                      ? "ring-1 ring-inset ring-ink/25 text-ink"
                      : "text-soft hover:text-ink"
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            <div role="group" aria-label="Position" className="flex gap-1">
              {POSITIONS.map((x) => (
                <button
                  key={x}
                  type="button"
                  aria-pressed={pos === x}
                  onClick={() => setPos(x)}
                  className={cn(
                    "h-8 min-w-11 rounded-full px-3 text-[0.78125rem] font-semibold transition-colors duration-150 pointer-coarse:h-10",
                    pos === x
                      ? "ring-1 ring-inset ring-ink/25 text-ink"
                      : "text-soft hover:text-ink"
                  )}
                >
                  {x === "ALL" ? "All" : x}
                </button>
              ))}
            </div>
          </div>
          {shown.length ? (
            <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
              {shown.map((p) => (
                <li key={p.id}>
                  <LaunchCard
                    p={p}
                    active={p.id === focus?.id}
                    next={p.id === live[0]?.id && live.length > 1}
                    onPick={() => pick(p.id)}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState
              title="No live launches in this position"
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setPos("ALL")}
                >
                  Show all positions
                </Button>
              }
            />
          )}
        </section>
      ) : null}

      <div className="grid gap-8 lg:grid-cols-2 lg:gap-6">
        <StartingNext list={next.slice(0, 8)} />
        <JustBonded list={bonded.slice(0, 8)} />
      </div>
    </div>
  );
}

function HeadStat({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5 px-5 py-4">
      <dt className="text-[0.78125rem] text-faint">{label}</dt>
      <dd className="fig fig-prop text-[1.25rem] leading-none text-ink">
        {children}
      </dd>
    </div>
  );
}

/** The launch in focus: who, the raise against the $25,000 line, the curve, the flow, and a ticket. */
function Focus({ id }: { id: string }) {
  const q = usePlayer(id);
  if (!q.data) return <LaunchFocusSkeleton />;
  const p = q.data;
  const left = Math.max(0, p.curve.threshold - p.raised);
  return (
    <section
      aria-label={`${p.name} launch`}
      className="content-in grid gap-3 lg:grid-cols-[minmax(0,1fr)_380px]"
    >
      <div className={cn(PANEL, "flex min-w-0 flex-col")}>
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-rule p-5 md:px-6">
          <div className="flex min-w-0 items-center gap-4">
            <PlayerAvatar id={p.id} size={56} />
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex items-center gap-2">
                <Ticker
                  ticker={p.ticker}
                  className="text-[0.96875rem] text-ink"
                />
                <PositionBadge position={p.position} />
                <span className="rounded-full bg-brand-tint px-2 py-0.5 text-[0.78125rem] font-medium text-brand">
                  On the curve
                </span>
              </div>
              <Link
                href={`/player/${p.id}`}
                className="truncate text-[0.96875rem] text-soft hover:text-ink"
              >
                {p.name}{" "}
                <span className="text-faint">
                  {p.club}, {p.leagueName}
                </span>
              </Link>
            </div>
          </div>
          <dl className="flex gap-6">
            <div className="flex flex-col gap-1">
              <dt className="text-[0.78125rem] text-faint">Curve price</dt>
              <dd className="flex h-7 items-end leading-none">
                <LiveFigure
                  value={p.price}
                  format={formatPrice}
                  className="fig-prop text-[1.5rem] leading-none text-ink"
                />
              </dd>
            </div>
            <div className="flex flex-col gap-1">
              <dt className="text-[0.78125rem] text-faint">Raised</dt>
              <dd className="flex h-7 items-end leading-none">
                <Money
                  value={p.raised}
                  decimals={0}
                  className="text-[1.5rem] text-brand"
                />
              </dd>
            </div>
          </dl>
        </div>

        <div className="flex flex-col gap-2.5 px-5 pt-5 md:px-6">
          <div className="flex items-baseline justify-between text-[0.84375rem]">
            <span className="text-soft">
              <span className="fig text-ink">
                {formatUsd(left, { decimals: 0 })}
              </span>{" "}
              to bond
            </span>
            <span className="fig font-medium text-brand">
              {formatPct(p.bondProgress, { decimals: 0 })}
            </span>
          </div>
          <div
            className="relative h-2 overflow-hidden rounded-full bg-raised"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(p.bondProgress * 100)}
            aria-label={`${p.name} bonding progress`}
          >
            <span
              className="absolute inset-y-0 left-0 w-full origin-left rounded-full bg-brand transition-transform duration-600 ease-out-strong"
              style={{ transform: `scaleX(${Math.min(1, p.bondProgress)})` }}
            />
          </div>
          <span className="text-right text-[0.78125rem] text-faint">
            Pool opens at {formatPrice(p.curve.poolOpenPrice)}
          </span>
        </div>

        <div className="px-3 pt-4 md:px-4">
          <BondingCurveChart
            sold={p.curve.sold}
            myAvgEntry={
              p.holding && p.holding.tokens > 0
                ? p.holding.costBasis / p.holding.tokens
                : null
            }
          />
        </div>

        <div className="border-t border-rule p-5 md:px-6">
          <FlowStats playerId={p.id} />
        </div>
      </div>
      <TradePanel key={p.id} player={p} compact />
    </section>
  );
}

function LaunchCard({
  p,
  active,
  next,
  onPick,
}: {
  p: PlayerSummary;
  active: boolean;
  next: boolean;
  onPick: () => void;
}) {
  return (
    <div className="relative h-full">
      <button
        type="button"
        onClick={onPick}
        aria-pressed={active}
        className={cn(
          PANEL,
          "flex h-full w-full flex-col gap-4 p-4 text-left transition-colors duration-150 hover:bg-glass-hover",
          active && "ring-brand/50"
        )}
      >
        {/* pr-16 keeps the identity clear of the quick-buy pill in the card's top-right corner. */}
        <span className="flex min-w-0 items-center gap-3 pr-16">
          <PlayerAvatar id={p.id} size={44} />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="flex items-center gap-2">
              <Ticker
                ticker={p.ticker}
                className="text-[0.90625rem] text-ink"
              />
              <PositionBadge position={p.position} />
            </span>
            <span className="truncate text-[0.84375rem] text-soft">
              {p.name}
            </span>
          </span>
        </span>
        <span className="flex items-end justify-between gap-3">
          <span className="flex flex-col gap-1">
            <span className="text-[0.78125rem] text-faint">Raised</span>
            <span className="flex items-baseline gap-1.5">
              <LiveFigure
                value={p.raised}
                format={(n) => formatUsd(n, { decimals: 0 })}
                className="fig-prop text-[1.25rem] leading-none text-ink"
              />
              <span className="text-[0.78125rem] text-faint">of $25k</span>
            </span>
          </span>
          <span className="flex flex-col items-end gap-1">
            <span className="text-[0.78125rem] text-faint">Price</span>
            <LiveFigure
              value={p.price}
              format={formatPrice}
              className="text-[0.84375rem] text-ink"
            />
          </span>
        </span>
        <span className="flex flex-col gap-2">
          <span
            className="relative h-1.5 overflow-hidden rounded-full bg-raised"
            aria-hidden="true"
          >
            <span
              className="absolute inset-y-0 left-0 w-full origin-left rounded-full bg-brand transition-transform duration-600 ease-out-strong"
              style={{
                transform: `scaleX(${Math.min(1, p.raised / THRESHOLD)})`,
              }}
            />
          </span>
          <span className="flex items-center justify-between text-[0.78125rem]">
            <span className="fig text-soft">
              {formatPct(p.bondProgress, { decimals: 0 })} bonded
            </span>
            {next ? (
              <span className="shrink-0 font-medium text-brand">
                Bonds next
              </span>
            ) : null}
          </span>
        </span>
      </button>
      {/* A sibling, not a child: a button can't hold a button. It sits in the card's top-right corner. */}
      <QuickBuy
        playerId={p.id}
        ticker={p.ticker}
        className="absolute top-4 right-4"
      />
    </div>
  );
}

function StartingNext({ list }: { list: PlayerSummary[] }) {
  return (
    <section
      aria-labelledby="next-title"
      className={cn(PANEL, "flex min-w-0 flex-col")}
    >
      <div className="flex h-12 items-center justify-between gap-3 border-b border-rule px-5">
        <h3 id="next-title" className="text-[0.96875rem] font-medium text-ink">
          Starting next
        </h3>
        <span className="text-[0.78125rem] text-faint">
          14:00 and 20:00 UTC on weekdays
        </span>
      </div>
      {list.length ? (
        <ul className="flex flex-col divide-y divide-rule">
          {list.map((p) => (
            <li
              key={p.id}
              className="flex items-center justify-between gap-3 px-5 py-3"
            >
              <Link
                href={`/player/${p.id}`}
                className="flex min-w-0 flex-1 items-center gap-3 overflow-hidden hover:text-ink"
              >
                <PlayerAvatar
                  id={p.id}
                  size={32}
                  mark={false}
                  className="shrink-0 rounded-[9px]"
                />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="flex items-center gap-2">
                    <Ticker
                      ticker={p.ticker}
                      className="text-[0.84375rem] text-ink"
                    />
                    <PositionBadge position={p.position} />
                  </span>
                  <span className="truncate text-[0.84375rem] text-soft">
                    {p.name}
                  </span>
                </span>
              </Link>
              <span className="flex shrink-0 flex-col items-end gap-0.5 text-[0.78125rem]">
                {p.launchAt ? (
                  <>
                    <Countdown
                      to={p.launchAt}
                      className="fig text-[0.90625rem] text-ink"
                    />
                  </>
                ) : (
                  <span className="text-soft">Soon</span>
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-5 py-4 text-[0.90625rem] text-soft">
          Everyone has launched. New launches are chosen by holder vote from
          Season 1.
        </p>
      )}
    </section>
  );
}

function JustBonded({ list }: { list: PlayerSummary[] }) {
  const now = useNow();
  return (
    <section
      aria-labelledby="bonded-title"
      className={cn(PANEL, "flex min-w-0 flex-col")}
    >
      <div className="flex h-12 items-center justify-between gap-3 border-b border-rule px-5">
        <h3
          id="bonded-title"
          className="text-[0.96875rem] font-medium text-ink"
        >
          Just bonded
        </h3>
        <span className="text-[0.78125rem] text-faint">
          Now trading in their pool
        </span>
      </div>
      {list.length ? (
        <ul className="flex flex-col divide-y divide-rule">
          {list.map((p) => (
            <li key={p.id}>
              <Link
                href={`/trade/${p.id}`}
                className="flex items-center justify-between gap-3 px-5 py-3 transition-colors duration-150 hover:bg-glass-hover"
              >
                <span className="flex min-w-0 items-center gap-3">
                  <PlayerAvatar
                    id={p.id}
                    size={32}
                    mark={false}
                    className="shrink-0 rounded-[9px]"
                  />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <Ticker
                      ticker={p.ticker}
                      className="text-[0.84375rem] text-ink"
                    />
                    <span className="truncate text-[0.84375rem] text-soft">
                      {p.name}
                    </span>
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-5 text-[0.78125rem]">
                  <span className="text-faint max-sm:hidden">
                    {now && p.bondedAt
                      ? `bonded ${formatRelative(p.bondedAt, now)}`
                      : ""}
                  </span>
                  <span className="flex flex-col items-end gap-0.5">
                    <LiveFigure
                      value={p.price}
                      format={formatPrice}
                      className="text-[0.90625rem] text-ink"
                    />
                    <Delta
                      value={p.change24h}
                      decimals={1}
                      className="text-[0.78125rem]"
                    />
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-5 py-4 text-[0.90625rem] text-soft">
          Nobody has bonded yet. Players move here the moment their curve
          reaches $25,000.
        </p>
      )}
    </section>
  );
}
