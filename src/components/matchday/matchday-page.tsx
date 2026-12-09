"use client";

import Link from "next/link";
import { memo, useState } from "react";
import type * as React from "react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { LiveFigure, PositionBadge, Ticker } from "@/components/common/bits";
import { Money } from "@/components/common/money";
import { PlayerAvatar } from "@/components/common/kit";
import { useArrivals } from "@/components/live/use-arrivals";
import { EmptyState, ErrorState, LoadingRows, QueryState, SignedOutState } from "@/components/common/states";
import { MatchdaySkeleton } from "@/components/common/skeletons";
import { MatchdayStrip } from "@/components/common/matchday-strip";
import { ClaimPanel } from "@/components/portfolio/claim-panel";
import { formatPct, formatPoints, formatScore, formatTokens, formatUsd } from "@/lib/format";
import type { BoardRowView, BoardView, MatchEventView, RoundState } from "@/lib/protocol/types";
import { usePortfolio, useRound, useRoundHistory } from "@/lib/protocol/react/hooks";
import { cn } from "@/lib/utils";
import { useProtocolClient } from "@/lib/protocol/react/provider";

const PANEL = "rounded-2xl glass ring-1 ring-edge ring-inset";

/**
 * Matchday live centre. Its question: are my players earning right now?
 * One scoreboard on top (the round, its pool, the signature strip), then your players, then the boards as a
 * leaderboard beside the live feed, then the settled rounds. (After pump.fun's leaderboard and JTX's
 * live explore: one table per question, filled panels on the night ground, gold only on what pays.)
 */
export function MatchdayPage() {
  const q = useRound();
  if (q.isPending) {
    return <MatchdaySkeleton />;
  }
  if (q.isError || !q.data) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const r = q.data;
  return (
    <div className="content-in flex flex-col gap-8">
      <Scoreboard r={r} />
      <ClaimMoment />
      {/* Full width (5 Dec): your players and the boards in the main column, the live feed beside them, so
          "am I earning" and "who is winning" sit side by side instead of one under the other. */}
      <div className="grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_380px] lg:gap-6 2xl:grid-cols-[minmax(0,1fr)_440px]">
        <div className="flex min-w-0 flex-col gap-8">
          <YourPlayers r={r} />
          <Boards r={r} />
        </div>
        <div className="flex min-w-0 flex-col gap-8 lg:gap-6">
          <EventFeed events={r.events} phase={r.phase} />
          <TopPerformers r={r} />
        </div>
      </div>
      <ResultsHistory />
    </div>
  );
}

// ---------------------------------------------------------------- the scoreboard

function Scoreboard({ r }: { r: RoundState }) {
  const devnet = useProtocolClient().mode === "devnet";
  const ranked = r.boards.reduce((a, b) => a + b.rows.length + b.others.length, 0);
  const playing = new Set(r.fixtures.map((f) => f.club)).size;
  const t = r.totals;
  return (
    <section aria-labelledby="round-title" className={cn(PANEL, "flex flex-col gap-6 p-5 md:p-6")} data-testid="round-header">
      <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-5">
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex items-center gap-3">
            <h1 id="round-title" className="text-[2rem] leading-[1.12] font-semibold text-ink">
              Matchday {r.round}
            </h1>
            <PhaseChip phase={r.phase} />
          </div>
          <p className="text-[0.90625rem] text-soft">
            {devnet
              ? `${r.window.title} · ${r.window.fromLabel}${r.window.toLabel !== r.window.fromLabel ? ` → ${r.window.toLabel}` : ""} · ${r.clockMode === "demo" ? "recorded real matches on a fast clock" : "real matches, live"} (devnet)`
              : `${r.window.title} · ${r.window.fromLabel} → ${r.window.toLabel}${r.clockMode === "demo" ? " · demo clock" : ""}`}
          </p>
        </div>
        <div className="flex flex-col gap-1.5 sm:items-end">
          <span className="text-[0.84375rem] text-soft">{r.phase === "ended" ? "Round pool, final" : "Round pool"}</span>
          <Money value={r.pool.usd} className={cn("text-[2.75rem]", r.pool.usd >= 0.5 ? "text-brand" : "text-ink")} />
        </div>
      </div>

      <dl className="grid grid-cols-2 gap-x-6 gap-y-4 border-y border-rule py-4 sm:grid-cols-4">
        <Kpi label="Clubs playing" value={playing} />
        <Kpi label="Players ranked" value={ranked} />
        <Kpi label="Goals" value={t.goals} />
        <Kpi label="Cards" value={t.cards} />
      </dl>

      <MatchdayStrip round={r} showPool={false} />
    </section>
  );
}

