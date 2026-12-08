"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { Kit, letteringOn, SHIRT, ShirtBack } from "@/components/common/kit";
import { formatCountdown, formatPct, formatPrice, formatUsd } from "@/lib/format";
import { playerIdentity } from "@/lib/identity/clubs";
import { useNow, usePlayers, useRound, useRoundHistory } from "@/lib/protocol/react/hooks";
import type { BoardView, MatchEventView, PlayerSummary, RoundResult, RoundState } from "@/lib/protocol/types";
import { cn } from "@/lib/utils";
import s from "./home.module.css";
import { CARD_ID, PlayerCard } from "./player-card";
import { createHaze, type HazeController } from "./haze";
import type { Anchor, SquadController } from "./squad-3d";

/** Boards carry short codes; the homepage names them in full. */
const BOARD_NAMES: Record<string, string> = { GK: "Goalkeepers", DEF: "Defenders", MID: "Midfielders", FWD: "Forwards" };
export const boardName = (b: Pick<BoardView, "label">) => BOARD_NAMES[b.label] ?? b.label;

const surname = (name: string) => name.split(" ").at(-1) ?? name;

/** The five most valuable trading players: the squad on the pitch. */
export function useSquad(): PlayerSummary[] {
  const q = usePlayers();
  return useMemo(
    () =>
      (q.data ?? [])
        .filter((p) => p.status === "trading")
        .sort((a, b) => b.marketCap - a.marketCap)
        .slice(0, 5),
    [q.data]
  );
}

/** Where each shirt stands: the leader on the centre spot, the rest fanned out behind (as % of the scene). */
const SPOTS: { left: string; bottom: string; width: string; delay: number; wide?: boolean }[] = [
  { left: "50%", bottom: "7.5%", width: "clamp(104px, 15vw, 216px)", delay: 900 },
  { left: "29.2%", bottom: "22%", width: "clamp(72px, 9.7vw, 140px)", delay: 980 },
  { left: "70.8%", bottom: "22%", width: "clamp(72px, 9.7vw, 140px)", delay: 980 },
  { left: "13.9%", bottom: "34.6%", width: "clamp(72px, 8.2vw, 118px)", delay: 1060, wide: true },
  { left: "86.1%", bottom: "34.6%", width: "clamp(72px, 8.2vw, 118px)", delay: 1060, wide: true },
];

type Moment = { key: number; word: string; detail: string; label: string; playerId: string | null };

/** Last matchday's biggest payout, for the screen to show between countdown seconds before kick-off. */
function recapOf(res: RoundResult | undefined): Omit<Moment, "key"> | null {
  if (!res) return null;
  let best: { name: string; usd: number; playerId: string; board: string } | null = null;
  for (const b of res.boards) for (const row of b.rows) if (!best || row.usd > best.usd) best = { name: row.name, usd: row.usd, playerId: row.playerId, board: boardName(b) };
  if (!best) return null;
  return {
    word: "Paid",
    detail: `${surname(best.name)} ${formatUsd(best.usd, { decimals: 0 })}`,
    label: `Matchday ${res.round}: ${best.name} topped the ${best.board} board`,
    playerId: best.playerId,
  };
}

function goalOf(e: MatchEventView): Omit<Moment, "key"> {
  const number = e.playerId ? playerIdentity(e.playerId)?.number : null;
  return {
    word: "Goal",
    detail: [e.name ? surname(e.name) : e.club, number].filter(Boolean).join(" "),
    label: `${e.minute}′ ${e.name ?? ""}${e.name ? ", " : ""}${e.club}`,
    playerId: e.playerId,
  };
}

/**
 * When the screen plays a moment. Before kick-off it recaps last matchday's top payout every 16s; while matches
 * are live it plays each new counted goal as it lands. Only while the hero is on screen, never with reduced motion.
 */
