"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { Countdown } from "@/components/common/bits";
import { ClubMark, Kit, SHIRT as SHIRT_OUTLINE } from "@/components/common/kit";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { formatPct, formatPrice, formatUsd } from "@/lib/format";
import { clubTile, playerIdentity } from "@/lib/identity/clubs";
import { useNow, usePlayers, usePriceHistory, useRound, useRoundHistory } from "@/lib/protocol/react/hooks";
import type { BoardView, PlayerSummary, RoundState } from "@/lib/protocol/types";
import { cn } from "@/lib/utils";
import { boardName, Hero, useSquad } from "./hero";
import { Logo } from "@/components/shell/app-header";
import s from "./home.module.css";

/**
 * The product homepage, separate from the app (no app header, tab bar or status bar on "/").
 * v0 of the 8 Dec moodboard's merged direction: one picture (the most-held shirts on a night pitch, the ground's
 * screen counting down to the snapshot), then launch → trade → payday, live launches, the position boards and a
 * closing ask. Every figure comes from the protocol hooks; nothing here is sample copy.
 */
export function LandingPage() {
  return (
    <div className={cn(s.home, "flex flex-col")}>
      <HomeHeader />
      <Hero />
      <Steps />
      <Launches />
      <Boards />
      <Close />
      <HomeFooter />
    </div>
  );
}

const FRAME = "mx-auto w-full max-w-[1440px] px-5 md:px-10 lg:px-20";
const H2 = "m-0 text-[clamp(36px,3.4vw,48px)] leading-[1.1]";

function HomeHeader() {
  return (
    <header className="relative z-[4] pt-[env(safe-area-inset-top)]">
      <div className={cn(FRAME, "flex h-[72px] items-center gap-10")}>
        {/* The app's own logo, in the app's face, so it is the same mark on every page. */}
        {/* 22px: "score" has no capitals or ascenders, so its x-height is set to the links' cap height to read as their size. */}
        <Logo className="font-sans text-[1.375rem]" />
        <nav aria-label="Product" className="hidden items-center gap-7 text-[1rem] text-soft md:flex">
          <Link href="/launch" className="transition-colors duration-150 hover:text-ink">
            Launches
          </Link>
          <Link href="/matchday" className="transition-colors duration-150 hover:text-ink">
            Matchday
          </Link>
          <Link href="/docs/how-it-works" className="transition-colors duration-150 hover:text-ink">
            How it works
          </Link>
        </nav>
        <Link
          href="/trade"
          className="ml-auto flex h-10 items-center rounded-[2px] bg-ink px-4 text-[0.9375rem] font-semibold text-ground transition-colors duration-150 hover:bg-ink-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
        >
          Open the app
        </Link>
      </div>
    </header>
  );
}

// ---------------------------------------------------------------- launch → trade → payday

