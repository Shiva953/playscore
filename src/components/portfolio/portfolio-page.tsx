"use client";

import Link from "next/link";
import { useState } from "react";
import { ArrowDownToLine, ArrowUpFromLine, Copy } from "lucide-react";
import { toast } from "@/components/ui/toast";
import { PLAYERS_BY_ID } from "@score/core";
import { PlayerAvatar } from "@/components/common/kit";
import { orbAddressUrl } from "@/lib/solana/explorer";
import { ActionButton } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Delta, LiveFigure, Sparkline, Ticker } from "@/components/common/bits";
import { EmptyState, ErrorState, LoadingBlock } from "@/components/common/states";
import { PortfolioSkeleton } from "@/components/common/skeletons";
import { UsdcIcon } from "@/components/common/usdc";
import { UserAvatar } from "@/components/common/user-avatar";
import { formatCountdown, formatPct, formatPrice, formatRelative, formatTokens, formatUsd, shortAddress } from "@/lib/format";
import { Money } from "@/components/common/money";
import type { ActivityItem, Portfolio, PositionView } from "@/lib/protocol/types";
import { useCash, useFaucet, useNow, usePlayers, usePortfolio, useRound, useRoundHistory, useSession, useSignIn } from "@/lib/protocol/react/hooks";
import { useUi } from "@/lib/protocol/react/ui-store";
import { ClaimPanel } from "./claim-panel";
import { PortfolioHero } from "./value-chart";
import { cn } from "@/lib/utils";
import { useProtocolClient } from "@/lib/protocol/react/provider";

/**
 * Portfolio as a consumer home (after Phantom's home, Robinhood's portfolio and the .fun profile pages):
 * who you are, one headline figure with its split, the claim moment (or your next chance to earn),
 * your players as cards, then activity in plain sentences, earnings per matchday and points.
 */