function useMoments(r: RoundState | undefined, history: RoundResult[] | undefined, root: React.RefObject<HTMLElement | null>) {
  const [moment, setMoment] = useState<Moment | null>(null);
  const [active, setActive] = useState(false);

  useEffect(() => {
    const el = root.current;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (!el || reduce.matches) return;
    const io = new IntersectionObserver(([entry]) => setActive(Boolean(entry?.isIntersecting)), { threshold: 0.25 });
    io.observe(el);
    return () => io.disconnect();
  }, [root]);

  useEffect(() => {
    if (!moment) return;
    const t = setTimeout(() => setMoment(null), 5000);
    return () => clearTimeout(t);
  }, [moment]);

  const recap = useMemo(() => recapOf(history?.[0]), [history]);
  const live = r?.phase === "live";
  useEffect(() => {
    if (!active || !recap || live) return;
    const play = () => setMoment({ ...recap, key: Date.now() });
    const first = setTimeout(play, 7000);
    const every = setInterval(play, 16000);
    return () => {
      clearTimeout(first);
      clearInterval(every);
    };
  }, [active, recap, live]);

  const goal = useMemo(() => {
    const goals = (r?.events ?? []).filter((e) => e.code === "goal" && e.ranked);
    return goals.length ? goals.reduce((a, b) => (b.at > a.at ? b : a)) : null;
  }, [r?.events]);
  const seen = useRef<string | null>(null);
  useEffect(() => {
    if (!goal) return;
    const first = seen.current === null;
    if (goal.id === seen.current) return;
    seen.current = goal.id;
    if (!first && active) setMoment({ ...goalOf(goal), key: Date.now() });
  }, [goal, active]);

  return { moment, onscreen: active };
}

export function Hero() {
  const root = useRef<HTMLElement>(null);
  const squad = useSquad();
  const round = useRound();
  const history = useRoundHistory(1);
  const { moment, onscreen } = useMoments(round.data, history.data, root);

  return (
    // The hero reaches up behind the header (it is transparent and sits above), so the floodlight and the haze start
    // at the top of the page instead of stopping in a hard line under the header.
    <section ref={root} aria-labelledby="hero-title" data-onscreen={onscreen} className={cn(s.hero, s.underHeader, "pb-4")}>
      <Haze running={onscreen} />
      <div className="relative z-[3] mx-auto flex max-w-[1440px] flex-col gap-8 px-5 pt-6 md:px-10 lg:flex-row lg:items-end lg:justify-between lg:gap-16 lg:px-20 lg:pt-10">
        <h1 id="hero-title" className={cn(s.line, s.headline)}>
          <span>
            Where <ShirtReel squad={squad} running={onscreen} />
            fans get paid.
          </span>
        </h1>
        <div className={cn(s.lead, "flex max-w-[360px] flex-col gap-6")}>
          <p className="m-0 text-[1.125rem] leading-[1.5] text-soft">
            Buy players early. When they top the matchday board, you share the pot.
          </p>
          <div className="flex flex-wrap items-center gap-7">
            <Link href="/launch" className={s.primary}>
              See today’s launches
            </Link>
            <Link href="/docs/how-it-works" className={s.link}>
              How it works
            </Link>
          </div>
        </div>
      </div>

      <div className={s.scene}>
        <Screen r={round.data} moment={moment} />
        <Pitch moment={moment} />
        <Squad squad={squad} moment={moment} onscreen={onscreen} />
      </div>
      <div className={s.fade} aria-hidden="true" />
    </section>
  );
}

// ---------------------------------------------------------------- the ground's screen

function labelFor(r: RoundState | undefined): string {
  if (!r) return "Matchday";
  if (r.phase === "open") return `Matchday ${r.round} snapshot in`;
  if (r.phase === "live") return `Matchday ${r.round} is live, boards final in`;
  return `Matchday ${r.round} at full time, next one opens in`;
}

/** "02:14:09": hours keep counting past 99 rather than switching format, so the screen never changes shape mid-day. */
function clockText(ms: number): string {
  const t = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  return [h, m, sec].map((n) => String(n).padStart(2, "0")).join(":");
}