function PhaseChip({ phase }: { phase: RoundState["phase"] }) {
  if (phase === "live") {
    return (
      <span className="inline-flex h-6 items-center gap-1.5 rounded-full bg-brand-tint px-2.5 text-[0.78125rem] font-semibold text-brand">
        <span className="live-dot relative size-1.5 rounded-full bg-brand text-brand" aria-hidden="true" />
        Live
      </span>
    );
  }
  return <span className="inline-flex h-6 items-center rounded-full ring-1 ring-inset ring-edge px-2.5 text-[0.78125rem] font-medium text-soft">{phase === "open" ? "Before kickoff" : "Full time"}</span>;
}

function Kpi({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-[0.78125rem] text-faint">{label}</dt>
      <dd className="fig fig-prop text-[1.25rem] leading-none text-ink">{value}</dd>
    </div>
  );
}

// ---------------------------------------------------------------- the claim

function ClaimMoment() {
  const pf = usePortfolio();
  // Stays through the claim's confirmation, though the claimable amount is already zero by then.
  const [claiming, setClaiming] = useState(false);
  if (!pf.data || (pf.data.claimable.totalUsd <= 0.005 && !claiming)) return null;
  return (
    <section aria-label="Your dividends are ready" className={cn(PANEL, "flex flex-col gap-3 p-5 ring-brand/30 md:p-6")} data-testid="claim-moment">
      <h2 className="text-base font-medium text-ink">Your dividends are ready</h2>
      <ClaimPanel compact onBusy={setClaiming} />
    </section>
  );
}

// ---------------------------------------------------------------- your players

function SectionHead({ id, title, meta }: { id: string; title: string; meta?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <h2 id={id} className="text-[1.375rem] leading-[1.2] font-semibold text-ink">
        {title}
      </h2>
      {meta ? <div className="text-[0.84375rem] text-soft">{meta}</div> : null}
    </div>
  );
}