export function PortfolioPage() {
  const session = useSession();
  const pf = usePortfolio();
  // A claim empties `claimable` the moment it lands; the card stays until it has shown what it paid.
  const [claiming, setClaiming] = useState(false);
  if (session.isPending || (session.data && pf.isPending)) {
    return <PortfolioSkeleton />;
  }
  if (!session.data) return <SignedOut />;
  if (pf.isError || !pf.data) return <ErrorState error={pf.error} onRetry={() => void pf.refetch()} />;
  const d = pf.data;
  return (
    <div className="content-in grid items-start gap-6 lg:grid-cols-[300px_minmax(0,1fr)] xl:grid-cols-[300px_minmax(0,1fr)_360px]">
      {/* Three columns from 1280px (pump.fun's profile page, at full width): who you are and what you can claim,
          what you hold, how your matchdays went. Below 1280 the third column runs under the second; phones read
          one column in order of importance, the value first. */}
      <aside className="flex min-w-0 flex-col gap-4 max-lg:contents lg:sticky lg:top-24 lg:row-span-2 xl:row-span-1">
        <div className="max-lg:order-3">
          <Profile d={d} />
        </div>
        <div className="max-lg:order-2">{d.claimable.totalUsd > 0.005 || claiming ? <ClaimCard onBusy={setClaiming} /> : <NextChance d={d} />}</div>
        <div className="max-lg:order-8">
          <Points d={d} />
        </div>
      </aside>
      <div className="flex min-w-0 flex-col gap-6 max-lg:contents lg:col-start-2 lg:row-start-1">
        <div className="max-lg:order-1">
          <Hero d={d} />
        </div>
        <div className="max-lg:order-4">
          <PnlStrip d={d} />
        </div>
        <div className="max-lg:order-5">
          <Holdings d={d} />
        </div>
      </div>
      <div className="flex min-w-0 flex-col gap-6 max-lg:contents lg:col-start-2 xl:col-start-3 xl:row-start-1">
        <div className="max-lg:order-7">
          <MatchdayRecord />
        </div>
        <div className="max-lg:order-6">
          <Activity items={d.history} />
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- who you are

function Profile({ d }: { d: Portfolio }) {
  const mode = useProtocolClient().mode;
  const devnet = mode === "devnet";
  const faucet = useFaucet();
  const openFunds = useUi((x) => x.openFunds);
  const s = d.user;
  const copy = () => void navigator.clipboard?.writeText(s.address).then(() => toast.success("Address copied"));
  return (
    <section aria-label="Your account" className={cn(PANEL, "flex flex-col gap-4 p-5")}>
      <div className="flex min-w-0 items-center gap-3">
        <UserAvatar seed={s.address} size={48} />
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex items-center gap-0.5">
            <h1 className="mono-id truncate text-[0.96875rem] font-normal text-ink">
              <span className="sr-only">Portfolio of </span>
              {/* The address opens the wallet on Orb; underlined on hover and focus, like any link. */}
              <a
                href={orbAddressUrl(s.address)}
                target="_blank"
                rel="noopener noreferrer"
                title="View this wallet on Orb"
                className="rounded-sm decoration-soft underline-offset-4 transition-colors duration-150 hover:underline focus-visible:underline"
              >
                {shortAddress(s.address, 5)}
                <span className="sr-only"> (view on Orb, opens in a new tab)</span>
              </a>
            </h1>
            <Button variant="ghost" size="icon-sm" onClick={copy} aria-label="Copy address">
              <Copy aria-hidden="true" />
            </Button>
          </div>
        </div>
      </div>
      <dl className="grid grid-cols-2 gap-3 border-t border-rule pt-4">
        <div className="flex flex-col gap-1">
          <dt className="text-[0.78125rem] text-faint">Cash</dt>
          <dd className="flex h-7 items-end gap-1.5 leading-none">
            <UsdcIcon className="mb-0.5 size-5" />
            <LiveFigure value={d.usdc} format={(n) => formatUsd(n)} className="fig-prop text-[1.5rem] leading-none text-ink" />
          </dd>
        </div>
        <div className="flex flex-col gap-1">
          <dt className="text-[0.78125rem] text-faint">Earned from boards</dt>
          <dd className="flex h-7 items-end leading-none">
            <LiveFigure value={d.dividendsEarned} format={(n) => formatUsd(n)} flash={false} className={cn("fig-prop text-[1.5rem] leading-none", d.dividendsEarned > 0.005 ? "text-brand" : "text-ink")} />
          </dd>
        </div>
      </dl>
      {devnet ? (
        <div className="grid grid-cols-2 gap-2">
          <Button onClick={() => openFunds("deposit")}>
            <ArrowDownToLine aria-hidden="true" />
            Deposit
          </Button>
          <Button variant="secondary" onClick={() => openFunds("withdraw")}>
            <ArrowUpFromLine aria-hidden="true" />
            Withdraw
          </Button>
        </div>
      ) : (
        <Button variant="secondary" onClick={() => faucet.mutate(1_000)} disabled={faucet.isPending}>
          Top up test USDC
        </Button>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- the headline figure and its split

/**
 * What you own, by kind, each in the hue it has everywhere else (15 Nov: this was three greys, and the
 * biggest block of colourless chrome on the page). Cash is USDC's blue, the coin beside every cash figure;
 * players are gold, the colour of holding and of what pays; liquidity is pool water. One hue per kind,
 * three kinds: a chart telling series apart, which is where colour belongs. Dark labels measure 7:1+ on each.
 */
const PANEL = "rounded-2xl glass ring-1 ring-edge ring-inset";

const SPLIT = [
  { key: "cash", label: "Cash", color: "var(--cash)" },
  { key: "players", label: "Players", color: "var(--brand)" },
  { key: "lp", label: "Liquidity", color: "var(--pool)" },
] as const;

function Hero({ d, example = false }: { d: Portfolio; example?: boolean }) {
  const cash = useCash();
  return (
    <PortfolioHero d={d} arriving={example ? 0 : cash.arriving}>
      <Split values={{ cash: d.usdc, players: d.positionsValue, lp: d.lpValue }} total={Math.max(d.totalValue, 0.01)} />
    </PortfolioHero>
  );
}

/** Realised and unrealised, split (pump.fun's profile): what you've banked, what's still riding, what boards paid. */
function PnlStrip({ d }: { d: Portfolio }) {
  const unreal = d.pnl - d.realizedPnl;
  const cells: [string, number, "pnl" | "gold" | "plain"][] = [
    ["Realised P&L", d.realizedPnl, "pnl"],
    ["Unrealised P&L", unreal, "pnl"],
    ["Dividends earned", d.dividendsEarned, "gold"],
  ];
  return (
    <dl className={cn(PANEL, "grid grid-cols-3 divide-x divide-rule")}>
      {cells.map(([label, v, kind]) => (
        <div key={label} className="flex flex-col gap-1.5 px-5 py-4">
          <dt className="text-[0.78125rem] text-faint">{label}</dt>
          <dd
            className={cn(
              "fig fig-prop text-[1.375rem] leading-none",
              kind === "gold" ? (v > 0.005 ? "text-brand" : "text-ink") : kind === "pnl" ? (v > 0.005 ? "text-up" : v < -0.005 ? "text-down" : "text-ink") : "text-ink"
            )}
          >
            {kind === "pnl" ? formatUsd(v, { signed: Math.abs(v) > 0.005 }) : formatUsd(v)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * What you own, as one stacked bar (dataviz: 4px block corners, 2px gaps, share printed where it fits). Point at a
 * kind in the legend, or at its block, and it lights while the rest step back (Bencho's context meter, MIT).
 */
function Split({ values, total }: { values: Record<(typeof SPLIT)[number]["key"], number>; total: number }) {
  const [hi, setHi] = useState<string | null>(null);
  const parts = SPLIT.map((p) => ({ ...p, value: values[p.key], share: values[p.key] / total })).filter((p) => p.value > 0.005);
  const label = parts.map((p) => `${p.label} ${formatUsd(p.value)}, ${formatPct(p.share, { decimals: 0 })}`).join("; ");
  const dim = (k: string) => (hi && hi !== k ? 0.3 : 1);
  return (
    <div className="flex flex-col gap-3" onPointerLeave={() => setHi(null)}>
      <div role="img" aria-label={`Split: ${label}`} className="flex h-7 gap-[2px]">
        {parts.map((p) => (
          <span
            key={p.key}
            title={`${p.label}: ${formatUsd(p.value)} (${formatPct(p.share, { decimals: 1 })})`}
            onPointerEnter={() => setHi(p.key)}
            className="flex min-w-1 items-center overflow-hidden rounded-[4px] px-2 text-[0.78125rem] font-semibold text-ground transition-opacity duration-150"
            style={{ flexGrow: p.share, flexBasis: 0, background: p.color, opacity: dim(p.key) }}
          >
            {p.share >= 0.12 ? formatPct(p.share, { decimals: 0 }) : null}
          </span>
        ))}
      </div>
      <ul className="flex flex-wrap gap-1.5 text-[0.84375rem]">
        {parts.map((p) => (
          <li key={p.key}>
            <button
              type="button"
              onPointerEnter={() => setHi(p.key)}
              onFocus={() => setHi(p.key)}
              onBlur={() => setHi(null)}
              className={cn("flex h-8 items-center gap-2 rounded-full border border-edge px-3 transition-[border-color,opacity] duration-150", hi === p.key ? "border-ink/30" : "")}
              style={{ opacity: dim(p.key) }}
            >
              <span aria-hidden="true" className="size-2 rounded-[2px]" style={{ background: p.color }} />
              <span className="text-soft">{p.label}</span>
              <span className="fig text-ink">{formatUsd(p.value)}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------- the moment

function ClaimCard({ onBusy }: { onBusy: (busy: boolean) => void }) {
  return (
    <section id="claim" aria-label="Claimable dividends" className="rounded-2xl glass p-5 ring-1 ring-brand/30">
      <ClaimPanel compact onBusy={onBusy} />
    </section>
  );
}

/** Nothing to claim: say when the next chance to earn is, in one line. */
function NextChance({ d }: { d: Portfolio }) {
  const r = useRound((x) => ({ round: x.round, phase: x.phase, endsAt: x.phaseEndsAt, provisional: x.my.provisionalUsd, counted: x.my.players.length }));
  const now = useNow();
  if (!r.data) return null;
  const left = now ? formatCountdown(Math.max(0, r.data.endsAt - now)) : "";
  const counting = d.positions.filter((p) => p.countsNextKickoff).length;
  const line =
    r.data.phase === "open"
      ? `Matchday ${r.data.round} kicks off in ${left}. ${counting ? `${counting} of your players will count.` : "Hold a bonded player by then to earn."}`
      : r.data.phase === "live"
        ? `Matchday ${r.data.round} is live. ${r.data.counted ? `You'd take ${formatUsd(r.data.provisional)} if it ended now.` : "None of your players were held at kickoff."}`
        : `Full time. Payouts land here when the data freezes in ${left}.`;
  return (
    <div className={cn(PANEL, "flex flex-col gap-2 px-5 py-4")}>
      <p className="text-[0.90625rem] text-soft">
        <span className={cn("mr-2 inline-block size-2 rounded-full align-middle", r.data.phase === "ended" ? "bg-soft" : "bg-brand")} aria-hidden="true" />
        {line}
      </p>
      <Link href="/matchday" className="text-[0.84375rem] text-ink underline decoration-control underline-offset-4 hover:decoration-ink">
        Open matchday
      </Link>
    </div>
  );
}

// ---------------------------------------------------------------- what you hold

/** Holdings as rows (pump.fun's portfolio): who, what you put in and for how long, then value and P&L. */
function Holdings({ d }: { d: Portfolio }) {
  const players = usePlayers();
  const spark = new Map((players.data ?? []).map((p) => [p.id, p.sparkline]));
  const rows = [...d.positions].sort((a, b) => b.value - a.value);
  return (
    <Tabs defaultValue="players" className={cn(PANEL, "gap-0 overflow-hidden")} id="positions">
      <div className="flex h-12 items-center justify-between gap-3 border-b border-rule px-5">
        <TabsList aria-label="Holdings" className="h-full gap-5">
          <TabsTrigger value="players" className="text-[0.90625rem]">
            Players <span className="fig rounded-md ring-1 ring-inset ring-edge px-1.5 text-[0.78125rem] text-soft">{rows.length}</span>
          </TabsTrigger>
          <TabsTrigger value="lp" className="text-[0.90625rem]">
            Liquidity <span className="fig rounded-md ring-1 ring-inset ring-edge px-1.5 text-[0.78125rem] text-soft">{d.lp.length}</span>
          </TabsTrigger>
        </TabsList>
        <span className="fig text-[0.84375rem] text-soft">{formatUsd(d.positionsValue + d.lpValue)}</span>
      </div>
      <TabsContent value="players">
        {rows.length === 0 ? (
          <div className="p-5">
            <EmptyState
              title="No players yet"
              action={
                <Button size="sm" render={<Link href="/trade" />}>Find players</Button>
              }
            >
              Buy a launching player on the curve, or a bonded one in its pool. Players you hold at kickoff earn from their board finishes.
            </EmptyState>
          </div>
        ) : (
          <ul className="flex flex-col divide-y divide-rule">
            {rows.map((p) => (
              <li key={p.playerId}>
                <HoldingRow p={p} spark={spark.get(p.playerId) ?? []} share={d.positionsValue > 0 ? p.value / d.positionsValue : 0} />
              </li>
            ))}
          </ul>
        )}
      </TabsContent>
      <TabsContent value="lp">
        {d.lp.length === 0 ? (
          <p className="px-5 py-4 text-[0.90625rem] text-soft">No liquidity yet. Add some to a bonded player&apos;s pool from the trade screen and earn 0.25% of every swap.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-rule">
            {d.lp.map((l) => (
              <li key={l.playerId}>
                <Link href={`/player/${l.playerId}`} className="flex items-center justify-between gap-3 px-5 py-3.5 text-[0.90625rem] transition-colors duration-150 hover:bg-glass-hover">
                  <span className="flex min-w-0 items-center gap-3">
                    <PlayerAvatar id={l.playerId} size={36} />
                    <span className="flex min-w-0 flex-col">
                      <Ticker ticker={l.ticker} className="text-ink" />
                      <span className="text-[0.78125rem] text-soft">{formatPct(l.poolShare, { decimals: 3 })} of the pool</span>
                    </span>
                  </span>
                  <span className="flex flex-col items-end">
                    <span className="fig font-medium text-ink">{formatUsd(l.valueUsd)}</span>
                    <span className="text-[0.78125rem] text-soft">
                      fees <span className="fig text-brand">{formatUsd(l.feesEarnedUsd)}</span>
                    </span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </TabsContent>
    </Tabs>
  );
}

/**
 * One holding. The value is the row's headline (a display figure), and a faint gold depth fill runs behind the row
 * as wide as this player's share of everything you hold (the order book's depth bars, used for allocation), so a
 * $13,000 position looks like one next to a $100 position before any number is read.
 */
function HoldingRow({ p, spark, share }: { p: PositionView; spark: number[]; share: number }) {
  const avg = p.tokens > 0 ? p.costBasis / p.tokens : 0;
  return (
    <Link href={`/player/${p.playerId}`} className="relative flex items-center gap-4 px-5 py-4 transition-colors duration-150 hover:bg-glass-hover">
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-0 w-full origin-left bg-brand/[0.07] transition-transform duration-500 ease-out-strong motion-reduce:transition-none"
        style={{ transform: `scaleX(${Math.min(1, Math.max(0, share))})` }}
      />
      <PlayerAvatar id={p.playerId} size={44} className="relative" />
      <span className="relative flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex items-center gap-2">
          <span className="truncate text-[0.96875rem] font-medium text-ink">{p.name}</span>
          <Ticker ticker={p.ticker} className="text-[0.78125rem] text-soft" />
          {p.countsNextKickoff ? (
            <span className="flex shrink-0 items-center gap-1.5 text-[0.78125rem] text-soft max-sm:hidden">
              <span className="size-1.5 rounded-full bg-brand" aria-hidden="true" />
              Counts at kickoff
            </span>
          ) : null}
        </span>
        <span className="fig flex flex-wrap gap-x-3 text-[0.78125rem] text-faint">
          <span>
            <span className="text-brand">{formatPct(share, { decimals: share >= 0.1 ? 0 : 1 })}</span> of holdings
          </span>
          <span>
            Spent <span className="text-soft">{formatUsd(p.costBasis)}</span>
          </span>
          <span className="max-sm:hidden">
            Held <span className="text-soft">{p.holdAgeDays < 1 ? "today" : `${Math.floor(p.holdAgeDays)}d`}</span>
          </span>
          <span className="max-md:hidden">
            Avg entry <span className="text-soft">{formatPrice(avg)}</span>
          </span>
        </span>
      </span>
      <Sparkline values={spark} width={64} height={24} className="relative shrink-0 max-lg:hidden" />
      <span className="relative flex shrink-0 flex-col items-end gap-1">
        <LiveFigure value={p.value} format={(n) => formatUsd(n)} className="fig-prop text-[1.375rem] leading-none text-ink" />
        <Delta value={p.pnl} className="text-[0.84375rem]">
          {formatUsd(p.pnl, { signed: true })} ({formatPct(p.pnlPct, { signed: true, decimals: 1 })})
        </Delta>
      </span>
    </Link>
  );
}

// ---------------------------------------------------------------- what happened

function sentence(a: ActivityItem): { text: string; amount: string; tone: "up" | "ink" | "soft" } {
  const t = a.ticker ? `$${a.ticker}` : "";
  const tok = a.tokens ? formatTokens(a.tokens) : "";
  switch (a.kind) {
    case "buy":
      return { text: `Bought ${[tok, t].filter(Boolean).join(" ")}`, amount: `−${formatUsd(a.usdc)}`, tone: "ink" };
    case "sell":
      return { text: `Sold ${[tok, t].filter(Boolean).join(" ")}`, amount: `+${formatUsd(a.usdc)}`, tone: "ink" };
    case "dividend":
      return { text: t ? `${t} finished top five` : "Your players finished top five", amount: `+${formatUsd(a.usdc)}`, tone: "up" };
    case "claim-usdc":
      return { text: "Claimed dividends in USDC", amount: `+${formatUsd(a.usdc)}`, tone: "up" };
    case "claim-tokens":
      return { text: `Claimed ${tok ? `${tok} tokens` : "dividends in tokens"}`, amount: a.usdc > 0 ? formatUsd(a.usdc) : "", tone: "up" };
    case "lp-add":
      return { text: `Added liquidity${t ? ` to ${t}` : ""}`, amount: `−${formatUsd(a.usdc)}`, tone: "ink" };
    case "lp-remove":
      return { text: `Removed liquidity${t ? ` from ${t}` : ""}`, amount: `+${formatUsd(a.usdc)}`, tone: "ink" };
    case "faucet":
      return { text: "Topped up test USDC", amount: `+${formatUsd(a.usdc)}`, tone: "soft" };
    case "deposit":
      return { text: "Deposit added to your cash", amount: `+${formatUsd(a.usdc)}`, tone: "soft" };
    case "withdraw":
      return { text: "Withdrew from your cash", amount: `−${formatUsd(a.usdc)}`, tone: "ink" };
    case "withdraw-returned":
      return { text: "Unused withdrawal returned", amount: `+${formatUsd(a.usdc)}`, tone: "soft" };
    case "order":
      return { text: a.detail.replace(/^Limit/, `Limit order on ${t}:`), amount: "", tone: "soft" };
    case "order-fill":
      return { text: `${/sell/.test(a.detail) ? "Limit sell" : "Limit buy"} filled · ${tok} ${t}`, amount: `${/sell/.test(a.detail) ? "+" : "−"}${formatUsd(a.usdc)}`, tone: "ink" };
    case "order-cancel":
      return { text: `Cancelled a limit order${t ? ` on ${t}` : ""}`, amount: "", tone: "soft" };
    default:
      // A kind this build has no words for (a newer node, or an old "other" row): its own detail, never a crash.
      return { text: (a as ActivityItem).detail || "Account activity", amount: "", tone: "soft" };
  }
}

function Activity({ items }: { items: ActivityItem[] }) {
  const now = useNow();
  const [all, setAll] = useState(false);
  const shown = all ? items.slice(0, 60) : items.slice(0, 8);
  return (
    <section aria-labelledby="history-title" id="history" className={cn(PANEL, "flex flex-col")}>
      <div className="flex h-12 items-center justify-between gap-3 border-b border-rule px-5">
        <h2 id="history-title" className="text-[0.96875rem] font-medium text-ink">
          Activity
        </h2>
        {items.length > 8 ? (
          <Button variant="link" size="sm" onClick={() => setAll((v) => !v)}>
            {all ? "Show less" : `Show all ${Math.min(items.length, 60)}`}
          </Button>
        ) : null}
      </div>
      {items.length === 0 ? (
        <p className="px-5 py-4 text-[0.90625rem] text-soft">Nothing yet. Your buys, sells, payouts and claims show up here.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-rule px-5" data-testid="history">
          {shown.map((a) => {
            const s = sentence(a);
            return (
              <li key={a.id} className="flex items-center gap-3 py-3">
                {a.playerId && PLAYERS_BY_ID[a.playerId] ? (
                  <PlayerAvatar id={a.playerId} size={32} mark={false} className="rounded-[9px]" />
                ) : (
                  <UsdcIcon className="size-8" />
                )}
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-[0.90625rem] text-ink">{s.text}</span>
                  {/* The read model words money moves in wallet terms; the sentence already says it all. */}
                  {a.kind === "deposit" || a.kind === "withdraw" ? null : <span className="truncate text-[0.78125rem] text-faint">{a.detail}</span>}
                </span>
                <span className="flex shrink-0 flex-col items-end">
                  <span className={cn("fig text-[0.90625rem] font-medium", s.tone === "up" ? "text-brand" : s.tone === "soft" ? "text-soft" : "text-ink")}>{s.amount}</span>
                  <span className="text-[0.78125rem] whitespace-nowrap text-faint">{now ? formatRelative(a.at, now) : ""}</span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/**
 * Your matchdays as a grid of cells, oldest first (pump.fun's activity calendar, one cell per round): gold where
 * a board paid you, brighter the more it paid; a quiet cell where it didn't. Point at a cell for its round.
 */
function MatchdayRecord() {
  const q = useRoundHistory(28);
  const [hi, setHi] = useState<number | null>(null);
  const rows = [...(q.data ?? [])].sort((a, b) => a.round - b.round);
  const max = Math.max(...rows.map((r) => r.myDividends), 0.01);
  const total = rows.reduce((a, r) => a + r.myDividends, 0);
  const paid = rows.filter((r) => r.myDividends > 0.005).length;
  const shown = hi !== null ? rows[hi] : null;
  return (
    <section aria-labelledby="record-title" className={cn(PANEL, "flex flex-col gap-4 p-5")}>
      <div className="flex items-baseline justify-between gap-3">
        <h2 id="record-title" className="text-[0.96875rem] font-medium text-ink">
          Matchday record
        </h2>
        <span className="text-[0.78125rem] text-faint">{rows.length ? `paid in ${paid} of ${rows.length}` : ""}</span>
      </div>
      {rows.length === 0 ? (
        <p className="text-[0.90625rem] text-soft">No matchday has settled yet. Each one lands here after its data freeze.</p>
      ) : (
        <>
          <div className="flex items-baseline justify-between gap-3">
            <Money value={total} className={cn("text-[1.75rem]", total > 0.005 ? "text-brand" : "text-ink")} />
            <span className="text-[0.78125rem] text-soft" aria-live="polite">
              {shown ? (
                <>
                  Matchday {shown.round}: <span className="fig text-ink">{formatUsd(shown.myDividends)}</span>
                </>
              ) : (
                "earned from boards"
              )}
            </span>
          </div>
          <ol className="grid grid-cols-7 gap-1" aria-label="Your dividends per matchday" onPointerLeave={() => setHi(null)}>
            {rows.map((r, i) => {
              const k = r.myDividends > 0.005 ? 0.35 + 0.65 * (r.myDividends / max) : 0;
              return (
                <li
                  key={r.round}
                  onPointerEnter={() => setHi(i)}
                  aria-label={`Matchday ${r.round}: ${formatUsd(r.myDividends)}`}
                  className={cn("aspect-square rounded-[4px] transition-[outline-color] duration-150", k ? "bg-brand" : "bg-raised", hi === i ? "outline-2 outline-ink" : "outline-0 outline-transparent")}
                  style={k ? { opacity: k } : undefined}
                />
              );
            })}
          </ol>
        </>
      )}
    </section>
  );
}

function Points({ d }: { d: Portfolio }) {
  return (
    <section aria-labelledby="points-title" className={cn(PANEL, "flex flex-col gap-2 p-5")}>
      <div className="flex items-baseline justify-between gap-3">
        <h2 id="points-title" className="text-[0.96875rem] font-medium text-ink">
          Activity points
        </h2>
        <span className="fig fig-prop text-[1.375rem] leading-none text-ink">{formatTokens(d.points.total)}</span>
      </div>
      <p className="text-[0.84375rem] text-soft">Voting weight for new launches from Season 1.</p>
    </section>
  );
}

// ---------------------------------------------------------------- signed out

/**
 * Signed out (PLAN 1B.5): a way in on top (sign in, or a one-step demo account that seeds a few holdings),
 * then what a portfolio looks like, drawn from live prices and labelled as an example.
 */
function SignedOut() {
  const openSignIn = useUi((s) => s.openSignIn);
  const devnet = useProtocolClient().mode === "devnet";
  return (
    <div className="flex flex-col gap-10">
      <section aria-labelledby="pf-signin" className={cn(PANEL, "flex flex-col gap-5 p-5 md:flex-row md:items-center md:justify-between md:p-6")}>
        <div className="flex flex-col gap-2">
          <h1 id="pf-signin" className="text-[2.125rem] leading-[1.06] font-semibold text-ink">
            Your players and payouts live here
          </h1>
          <p className="max-w-[52ch] text-[0.96875rem] leading-relaxed text-soft">
            {devnet
              ? "Sign in and a Solana wallet is made for you, with 1,000 test USDC on devnet to trade real markets."
              : "Sign in with email, Google or Phantom and a wallet is made for you, with 1,000 test USDC on devnet. Or open a demo account that already holds a few players."}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <Button size="lg" onClick={openSignIn}>
            Sign in
          </Button>
          {devnet ? null : <DemoAccountButton />}
        </div>
      </section>
      <ExamplePortfolio />
    </div>
  );
}

/** One step: our country and Terms defaults for the devnet demo, then a seeded account. */
function DemoAccountButton() {
  const signIn = useSignIn();
  return (
    <ActionButton
      size="lg"
      variant="secondary"
      phase={signIn.isPending ? "pending" : signIn.isSuccess ? "success" : "idle"}
      pending="Setting up your account"
      success="Account ready"
      onClick={() => signIn.mutate({ method: "demo", country: "Germany", acceptedTerms: true })}
    >
      Try a demo account
    </ActionButton>
  );
}

/** The example: five live players at today's prices, bought a little lower, so the figures move with the market. */
const EXAMPLE_STAKES = [220, 160, 120, 90, 60];

function ExamplePortfolio() {
  const players = usePlayers();
  if (players.isPending) return <LoadingBlock className="h-64" />;
  const pick = (players.data ?? [])
    .filter((p) => p.status === "trading")
    .sort((a, b) => b.marketCap - a.marketCap)
    .slice(0, EXAMPLE_STAKES.length);
  if (!pick.length) return null;
  const positions: PositionView[] = pick.map((p, i) => {
    const value = EXAMPLE_STAKES[i]!;
    const costBasis = value / (1 + [0.18, 0.07, -0.04, 0.22, 0.03][i]!);
    return {
      playerId: p.id,
      ticker: p.ticker,
      name: p.name,
      position: p.position,
      status: p.status,
      tokens: value / Math.max(p.price, 1e-9),
      price: p.price,
      value,
      costBasis,
      pnl: value - costBasis,
      pnlPct: value / costBasis - 1,
      holdAgeDays: 9,
      sellTaxNow: 0.02,
      realisableUsd: value * 0.97,
      curvePurchased: 0,
      snapshotTokens: null,
      countsNextKickoff: true,
    };
  });
  const positionsValue = positions.reduce((a, p) => a + p.value, 0);
  const pnl = positions.reduce((a, p) => a + p.pnl, 0);
  const usdc = 352.4;
  const spark = new Map(pick.map((p) => [p.id, p.sparkline]));
  const example = { usdc, positionsValue, lpValue: 0, totalValue: usdc + positionsValue, pnl, dividendsEarned: 41.6 } as Portfolio;
  return (
    <section aria-labelledby="pf-example" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="pf-example" className="text-[1.25rem] leading-[1.4] font-semibold text-ink">
          An example portfolio
        </h2>
        <p className="text-[0.84375rem] text-soft">Not a real account. Live prices, made-up holdings.</p>
      </div>
      <div aria-hidden="true" inert className="flex flex-col gap-4 select-none">
        <Hero d={example} example />
        <ul className={cn(PANEL, "flex flex-col divide-y divide-rule overflow-hidden")}>
          {positions.map((p) => (
            <li key={p.playerId}>
              <HoldingRow p={p} spark={spark.get(p.playerId) ?? []} share={positionsValue > 0 ? p.value / positionsValue : 0} />
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