function Screen({ r, moment }: { r: RoundState | undefined; moment: Moment | null }) {
  const now = useNow();
  const left = r && now ? r.phaseEndsAt - now : null;
  const label = labelFor(r);
  return (
    <div className={s.board}>
      <div className={s.frame}>
        <div className={s.label}>
          <span key={moment?.key ?? "clock"} className={cn(moment && "text-ink", s.swap)}>
            {moment ? moment.label : label}
          </span>
          <span className="shrink-0">
            Pot <span className={cn(s.fig, "text-[1.125rem] text-ink")}>{r ? formatUsd(r.pool.usd, { decimals: 0 }) : "–"}</span>
          </span>
        </div>
        <div className={s.screen}>
          <div className={cn(s.fig, s.clock)} role="timer" aria-label={left != null ? `${label} ${formatCountdown(left)}` : label}>
            <Digits text={left != null ? clockText(left) : "––:––:––"} />
          </div>
          {moment ? (
            <div key={moment.key} className={s.moment} aria-hidden="true">
              <span className={cn(s.fig, s.momentWord)}>{moment.word.toUpperCase()}</span>
              <span className={cn(s.fig, s.momentDetail)}>{moment.detail}</span>
            </div>
          ) : null}
          {moment ? <div key={`bar-${moment.key}`} className={s.bar} aria-hidden="true" /> : null}
          <div className={s.scan} aria-hidden="true" />
          <div className={s.door} aria-hidden="true" />
        </div>
      </div>
      <span className={s.strut} style={{ left: "22%" }} aria-hidden="true" />
      <span className={s.strut} style={{ left: "78%" }} aria-hidden="true" />
    </div>
  );
}

/** Each digit in its own cell; a changed digit remounts and rolls in from above, like an odometer. */
function Digits({ text }: { text: string }) {
  return (
    <span aria-hidden="true" className="flex items-center">
      {[...text].map((ch, i) =>
        ch === ":" ? (
          <span key={i} className={s.colon}>
            :
          </span>
        ) : (
          <span key={i} className={s.cell}>
            <span key={ch}>{ch}</span>
          </span>
        )
      )}
    </span>
  );
}

// ---------------------------------------------------------------- the haze

/** Mist in the floodlight and over the pitch (haze.ts). Fades in on its first frame; drifts only while on screen. */
function Haze({ running }: { running: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const haze = useRef<HazeController | null>(null);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    haze.current = createHaze(el, { still, onFirstFrame: () => setShown(true) });
    return () => {
      haze.current?.dispose();
      haze.current = null;
    };
  }, []);
  useEffect(() => {
    if (running) haze.current?.start();
    else haze.current?.stop();
  }, [running]);
  return <canvas ref={ref} className={s.haze} data-shown={shown} aria-hidden="true" />;
}

// ---------------------------------------------------------------- the headline's reel

const REEL_MS = 2400;

/**
 * The shirt in the headline: a cap-high window that rolls up through the most-held players, one every 2.4s, like a
 * reel on the ground's screen. It stands for "footballers" with the real ones; screen readers get the plain sentence.
 * Rolls only while the hero is on screen and the tab is visible; reduced motion keeps the first shirt.
 */