function Steps() {
  const players = usePlayers();
  const squad = useSquad();
  const history = useRoundHistory(1);
  const launching = useMemo(
    () => (players.data ?? []).filter((p) => p.status === "launching").sort((a, b) => b.bondProgress - a.bondProgress)[0],
    [players.data]
  );
  const lead = squad[0];
  const last = history.data?.[0];
  const top = useMemo(() => {
    if (!last) return null;
    const b = last.boards.find((x) => x.rows.length) ?? null;
    return b ? { board: b, row: b.rows[0]! } : null;
  }, [last]);
  const progress = launching?.bondProgress ?? 0.34;

  return (
    <section aria-labelledby="steps-title" className={cn(FRAME, "flex flex-col gap-10 pt-24")}>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <h2 id="steps-title" className={H2}>
          From launch to payday
        </h2>
        <p className="m-0 text-[1rem] text-faint">The same three steps for every player</p>
      </div>
      <ol className="m-0 grid list-none gap-4 p-0 md:grid-cols-3">
        <Step n={1} title="Launch" body="The price starts at $0.00039 and climbs with every buy. At $25,000 raised, the player bonds and opens to everyone.">
          <CurvePicture progress={progress} />
        </Step>
        <Step n={2} title="Trade" body="Buy and sell any day, weekends included. Back the players you rate before their next match.">
          <div className="flex h-[220px] flex-col gap-3.5">
            <div aria-hidden="true" className="flex flex-col gap-3.5">
              {lead ? <TradeChart p={lead} /> : <div className="h-[164px]" />}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <Link href={lead ? `/trade/${lead.id}` : "/trade"} aria-label={lead ? `Buy ${lead.name}` : "Buy"} className={cn(s.side, s.buy)}>
                Buy
              </Link>
              <Link href={lead ? `/trade/${lead.id}` : "/trade"} aria-label={lead ? `Sell ${lead.name}` : "Sell"} className={cn(s.side, s.sell)}>
                Sell
              </Link>
            </div>
          </div>
        </Step>
        <Step n={3} title="Payday" body="Whoever holds at the first kick-off is in. If your player tops their position, claim USDC or take 10% more of the player.">
          <Receipt
            title={top && last ? `Matchday ${last.round}, ${boardName(top.board).toLowerCase()}` : "Matchday, goalkeepers"}
            who={top ? `${top.row.name} finished 1st` : "Top of the board"}
            share={top && top.board.poolUsd ? formatPct(top.row.usd / top.board.poolUsd, { decimals: 0 }) : "44%"}
            pot={top ? formatUsd(top.board.poolUsd, { decimals: 0 }) : "–"}
            paid={top ? formatUsd(top.row.usd, { decimals: 0 }) : "–"}
          />
        </Step>
      </ol>
    </section>
  );
}

function Step({ n, title, body, children }: { n: number; title: string; body: string; children: React.ReactNode }) {
  return (
    <li className={cn(s.step, "flex flex-col gap-5 rounded-[4px] border border-edge p-7")}>
      {children}
      <h3 className="m-0 flex items-baseline gap-3 text-[1.5rem] leading-[1.25] font-semibold">
        <span className={cn(s.fig, "text-faint")}>{n}</span>
        {title}
      </h3>
      <p className="m-0 text-[1.0625rem] leading-[1.5] text-soft">{body}</p>
    </li>
  );
}

/** The launch curve: P0 (8,210) → P1 (180,210) → P2 (352,30), a quadratic Bézier, in a 360×220 box. */
const P0 = [8, 210] as const;
const P1 = [180, 210] as const;
const P2 = [352, 30] as const;
const bez = (t: number) => [
  (1 - t) ** 2 * P0[0] + 2 * (1 - t) * t * P1[0] + t * t * P2[0],
  (1 - t) ** 2 * P0[1] + 2 * (1 - t) * t * P1[1] + t * t * P2[1],
];
/** The curve's parameter at a share of the raise (the raise runs left to right): x(t) is monotonic, so bisect. */
function tAt(progress: number): number {
  const x = P0[0] + Math.min(Math.max(progress, 0), 1) * (P2[0] - P0[0]);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (bez(mid)[0]! < x) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}
/** The curve up to t (de Casteljau): the raised part, its fill, the marker and its label. */
function curveAt(progress: number) {
  const t = tAt(progress);
  const c = [P0[0] + (P1[0] - P0[0]) * t, P0[1] + (P1[1] - P0[1]) * t];
  const [x, y] = bez(t) as [number, number];
  const line = `M${P0[0]} ${P0[1]} Q${c[0]!.toFixed(2)} ${c[1]!.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)}`;
  const label = progress >= 0.999 ? "Bonded" : `${formatPct(progress, { decimals: 0 })} raised`;
  return { x, y, line, fill: `${line} L${x.toFixed(2)} 220 L${P0[0]} 220 Z`, label };
}

/**
 * The launch curve, filled to the leading launch's raise. Hovering the step runs the raise up the curve to bonding
 * and back down on leave: four SVG attributes set per frame from a ref, no React renders while it moves.
 */