function YourPlayers({ r }: { r: RoundState }) {
  const my = r.my;
  const label = r.phase === "open" ? "Projected this round" : r.phase === "live" ? "Provisional this round" : "Final whistle, before the freeze";
  return (
    <section aria-labelledby="your-players-title" className="flex flex-col gap-3">
      <SectionHead
        id="your-players-title"
        title="Your players"
        meta={my.signedIn && my.players.length ? <>{formatTokens(my.totalTokens)} tokens counted</> : undefined}
      />
      {!my.signedIn ? (
        <SignedOutState title="Sign in to follow your players">Whoever holds a player at kickoff shares that player&apos;s winnings.</SignedOutState>
      ) : my.players.length === 0 ? (
        <EmptyState
          title={r.phase === "open" ? "You don't hold a bonded player yet" : "You weren't holding a bonded player at kickoff"}
          action={
            <Button variant="secondary" size="sm" render={<Link href="/trade" />}>Find a player</Button>
          }
        >
          {r.phase === "open" ? "Buy before the kickoff snapshot to be counted this round." : "Buy now to be counted at the next kickoff."}
        </EmptyState>
      ) : (
        <div className={cn(PANEL, "flex flex-col")}>
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-5 pt-5 pb-4">
            <span className="text-[0.84375rem] text-soft">{label}</span>
            <span className={cn("text-[2rem] leading-none", my.provisionalUsd > 0.005 ? "text-brand" : "text-ink")}>
              <LiveFigure value={my.provisionalUsd} format={(n) => formatUsd(n)} tick className="fig-prop" />
            </span>
          </div>
          <div role="table" aria-label="Your players this round" className="text-[0.90625rem]" data-testid="your-players">
            <div role="row" className="grid grid-cols-[minmax(0,1fr)_72px_88px] gap-3 border-y border-rule px-5 py-2 text-[0.78125rem] text-faint sm:grid-cols-[minmax(0,1fr)_160px_72px_104px]">
              <span role="columnheader">Player</span>
              <span role="columnheader" className="max-sm:hidden">
                Status
              </span>
              <span role="columnheader" className="text-right">
                Score
              </span>
              <span role="columnheader" className="text-right">
                Earning
              </span>
            </div>
            {my.players.map((p) => {
              const live = r.scores.find((s) => s.playerId === p.playerId);
              const status = !p.playing
                ? "Not playing"
                : live && live.matchMinute >= 0
                  ? live.matchMinute >= 90
                    ? "Full time"
                    : `${live.matchMinute}′ played`
                  : live?.slot
                    ? `Kicks off ${live.slot}`
                    : "Plays this window";
              return (
                <div role="row" key={p.playerId} className="grid grid-cols-[minmax(0,1fr)_72px_88px] items-center gap-3 border-b border-rule px-5 py-3 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_160px_72px_104px]">
                  <span role="cell" className="min-w-0">
                    <Link href={`/player/${p.playerId}`} className="flex min-w-0 items-center gap-3 hover:text-ink">
                      <PlayerAvatar id={p.playerId} size={32} />
                      <span className="flex min-w-0 flex-col">
                        <Ticker ticker={p.ticker} className="text-[0.84375rem] text-ink" />
                        <span className="truncate text-[0.78125rem] text-soft">{p.name}</span>
                      </span>
                    </Link>
                  </span>
                  <span role="cell" className={cn("text-[0.84375rem] max-sm:hidden", live && live.matchMinute >= 0 && live.matchMinute < 90 ? "text-ink" : "text-soft")}>
                    {status}
                  </span>
                  <span role="cell" className="fig text-right text-ink">
                    {live && live.matchMinute >= 0 ? formatScore(live.display) : "–"}
                  </span>
                  <span role="cell" className={cn("fig text-right font-medium", p.provisionalUsd > 0.005 ? "text-brand" : "text-faint")}>
                    <LiveFigure value={p.provisionalUsd} format={(n) => formatUsd(n)} tick />
                  </span>
                </div>
              );
            })}
          </div>
          <p className="border-t border-rule px-5 py-3 text-[0.78125rem] text-soft">
            {r.phase === "open"
              ? "Projected from form ratings. Payouts are decided by match data frozen 12 hours after the last whistle."
              : "Provisional: live scores and the round pool as sized now. Final after the data freeze."}
          </p>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- the boards, as one leaderboard

/** What each paid place takes of its board (Defenders, midfielders, forwards: five; goalkeepers: three). */
const SPLITS: Record<number, number[]> = { 5: [0.35, 0.25, 0.2, 0.12, 0.08], 3: [0.44, 0.31, 0.25] };

function Boards({ r }: { r: RoundState }) {
  const [tab, setTab] = useState<string | null>(null);
  const boards = r.boards;
  const value = tab && boards.some((b) => b.key === tab) ? tab : (boards[0]?.key ?? "");
  const state = r.projection ? "projected" : r.phase === "ended" ? "final" : "provisional";
  return (
    <section aria-labelledby="boards-title" className="flex min-w-0 flex-col gap-3">
      <SectionHead id="boards-title" title="Reward boards" meta={<>Sharing {formatUsd(r.pool.usd, { decimals: 0 })}, {state}</>} />
      {boards.length === 0 ? (
        <EmptyState title="Nobody ranked yet">Only bonded players who play in this window are ranked.</EmptyState>
      ) : (
        <Tabs value={value} onValueChange={setTab} className={cn(PANEL, "gap-0")}>
          <TabsList className="h-11 w-full justify-start gap-5 overflow-x-auto border-b border-rule px-5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {boards.map((b) => (
              <TabsTrigger key={b.key} value={b.key} className="text-[0.90625rem]">
                {b.label}
                {b.rows.some((x) => x.mine) || b.others.some((x) => x.mine) ? <span className="size-1.5 rounded-full bg-brand" aria-label="You hold a player here" /> : null}
              </TabsTrigger>
            ))}
          </TabsList>
          {boards.map((b) => (
            <TabsContent key={b.key} value={b.key} className="flex flex-col" data-testid="board">
              <BoardTable b={b} projection={r.projection} />
            </TabsContent>
          ))}
        </Tabs>
      )}
      <p className="text-[0.78125rem] text-soft">{r.projection ? "Projected from form ratings until kickoff. " : ""}One player can win on several boards.</p>
    </section>
  );
}

function BoardTable({ b, projection }: { b: BoardView; projection: boolean }) {
  const [more, setMore] = useState(false);
  const split = SPLITS[b.paid] ?? [];
  const others = more ? b.others : b.others.slice(0, 5);
  return (
    <>
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-5 pt-4 pb-3 text-[0.84375rem]">
        <span className="text-soft">
          Pays the top {b.paid} · multiplier <span className="fig text-ink">×{b.multiplier.toFixed(2)}</span>
        </span>
        <span className="text-soft">
          This board <span className={cn("fig font-medium", b.poolUsd >= 0.5 ? "text-brand" : "text-ink")}>{formatUsd(b.poolUsd, { decimals: 0 })}</span>
        </span>
      </div>
      <div role="table" aria-label={`${b.label} board`} className="text-[0.90625rem]">
        <div role="row" className="grid grid-cols-[28px_minmax(0,1fr)_40px_64px] sm:grid-cols-[40px_minmax(0,1fr)_56px_56px_72px] gap-3 border-y border-rule px-4 py-2 text-[0.78125rem] text-faint sm:px-5">
          <span role="columnheader">Rank</span>
          <span role="columnheader">Player</span>
          <span role="columnheader" className="text-right">
            Score
          </span>
          <span role="columnheader" className="text-right max-sm:hidden">
            Share
          </span>
          <span role="columnheader" className="text-right">
            Pays
          </span>
        </div>
        {Array.from({ length: b.paid }, (_, i) => {
          const row = b.rows[i];
          return row ? (
            <BoardRow key={row.playerId} row={row} share={split[i]} projection={projection} />
          ) : (
            <div role="row" key={`empty-${i}`} className="grid h-12 grid-cols-[28px_minmax(0,1fr)_40px_64px] sm:grid-cols-[40px_minmax(0,1fr)_56px_56px_72px] items-center gap-3 border-b border-rule px-5 text-faint">
              <Rank n={i + 1} />
              <span role="cell">Open place</span>
              <span role="cell" />
              <span role="cell" className="fig text-right max-sm:hidden">
                {split[i] ? formatPct(split[i]!, { decimals: 0 }) : ""}
              </span>
              <span role="cell" />
            </div>
          );
        })}
        {others.length ? (
          <>
            <div role="row" className="px-5 pt-3 pb-1 text-[0.78125rem] text-faint">
              <span role="cell">Outside the paid places</span>
            </div>
            {others.map((row) => (
              <BoardRow key={row.playerId} row={row} projection={projection} quiet />
            ))}
          </>
        ) : null}
      </div>
      {b.others.length > 5 ? (
        <button type="button" className="mx-5 my-3 self-start text-[0.84375rem] text-soft hover:text-ink" onClick={() => setMore((v) => !v)} aria-expanded={more}>
          {more ? "Show fewer" : `Show all ${b.rows.length + b.others.length} ranked`}
        </button>
      ) : (
        <span className="h-2" />
      )}
    </>
  );
}

function Rank({ n }: { n: number }) {
  return (
    <span role="cell" className={cn("fig inline-flex size-6 items-center justify-center rounded-md text-[0.78125rem] font-semibold", n === 1 ? "bg-brand-tint text-brand" : n <= 3 ? "ring-1 ring-inset ring-edge text-ink" : "text-faint")}>
      {n}
    </span>
  );
}

function BoardRow({ row, share, projection, quiet = false }: { row: BoardRowView; share?: number; projection: boolean; quiet?: boolean }) {
  return (
    <div role="row" className={cn("grid h-12 grid-cols-[28px_minmax(0,1fr)_40px_64px] sm:grid-cols-[40px_minmax(0,1fr)_56px_56px_72px] items-center gap-3 border-b border-rule px-5 last:border-b-0", row.mine && "bg-brand-tint/25")}>
      <Rank n={row.rank} />
      <span role="cell" className="min-w-0">
        <Link href={`/player/${row.playerId}`} className={cn("flex min-w-0 items-center gap-2.5 hover:underline", quiet ? "text-soft" : "text-ink")}>
          <PlayerAvatar id={row.playerId} size={28} mark={false} className="rounded-[8px] max-[359px]:hidden" />
          <span className="min-w-0 truncate">{row.name}</span>
          {row.mine ? <span className="shrink-0 rounded-full bg-brand-tint px-1.5 text-[0.75rem] font-semibold text-brand">You hold</span> : null}
        </Link>
      </span>
      <span role="cell" className={cn("fig text-right", quiet ? "text-soft" : "text-ink")}>
        {projection ? formatScore(row.points) : formatScore(row.display)}
      </span>
      <span role="cell" className="fig text-right text-soft max-sm:hidden">
        {share ? formatPct(share, { decimals: 0 }) : ""}
      </span>
      {/* What a place pays is gold once it rounds to a dollar; an empty board stays quiet. */}
      <span role="cell" className={cn("fig text-right font-medium", row.usd >= 0.5 ? "text-brand" : "text-faint")}>
        {formatUsd(row.usd, { decimals: row.usd >= 100 ? 0 : 2 })}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------- live feed

/** Events that change a board: they get the player's kit and their own weight in the feed. */
const BIG_EVENTS = new Set<MatchEventView["code"]>(["goal", "assist", "penaltySaved", "penaltyMissed", "ownGoal"]);

const EventRow = memo(function EventRow({ e, isNew }: { e: MatchEventView; isNew: boolean }) {
  const big = BIG_EVENTS.has(e.code) && !!e.playerId;
  return (
    <li className={cn("flex items-center gap-3 px-4 py-2.5 text-[0.84375rem]", isNew && "feed-enter", isNew && big && (e.points >= 0 ? "tint-up" : "tint-down"))}>
      <span className="fig inline-flex h-6 w-10 shrink-0 items-center justify-center rounded-md ring-1 ring-inset ring-edge text-[0.78125rem] text-soft">{e.minute}′</span>
      {big ? <PlayerAvatar id={e.playerId!} size={24} mark={false} className="rounded-[7px]" /> : null}
      <span className="min-w-0 flex-1 text-soft">
        {e.playerId ? (
          <>
            {big ? <span className="font-semibold text-ink">{e.label} </span> : null}
            <Link href={`/player/${e.playerId}`} className="text-ink hover:underline">
              {e.name}
            </Link>{" "}
            {big ? null : e.label.toLowerCase()}
            {!e.ranked ? <span className="text-faint"> · not ranked</span> : null}
          </>
        ) : (
          <>
            {e.label} · {e.club}
          </>
        )}
      </span>
      {e.playerId ? <span className={cn("fig shrink-0", big ? "font-semibold" : "", e.points > 0 ? "text-up" : e.points < 0 ? "text-down" : "text-faint")}>{formatPoints(e.points)}</span> : null}
    </li>
  );
});

function EventFeed({ events, phase }: { events: MatchEventView[]; phase: RoundState["phase"] }) {
  const shown = events.slice(0, 40);
  const arrived = useArrivals(shown.map((e) => e.id));
  return (
    <section aria-labelledby="feed-title" className={cn(PANEL, "flex flex-col")}>
      <div className="flex h-11 items-center justify-between border-b border-rule px-4">
        <h3 id="feed-title" className="flex items-center gap-2 text-[0.96875rem] font-medium text-ink">
          {phase === "live" ? <span className="live-dot relative size-1.5 rounded-full bg-brand text-brand" aria-hidden="true" /> : null}
          Live feed
        </h3>
        <span className="fig text-[0.78125rem] text-faint">{events.length ? `${events.length} events` : ""}</span>
      </div>
      {events.length === 0 ? (
        <p className="px-4 py-4 text-[0.90625rem] text-soft">{phase === "open" ? "Events appear here from the first kickoff." : "Waiting for the next event."}</p>
      ) : (
        <ul className="max-h-[420px] divide-y divide-rule overflow-y-auto overscroll-contain" aria-live="polite" aria-relevant="additions" data-testid="event-feed">
          {shown.map((e) => (
            <EventRow key={e.id} e={e} isNew={arrived(e.id)} />
          ))}
        </ul>
      )}
    </section>
  );
}

function TopPerformers({ r }: { r: RoundState }) {
  const top = r.scores.filter((s) => s.minutes > 0).slice(0, 8);
  return (
    <section aria-labelledby="top-title" className={cn(PANEL, "flex flex-col")}>
      <div className="flex h-11 items-center border-b border-rule px-4">
        <h3 id="top-title" className="text-[0.96875rem] font-medium text-ink">
          Top performers
        </h3>
      </div>
      {top.length === 0 ? (
        <p className="px-4 py-4 text-[0.90625rem] text-soft">{r.phase === "open" ? "Scores appear from the first kickoff." : "No minutes played yet."}</p>
      ) : (
        <ol className="flex flex-col divide-y divide-rule">
          {top.map((s, i) => (
            <li key={s.playerId} className="flex items-center gap-3 px-4 py-2.5 text-[0.84375rem]">
              <span className="fig w-4 text-[0.78125rem] text-faint">{i + 1}</span>
              <Link href={`/player/${s.playerId}`} className="flex min-w-0 flex-1 items-center gap-2.5 text-ink hover:underline">
                <PlayerAvatar id={s.playerId} size={24} mark={false} className="rounded-[7px]" />
                <span className="min-w-0 truncate">{s.name}</span>
              </Link>
              <PositionBadge position={s.position} className="max-[359px]:hidden" />
              <span className="fig w-8 text-right text-[0.78125rem] text-faint">{s.matchMinute >= 90 ? "FT" : s.matchMinute >= 0 ? `${s.matchMinute}′` : ""}</span>
              <span className={cn("fig w-8 text-right font-medium", s.bondedAtKickoff ? "text-ink" : "text-faint")}>{formatScore(s.display)}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- settled rounds

function ResultsHistory() {
  const q = useRoundHistory(8);
  return (
    <section aria-labelledby="results-title" className="flex flex-col gap-3">
      <SectionHead id="results-title" title="Results and payouts" />
      <QueryState
        query={q}
        loading={<LoadingRows rows={3} />}
        isEmpty={(d) => d.length === 0}
        empty={<EmptyState title="No rounds settled yet">The first matchday settles after the last whistle and the data freeze.</EmptyState>}
      >
        {(results) => (
          <div role="table" aria-label="Settled matchdays" className={cn(PANEL, "overflow-x-auto text-[0.84375rem]")} data-testid="results">
            <div role="row" className="grid min-w-[720px] grid-cols-[140px_repeat(4,minmax(0,1fr))_96px_96px] gap-4 border-b border-rule px-5 py-2.5 text-[0.78125rem] text-faint">
              <span role="columnheader">Matchday</span>
              {["FWD", "MID", "DEF", "GK"].map((k) => (
                <span role="columnheader" key={k} className="whitespace-nowrap">
                  {k} winner
                </span>
              ))}
              <span role="columnheader" className="text-right">
                Paid
              </span>
              <span role="columnheader" className="text-right">
                You
              </span>
            </div>
            {results.map((x) => (
              <div role="row" key={`${x.round}-${x.settledAt}`} className="grid min-w-[720px] grid-cols-[140px_repeat(4,minmax(0,1fr))_96px_96px] items-center gap-4 border-b border-rule px-5 py-3 last:border-b-0">
                <span role="cell" className="flex min-w-0 flex-col">
                  <span className="text-ink">Matchday {x.round}</span>
                  <span className="min-w-0 truncate text-[0.78125rem] text-faint">{x.windowLabel}</span>
                </span>
                {["FWD", "MID", "DEF", "GK"].map((k) => {
                  const top = x.boards.find((b) => b.label === k)?.rows[0];
                  return (
                    <span role="cell" key={k} className="flex min-w-0 items-center gap-2 overflow-hidden">
                      {top ? (
                        <>
                          <PlayerAvatar id={top.playerId} size={22} mark={false} className="shrink-0 rounded-[6px]" />
                          <span className={cn("min-w-0 truncate", top.mine ? "text-ink" : "text-soft")}>{top.name}</span>
                        </>
                      ) : (
                        <span className="text-faint">–</span>
                      )}
                    </span>
                  );
                })}
                <span role="cell" className="fig text-right text-ink">
                  {formatUsd(x.pool, { decimals: 0 })}
                </span>
                <span role="cell" className={cn("fig text-right font-medium", x.myDividends > 0.005 ? "text-brand" : "text-faint")}>
                  {formatUsd(x.myDividends)}
                </span>
              </div>
            ))}
          </div>
        )}
      </QueryState>
    </section>
  );
}