function ShirtReel({ squad, running }: { squad: PlayerSummary[]; running: boolean }) {
  const [step, setStep] = useState(0);
  const [snap, setSnap] = useState(false);
  const n = squad.length;
  useEffect(() => {
    if (!running || n < 2 || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const t = window.setInterval(() => {
      if (!document.hidden) setStep((k) => Math.min(k + 1, n));
    }, REEL_MS);
    return () => window.clearInterval(t);
  }, [running, n]);
  // The first shirt sits again at the end, so rolling back to it is a step up like the others; once it lands, the
  // reel jumps to the real first without a transition and lets it settle a frame later.
  useEffect(() => {
    if (!snap) return;
    const f = requestAnimationFrame(() => requestAnimationFrame(() => setSnap(false)));
    return () => cancelAnimationFrame(f);
  }, [snap]);
  const reel = n ? [...squad, squad[0]!] : [];
  // Before the players arrive (or if the node is down), the outline holds the shirt's place so the line still reads.
  if (!n)
    return (
      <span className={s.reel} aria-hidden="true">
        <svg className={s.reelGhost} viewBox="0 0 64 64">
          <path d={SHIRT} />
        </svg>
      </span>
    );
  return (
    <span className={s.reel} aria-hidden="true">
      <span
        className={s.reelStrip}
        style={{ transform: `translateY(${-step * 0.94}em)`, transition: snap ? "none" : undefined }}
        onTransitionEnd={() => {
          if (step === n && n) {
            setSnap(true);
            setStep(0);
          }
        }}
      >
        {reel.map((p, k) => (
          <span key={`${p.id}-${k}`} className={s.reelItem}>
            <Kit club={p.club} number={playerIdentity(p.id)?.number} size="0.94em" bake={208} />
          </span>
        ))}
      </span>
    </span>
  );
}

// ---------------------------------------------------------------- the pitch and the squad

function Pitch({ moment }: { moment: Moment | null }) {
  return (
    <div className={s.pitch} aria-hidden="true">
      <div className={s.plane}>
        <div className={s.dots} />
        <div className={cn(s.marking, s.touchline)} />
        <div className={cn(s.marking, s.halfway)} />
        <div className={cn(s.marking, s.circle)} />
        {moment ? (
          <>
            <div key={`r1-${moment.key}`} className={s.ring} />
            <div key={`r2-${moment.key}`} className={s.ring} style={{ animationDelay: "0.75s" }} />
          </>
        ) : null}
      </div>
    </div>
  );
}

const CARD_W = 320;
type Fonts = { words: string; figures: string };

/**
 * The squad on the pitch. Each shirt is a button over its spot; once WebGL is up, a single canvas draws the shirts in
 * 3D over the buttons' flat shirts (which stay as the fallback). Hovering a shirt previews the player's card, clicking
 * pins it; Escape, the close button or a click elsewhere puts it away.
 */
function Squad({ squad, moment, onscreen }: { squad: PlayerSummary[]; moment: Moment | null; onscreen: boolean }) {
  const layer = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const three = useRef<SquadController | null>(null);
  const anchors = useRef<(Anchor | null)[]>([]);
  const size = useRef({ w: 0, h: 0 });
  const [ready, setReady] = useState(false);
  const [fonts, setFonts] = useState<Fonts | null>(null);
  const [reduced, setReduced] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const [pinned, setPinned] = useState<number | null>(null);
  /** The player the card shows: the open one, or the last one opened while it's hidden. */
  const [shown, setShown] = useState(0);
  const [geo, setGeo] = useState<{ anchors: (Anchor | null)[]; w: number; h: number }>({ anchors: [], w: 0, h: 0 });
  const leave = useRef<ReturnType<typeof setTimeout> | null>(null);
  const open = pinned ?? hover;
  const ids = squad.map((p) => p.id).join(",");

  // Where each shirt stands, in the layer's pixels. Read once per resize, never during motion.
  const measure = useCallback(() => {
    const el = layer.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    size.current = { w: box.width, h: box.height };
    anchors.current = buttons.current.map((b) => {
      const r = b?.getBoundingClientRect();
      return r && r.width ? { x: r.left - box.left + r.width / 2, y: r.top - box.top + r.height / 2, w: r.width } : null;
    });
    three.current?.setAnchors(anchors.current, box.width, box.height);
    setGeo({ anchors: anchors.current, w: box.width, h: box.height });
  }, []);

  useEffect(() => {
    const el = layer.current;
    if (!el) return;
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure, ids]);

  // Load the 3D squad after the page has painted, with the page's own faces for the lettering.
  useEffect(() => {
    const el = canvas.current;
    if (!el || !squad.length) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    setReduced(reduce);
    const css = getComputedStyle(el);
    const f: Fonts = { words: css.getPropertyValue("--font-home-kit").trim() || "sans-serif", figures: css.getPropertyValue("--font-home-fig").trim() || "sans-serif" };
    let cancelled = false;
    let made: SquadController | null = null;
    const start = async () => {
      await Promise.all([document.fonts.load(`600 16px ${f.words}`), document.fonts.load(`800 16px ${f.figures}`)]).catch(() => null);
      const { createSquad } = await import("./squad-3d");
      if (cancelled) return;
      try {
        made = createSquad(el, { reduced: reduce, fonts: f, onFirstFrame: () => !cancelled && setReady(true) });
      } catch {
        return; // No WebGL: the flat shirts stay.
      }
      three.current = made;
      setFonts(f);
      const since = performance.now();
      made.setShirts(
        squad.map((p, i) => {
          const id = playerIdentity(p.id);
          const kit = id?.kit ?? playerIdentity(squad[0]!.id)!.kit;
          return { id: p.id, kit, name: surname(p.name), number: id?.number ?? null, ink: letteringOn(kit), delay: (SPOTS[i]?.delay ?? 900) - since };
        })
      );
      made.setAnchors(anchors.current, size.current.w, size.current.h);
    };
    const hasIdle = typeof window.requestIdleCallback === "function";
    const idle = hasIdle ? window.requestIdleCallback(() => void start(), { timeout: 1200 }) : window.setTimeout(() => void start(), 300);
    return () => {
      cancelled = true;
      if (hasIdle) window.cancelIdleCallback(idle);
      else window.clearTimeout(idle);
      made?.dispose();
      three.current = null;
      setReady(false);
    };
    // The squad's identity is the dependency; its prices change every tick and need no new scene.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids]);

  useEffect(() => three.current?.setActive(onscreen), [onscreen, ready]);
  useEffect(() => three.current?.setPinned(pinned), [pinned, ready]);
  useEffect(() => {
    const i = moment?.playerId ? squad.findIndex((p) => p.id === moment.playerId) : -1;
    if (i >= 0) three.current?.hop(i);
    // Only a new moment hops a shirt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moment?.key]);

  const cancelLeave = () => {
    if (leave.current) clearTimeout(leave.current);
    leave.current = null;
  };
  const show = (i: number, e?: ReactPointerEvent) => {
    cancelLeave();
    setHover(i);
    setShown(i);
    const box = layer.current?.getBoundingClientRect();
    if (e && box) three.current?.setHover(i, e.clientX - box.left, e.clientY - box.top);
    else three.current?.setHover(i);
  };
  const hide = () => {
    cancelLeave();
    leave.current = setTimeout(() => {
      setHover(null);
      three.current?.setHover(null);
    }, 160);
  };
  const close = useCallback((refocus: boolean) => {
    setPinned((was) => {
      if (refocus && was != null) buttons.current[was]?.focus();
      return null;
    });
    setHover(null);
    three.current?.setHover(null);
  }, []);

  // A pinned card closes on Escape or a press anywhere outside it and the shirts.
  useEffect(() => {
    if (open == null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close(true);
    };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (document.getElementById(CARD_ID)?.contains(t) || buttons.current.some((b) => b?.contains(t))) return;
      close(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [open, close]);
  useEffect(() => cancelLeave, []);

  const a = geo.anchors[open ?? shown] ?? null;
  const cardStyle = useMemo((): CSSProperties => {
    if (!a) return {};
    const { w, h } = geo;
    // Open away from the centre, where the pitch is emptier; the other side if there's no room; clamped if neither.
    const onRight = a.x + a.w * 0.5 + 16;
    const onLeft = a.x - a.w * 0.5 - 16 - CARD_W;
    const fitsRight = onRight + CARD_W + 8 <= w;
    const fitsLeft = onLeft >= 8;
    const left = a.x >= w / 2 ? (fitsRight || !fitsLeft ? onRight : onLeft) : fitsLeft || !fitsRight ? onLeft : onRight;
    return { ["--cx" as string]: `${Math.round(Math.min(Math.max(8, left), w - CARD_W - 8))}px`, ["--cb" as string]: `${Math.round(Math.max(8, h - (a.y + a.w * 0.5)))}px` };
  }, [a, geo]);
  const card = squad[open ?? shown];

  return (
    <div ref={layer} role="group" aria-label="The five most-held players" data-three={ready ? "on" : undefined} className="pointer-events-none absolute inset-0 z-[2]">
      {squad.map((p, i) => {
        const spot = SPOTS[i]!;
        return (
          <span key={p.id} className={cn(s.footing, spot.wide && "max-sm:hidden")} style={{ left: spot.left, bottom: spot.bottom, width: spot.width }} data-open={open === i} aria-hidden="true">
            <span className={s.shadow} style={{ animationDelay: `${spot.delay}ms` }} />
          </span>
        );
      })}
      <canvas ref={canvas} className={s.three} aria-hidden="true" />
      {squad.map((p, i) => (
        <Spot
          key={p.id}
          ref={(el) => {
            buttons.current[i] = el;
          }}
          p={p}
          spot={SPOTS[i]!}
          moment={moment?.playerId === p.id && open !== i ? moment : null}
          open={open === i}
          onEnter={(e) => e.pointerType === "mouse" && show(i, e)}
          onMove={(e) => {
            if (e.pointerType !== "mouse") return;
            const box = layer.current?.getBoundingClientRect();
            if (box) three.current?.setHover(i, e.clientX - box.left, e.clientY - box.top);
          }}
          onLeave={(e) => e.pointerType === "mouse" && hide()}
          onFocus={() => show(i)}
          onBlur={(e) => {
            if (!document.getElementById(CARD_ID)?.contains(e.relatedTarget as Node | null)) hide();
          }}
          onClick={(e) => {
            cancelLeave();
            const keyboard = e.detail === 0;
            setPinned((was) => (was === i ? null : i));
            setHover(i);
            setShown(i);
            if (keyboard) requestAnimationFrame(() => document.getElementById(CARD_ID)?.querySelector<HTMLElement>("a, button")?.focus());
          }}
        />
      ))}
      {card ? (
        <PlayerCard
          p={card}
          open={open != null}
          pinned={pinned != null}
          style={cardStyle}
          fonts={fonts}
          reduced={reduced}
          onClose={() => close(true)}
          onPointerEnter={cancelLeave}
          onPointerLeave={() => pinned == null && hide()}
        />
      ) : null}
    </div>
  );
}

function Spot({
  p,
  spot,
  moment,
  open,
  ref,
  onEnter,
  onMove,
  onLeave,
  onFocus,
  onBlur,
  onClick,
}: {
  p: PlayerSummary;
  spot: (typeof SPOTS)[number];
  moment: Moment | null;
  open: boolean;
  ref: (el: HTMLButtonElement | null) => void;
  onEnter: (e: ReactPointerEvent<HTMLButtonElement>) => void;
  onMove: (e: ReactPointerEvent<HTMLButtonElement>) => void;
  onLeave: (e: ReactPointerEvent<HTMLButtonElement>) => void;
  onFocus: () => void;
  onBlur: (e: React.FocusEvent<HTMLButtonElement>) => void;
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  const id = playerIdentity(p.id);
  const style: CSSProperties = { left: spot.left, bottom: spot.bottom, width: spot.width };
  return (
    <button
      ref={ref}
      type="button"
      className={cn(s.spot, spot.wide && "max-sm:hidden")}
      style={style}
      aria-label={`${p.name}, ${formatPrice(p.price)}`}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls={open ? CARD_ID : undefined}
      onPointerEnter={onEnter}
      onPointerMove={onMove}
      onPointerLeave={onLeave}
      onFocus={onFocus}
      onBlur={onBlur}
      onClick={onClick}
    >
      <span className={s.drop} style={{ animationDelay: `${spot.delay}ms` }}>
        {/* Only the hop remounts per moment, so the shirt never replays its entrance. */}
        <span key={moment?.key ?? "still"} className={moment ? s.hop : undefined}>
          <ShirtBack club={p.club} name={surname(p.name)} number={id?.number} className={s.shirt} />
        </span>
      </span>
      {moment ? (
        <span key={`tag-${moment.key}`} className={s.tag} aria-hidden="true">
          <span className="text-left text-[0.875rem] text-soft">{p.name}</span>
          <span className="flex items-baseline gap-2.5">
            <span className={cn(s.fig, "text-[1.875rem]")}>{formatPrice(p.price)}</span>
            <span className={cn(s.fig, "text-[1.25rem]", p.change24h >= 0 ? "text-up" : "text-down")}>{formatPct(p.change24h, { signed: true })}</span>
          </span>
        </span>
      ) : null}
    </button>
  );
}