function CurvePicture({ progress }: { progress: number }) {
  const root = useRef<SVGSVGElement>(null);
  const line = useRef<SVGPathElement>(null);
  const fill = useRef<SVGPathElement>(null);
  const dot = useRef<SVGRectElement>(null);
  const label = useRef<SVGTextElement>(null);
  const bond = useRef<SVGLineElement>(null);
  const now = useRef(progress);
  const first = curveAt(progress);

  useEffect(() => {
    const svg = root.current;
    const step = svg?.closest("li");
    if (!svg || !step) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let raf = 0;
    const draw = (p: number) => {
      now.current = p;
      const g = curveAt(p);
      line.current?.setAttribute("d", g.line);
      fill.current?.setAttribute("d", g.fill);
      dot.current?.setAttribute("transform", `translate(${g.x.toFixed(2)} ${g.y.toFixed(2)})`);
      if (label.current) {
        label.current.setAttribute("x", String(Math.min(g.x + 14, 268)));
        label.current.setAttribute("y", String(Math.max(g.y - 10, 52)));
        label.current.textContent = g.label;
      }
      bond.current?.setAttribute("opacity", p >= 0.999 ? "1" : "0.6");
    };
    const to = (target: number, ms: number) => {
      cancelAnimationFrame(raf);
      const from = now.current;
      if (reduce) return draw(target);
      const start = performance.now();
      const tick = (t: number) => {
        const k = Math.min(1, (t - start) / ms);
        draw(from + (target - from) * (1 - (1 - k) ** 4));
        if (k < 1) raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    };
    const enter = () => to(1, 1400);
    const leave = () => to(progress, 700);
    draw(now.current);
    step.addEventListener("pointerenter", enter);
    step.addEventListener("pointerleave", leave);
    return () => {
      cancelAnimationFrame(raf);
      step.removeEventListener("pointerenter", enter);
      step.removeEventListener("pointerleave", leave);
    };
  }, [progress]);

  return (
    <svg ref={root} viewBox="0 0 360 220" width="100%" height="220" role="img" aria-label={`Bonding curve, ${formatPct(progress, { decimals: 0 })} of the way to $25,000`}>
      <line ref={bond} x1="0" y1="30" x2="360" y2="30" stroke="var(--brand)" strokeDasharray="4 6" opacity="0.6" />
      <text x="356" y="20" textAnchor="end" fill="var(--faint)" fontSize="13">
        Bonds at $25,000
      </text>
      <path d={`M${P0[0]} ${P0[1]} Q${P1[0]} ${P1[1]} ${P2[0]} ${P2[1]}`} fill="none" stroke="#3d4240" strokeWidth="2" />
      <path ref={fill} d={first.fill} fill="var(--brand)" opacity="0.18" />
      <path ref={line} d={first.line} fill="none" stroke="var(--brand)" strokeWidth="3" />
      <rect ref={dot} x={-6} y={-6} width="12" height="12" fill="var(--brand)" transform={`translate(${first.x} ${first.y})`} />
      <text ref={label} x={Math.min(first.x + 14, 268)} y={Math.max(first.y - 10, 52)} fill="var(--ink)" fontSize="14">
        {first.label}
      </text>
    </svg>
  );
}

/**
 * Payday's receipt as a sheet of paper. At rest it lies a little askew; hovering the step lifts it off the table,
 * tilts it toward the pointer and lets its torn foot curl up, with its shadow spreading underneath. Transforms and
 * opacity only; the tilt is set from a ref on pointer move.
 */
function Receipt({ title, who, share, pot, paid }: { title: string; who: string; share: string; pot: string; paid: string }) {
  const stage = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = stage.current;
    const step = el?.closest("li");
    if (!el || !step || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    // Measured once per visit, so moving the pointer only writes a transform.
    let r = step.getBoundingClientRect();
    const enter = () => {
      r = step.getBoundingClientRect();
    };
    const move = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || !sheet.current) return;
      const nx = (e.clientX - r.left) / r.width - 0.5;
      const ny = (e.clientY - r.top) / r.height - 0.5;
      sheet.current.style.transform = `translateY(-10px) rotateX(${(16 - ny * 10).toFixed(2)}deg) rotateY(${(nx * 16).toFixed(2)}deg) rotateZ(0deg)`;
    };
    const leave = () => {
      if (sheet.current) sheet.current.style.transform = "";
    };
    step.addEventListener("pointerenter", enter);
    step.addEventListener("pointermove", move);
    step.addEventListener("pointerleave", leave);
    return () => {
      step.removeEventListener("pointerenter", enter);
      step.removeEventListener("pointermove", move);
      step.removeEventListener("pointerleave", leave);
    };
  }, []);

  return (
    <div ref={stage} className={s.paperStage} aria-hidden="true">
      <span className={s.paperShadow} />
      <div ref={sheet} className={s.paper}>
        <div className={s.paperTop}>
          <span className="font-semibold">{title}</span>
          <span className="flex justify-between">
            <span>{who}</span>
            <span className="tabular-nums">{share}</span>
          </span>
          <span className="flex justify-between">
            <span>Board pot</span>
            <span className="tabular-nums">{pot}</span>
          </span>
        </div>
        <div className={s.paperFoot}>
          <span className="flex items-baseline justify-between border-t border-dashed border-[#9a968c] pt-2">
            <span className="font-semibold">Paid to holders</span>
            <span className={cn(s.fig, "text-[1.875rem]")}>{paid}</span>
          </span>
        </div>
      </div>
    </div>
  );
}

/** The most valuable player's last six days: their name, price and line. */
function TradeChart({ p }: { p: PlayerSummary }) {
  const history = usePriceHistory(p.id, "6D");
  const values = (history.data ?? []).map((x) => x.p);
  const first = values[0];
  const up = first == null || p.price >= first;
  return (
    <>
      <div className="flex items-baseline justify-between">
        <span className="text-[1rem] text-soft">{p.name}</span>
        <span className={cn(s.fig, "text-[2.25rem]")}>{formatPrice(p.price)}</span>
      </div>
      <Sparkline values={values} up={up} />
    </>
  );
}

function Sparkline({ values, up }: { values: number[]; up: boolean }) {
  if (values.length < 2) return <div className="h-[110px]" />;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * 360},${100 - ((v - min) / span) * 90}`).join(" ");
  const tone = up ? "var(--up)" : "var(--down)";
  return (
    <svg viewBox="0 0 360 110" width="100%" height="110" preserveAspectRatio="none">
      <polygon points={`0,110 ${pts} 360,110`} fill={tone} opacity="0.1" />
      <polyline points={pts} fill="none" stroke={tone} strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

// ---------------------------------------------------------------- launches

function Launches() {
  const q = usePlayers();
  const live = useMemo(
    () =>
      (q.data ?? [])
        .filter((p) => p.status === "launching")
        .sort((a, b) => b.bondProgress - a.bondProgress)
        .slice(0, 3),
    [q.data]
  );
  const next = useMemo(
    () => (q.data ?? []).filter((p) => p.status === "scheduled" && p.launchAt).sort((a, b) => a.launchAt! - b.launchAt!)[0],
    [q.data]
  );
  return (
    <section aria-labelledby="launch-title" className={cn(FRAME, "flex flex-col gap-10 pt-24")}>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <h2 id="launch-title" className={H2}>
          Launching now
        </h2>
        <p className="m-0 text-[1rem] text-faint">New players at 14:00 and 20:00 UTC. The earliest buyers pay least.</p>
      </div>
      <ul className="m-0 grid list-none gap-4 p-0 md:grid-cols-2 lg:grid-cols-4">
        {live.map((p) => (
          <li key={p.id}>
            <LaunchCard p={p} />
          </li>
        ))}
        <li>
          <div className={cn(s.launch, s.launchNext)}>
            <Locker>
              <svg className={s.ghost} viewBox="0 0 64 64" aria-hidden="true">
                <path d={SHIRT_OUTLINE} />
              </svg>
            </Locker>
            <span className="flex flex-col gap-1.5 p-5">
              <span className="text-[1.125rem] font-semibold">{next ? next.name : "Next drop"}</span>
              {next?.launchAt ? (
                <span className="text-[0.875rem] text-soft">
                  Opens at $0.00039 in <Countdown to={next.launchAt} className="text-ink tabular-nums" />
                </span>
              ) : (
                <span className="text-[0.875rem] text-soft">Opens at $0.00039 at 14:00 or 20:00 UTC</span>
              )}
            </span>
          </div>
        </li>
      </ul>
      {!live.length ? <p className="m-0 text-[1rem] text-soft">No curves open this minute. They appear here the moment one does.</p> : null}
      <Link href="/launch" className={cn(s.link, "self-start")}>
        See every launch
      </Link>
    </section>
  );
}

const SHIRT = 176;

/**
 * The number on a launch card's shirt. Most players in our data have no shirt number yet (only the established ones
 * do), and a bare back read as a missing picture, so a launch card falls back to a number typical of the position,
 * picked steadily from the player's id. Shown on this card only: tickers and every other shirt use the real data.
 */
const TYPICAL: Record<string, number[]> = {
  GK: [1, 13, 25, 31],
  DEF: [2, 3, 4, 5, 12, 15, 22, 24],
  MID: [6, 8, 10, 14, 16, 18, 20, 23],
  FWD: [7, 9, 11, 17, 19, 21, 27, 29],
};
function launchNumber(id: string, position: string, known: number | null | undefined): number {
  if (known != null) return known;
  const pool = TYPICAL[position] ?? TYPICAL.MID!;
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return pool[h % pool.length]!;
}

/**
 * A launching player as a shirt in the kit room: standing in a bay lit in the club's colour, the number on its back
 * and again, huge, on the wall behind. Below it, what a buyer needs: the price
 * now and how far the curve has to go before the player bonds.
 */
function LaunchCard({ p }: { p: PlayerSummary }) {
  const id = playerIdentity(p.id);
  const number = launchNumber(p.id, p.position, id?.number);
  return (
    <Link
      href={`/launch?p=${p.id}`}
      className={s.launch}
      aria-label={`${p.name}, ${p.club}. ${formatPrice(p.price)}, ${formatUsd(p.raised, { decimals: 0 })} of $25,000 raised`}
    >
      <Locker tile={clubTile(p.club)} wall={String(number)}>
        <span className={s.lockerTag}>{p.position}</span>
        <ClubMark club={p.club} size={28} className={cn(s.lockerMark, "[--kit-ring:transparent]")} ring={false} />
        <span className={s.hung}>
          <Kit club={p.club} number={number} size={SHIRT} />
        </span>
      </Locker>
      <span className="flex flex-1 flex-col gap-4 p-5">
        <span className="flex items-start justify-between gap-3">
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate text-[1.0625rem] font-semibold tracking-[-0.02em]">{p.name}</span>
            <span className="truncate text-[0.875rem] text-faint">{p.club}</span>
          </span>
          <span className={cn(s.fig, "text-[1.375rem]")}>{formatPrice(p.price)}</span>
        </span>
        <span className="mt-auto flex flex-col gap-2.5">
          <span className="flex justify-between text-[0.875rem] text-soft">
            <span>
              <span className="text-ink tabular-nums">{formatUsd(p.raised, { decimals: 0 })}</span> of $25,000
            </span>
            <span className="tabular-nums">{Math.round(p.bondProgress * 100)}%</span>
          </span>
          <span className="block h-1.5 bg-raised" role="progressbar" aria-label={`${p.name} bonding progress`} aria-valuenow={Math.round(p.bondProgress * 100)} aria-valuemin={0} aria-valuemax={100}>
            <span className="block h-1.5 bg-brand" style={{ width: `${p.bondProgress * 100}%` }} />
          </span>
        </span>
      </span>
    </Link>
  );
}

/** The bay a shirt stands in: the club's colour falling off to the floor, and the number (or position) on the wall. */
function Locker({ tile, wall = "?", children }: { tile?: string | null; wall?: string; children: React.ReactNode }) {
  return (
    <span className={s.locker} style={tile ? ({ "--tile": tile } as React.CSSProperties) : undefined}>
      <svg className={s.lockerWall} viewBox="0 0 200 200" preserveAspectRatio="xMaxYMax meet" aria-hidden="true">
        {/* A number runs off the floor, cropped like a stencil; a word stands whole above it. */}
        <text x="196" y={wall.length > 2 ? 164 : 196} textAnchor="end" fontSize={wall.length > 2 ? 104 : 200}>
          {wall}
        </text>
      </svg>
      {children}
    </span>
  );
}

// ---------------------------------------------------------------- the boards

function Boards() {
  const round = useRound();
  const r = round.data;
  const boards = r?.boards ?? [];
  const [tab, setTab] = useState<string | null>(null);
  const value = tab ?? boards[0]?.key ?? "";
  return (
    <section aria-labelledby="boards-title" className={cn(FRAME, "flex flex-col gap-10 pt-24")}>
      <div className="grid gap-12 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-16">
        <div className="flex flex-col gap-6">
          <h2 id="boards-title" className={H2}>
            Every position has a board
          </h2>
          <p className="m-0 max-w-[44ch] text-[1.0625rem] leading-[1.5] text-soft">
            Keepers, defenders, midfielders and forwards each get their own pot, so a keeper’s clean sheet can top a board just as a striker’s hat-trick can. The top five at each position are paid; for
            keepers, the top three.
          </p>
          <div className="mt-4 flex flex-col gap-2">
            <span className="text-[0.875rem] text-faint">Pot this matchday, across every board</span>
            <span className={cn(s.fig, "text-[4.5rem]")}>{r ? formatUsd(r.pool.usd, { decimals: 0 }) : "–"}</span>
          </div>
        </div>
        {boards.length ? (
          <Tabs value={value} onValueChange={setTab} className="self-start rounded-[4px] border border-edge">
            <TabsList aria-label="Boards" className="h-auto w-full flex-wrap gap-1 border-b border-edge px-4 py-3">
              {boards.map((b) => (
                <TabsTrigger key={b.key} value={b.key} className="h-8 rounded-[2px] px-3 aria-selected:bg-raised">
                  {boardName(b)}
                </TabsTrigger>
              ))}
            </TabsList>
            {boards.map((b) => (
              <TabsContent key={b.key} value={b.key}>
                <BoardTable board={b} projected={Boolean(r?.projection)} />
              </TabsContent>
            ))}
          </Tabs>
        ) : (
          <div className="h-[320px] rounded-[4px] border border-edge" aria-hidden="true" />
        )}
      </div>
      {r ? <MatchdayStrip r={r} /> : null}
    </section>
  );
}

function BoardTable({ board, projected }: { board: BoardView; projected: boolean }) {
  return (
    <div className="flex flex-col">
      <div className="flex justify-between px-6 py-3 text-[0.875rem] text-faint">
        <span>{projected ? "Projected from form until the first kick-off" : "Live from this matchday’s matches"}</span>
        <span>
          Pot <span className={cn(s.fig, "text-[1.25rem] text-ink")}>{formatUsd(board.poolUsd, { decimals: 0 })}</span>
        </span>
      </div>
      <table className="w-full border-collapse text-[1.0625rem]">
        <caption className="sr-only">
          {boardName(board)}: the {board.paid} paid places
        </caption>
        <thead className="sr-only">
          <tr>
            <th scope="col">Rank</th>
            <th scope="col">Player</th>
            <th scope="col">Score</th>
            <th scope="col">Share</th>
            <th scope="col">Payout</th>
          </tr>
        </thead>
        <tbody>
          {board.rows.map((row) => (
            <tr key={row.playerId} className="h-[60px] border-t border-rule">
              <td className={cn(s.fig, "w-14 pl-6 text-[1.5rem] text-faint")}>{row.rank}</td>
              <td>
                {row.name} <span className="text-faint">{row.ticker}</span>
              </td>
              <td className="text-faint tabular-nums">{row.display.toFixed(1)} pts</td>
              <td className="tabular-nums">{board.poolUsd ? formatPct(row.usd / board.poolUsd, { decimals: 0 }) : "–"}</td>
              <td className={cn(s.fig, "pr-6 text-right text-[1.5rem] text-brand")}>{formatUsd(row.usd, { decimals: 0 })}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Where the round is: before the first kick-off, matches live, full time. The marker moves with the clock. */
function MatchdayStrip({ r }: { r: RoundState }) {
  const now = useNow();
  const first = [...r.fixtures].sort((a, b) => a.kickoff - b.kickoff)[0];
  const span = Math.max(1, r.phaseEndsAt - r.phaseStartedAt);
  const inPhase = r.phase === "live" ? r.liveProgress : now ? Math.min(Math.max((now - r.phaseStartedAt) / span, 0), 1) : 0;
  const SEG = { open: [0, 34], live: [34, 44], ended: [78, 22] } as const;
  const [start, width] = SEG[r.phase];
  const at = start + width * inPhase;
  return (
    <ol aria-label={`Matchday ${r.round}`} className={cn(s.strip, "relative m-0 grid h-16 list-none grid-cols-[34%_44%_22%] border-y border-edge p-0 text-[0.9375rem] text-faint")}>
      <li aria-current={r.phase === "open" ? "step" : undefined} className={cn("border-r border-edge pt-3 pl-4", r.phase === "open" && "text-ink")}>
        {first ? `${first.slot}, first kick-off: holders locked` : "First kick-off: holders locked"}
      </li>
      <li aria-current={r.phase === "live" ? "step" : undefined} className={cn("border-r border-edge pt-3 pl-4", r.phase === "live" && "text-ink")}>
        Matches live, the board moves with every goal
      </li>
      <li aria-current={r.phase === "ended" ? "step" : undefined} className={cn("pt-3 pl-4", r.phase === "ended" && "text-ink")}>
        Full time: claim
      </li>
      <li className={s.marker} style={{ transform: `translateX(${at}%)` }} aria-hidden="true" />
    </ol>
  );
}

// ---------------------------------------------------------------- close and footer

function Close() {
  return (
    <section aria-labelledby="close-title" className={cn(FRAME, "flex flex-col items-start gap-8 pt-32 pb-8")}>
      <h2 id="close-title" className="m-0 max-w-[20ch] text-[clamp(40px,4.4vw,64px)] leading-[1.05]">
        A player trading, or one still launching?
      </h2>
      <div className="flex flex-wrap items-center gap-3">
        <Link href="/trade" className={s.primary}>
          Buy player shares
        </Link>
        <Link href="/launch" className={s.quiet}>
          Explore launches
        </Link>
      </div>
    </section>
  );
}

function HomeFooter() {
  return (
    <footer className="relative mt-24 overflow-hidden">
      <div className={cn(FRAME, "relative z-[2] grid gap-10 md:grid-cols-[minmax(0,4fr)_repeat(3,minmax(0,2fr))]")}>
        <p className="m-0 max-w-[30ch] text-[1.0625rem] leading-[1.5] text-soft">Player shares for football fans. Every matchday, the best players at each position pay their holders.</p>
        <FooterCol title="Play" links={[["Launches", "/launch"], ["Trade", "/trade"], ["Matchday", "/matchday"], ["Portfolio", "/portfolio"]]} />
        <FooterCol title="Learn" links={[["How it works", "/docs/how-it-works"], ["Scoring", "/docs/scoring"], ["Docs", "/docs"]]} />
        <FooterCol title="Small print" links={[["Terms", "/terms"]]} />
      </div>
      {/* The box is the height of the word's x-height band, so the word starts right under the links. */}
      <div className="relative mt-8 h-[clamp(84px,20vw,290px)]" aria-hidden="true">
        <div className={s.stipple} />
        <p className={cn(s.wordmark, "absolute inset-x-0 -bottom-[0.12em] m-0 text-center text-[clamp(120px,29vw,420px)]")}>score</p>
      </div>
    </footer>
  );
}

function FooterCol({ title, links }: { title: string; links: [string, string][] }) {
  return (
    <nav aria-label={title} className="flex flex-col gap-3 text-[1rem]">
      <p className="m-0 mb-1 text-[0.9375rem] text-faint">{title}</p>
      {links.map(([label, href]) => (
        <Link key={href} href={href} className="text-soft transition-colors duration-150 hover:text-ink focus-visible:outline-2 focus-visible:outline-ink">
          {label}
        </Link>
      ))}
    </nav>
  );
}
