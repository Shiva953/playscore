"use client";

import Link from "next/link";
import { X } from "lucide-react";
import { Fragment, useEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { Kit, letteringOn } from "@/components/common/kit";
import { formatPct, formatPrice, formatUsdCompact } from "@/lib/format";
import { playerIdentity } from "@/lib/identity/clubs";
import { usePriceHistory } from "@/lib/protocol/react/hooks";
import type { PlayerSummary } from "@/lib/protocol/types";
import { cn } from "@/lib/utils";
import type { CoinController } from "./coin-3d";
import s from "./home.module.css";

const POSITION_NAMES: Record<string, string> = { GK: "Goalkeeper", DEF: "Defender", MID: "Midfielder", FWD: "Forward" };

export const CARD_ID = "squad-card";

/**
 * The player card that opens from a shirt on the pitch: the token as a turning coin, the name flipping in like a
 * departure board, then price, the day's line and four facts, and one action. Hover previews it; click pins it.
 * It tilts a few degrees toward the pointer and a band of light crosses it, as a laminated card would catch the
 * floodlight. Transform and opacity only.
 */
export function PlayerCard({
  p,
  open,
  pinned,
  style,
  fonts,
  reduced,
  onClose,
  onPointerEnter,
  onPointerLeave,
}: {
  p: PlayerSummary;
  /** Closed, the card stays mounted but hidden and inert, so its coin isn't rebuilt on every hover (8 Dec, lag). */
  open: boolean;
  pinned: boolean;
  style: CSSProperties;
  fonts: { words: string; figures: string } | null;
  reduced: boolean;
  onClose: () => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}) {
  const id = playerIdentity(p.id);
  const history = usePriceHistory(p.id, "24H");
  const values = (history.data ?? []).map((x) => x.p);
  const coinCanvas = useRef<HTMLCanvasElement>(null);
  const coin = useRef<CoinController | null>(null);
  const [coinState, setCoinState] = useState<"loading" | "ready" | "failed">("loading");
  const tilt = useRef<HTMLDivElement>(null);
  const sheen = useRef<HTMLSpanElement>(null);
  const titleId = `${CARD_ID}-title`;

  // The coin is built once, while the card is still closed: three.js is already loaded for the pitch.
  useEffect(() => {
    const el = coinCanvas.current;
    if (!el) return;
    let disposed = false;
    const build = () =>
      void import("./coin-3d").then(({ createCoin }) => {
        if (disposed) return;
        try {
          coin.current = createCoin(el, { reduced, size: 80 });
          setCoinState("ready");
        } catch {
          setCoinState("failed"); // No WebGL: the flat shirt stands in.
        }
      });
    // In idle time, so it never competes with the page loading or the squad's first frames.
    const hasIdle = typeof window.requestIdleCallback === "function";
    const idle = hasIdle ? window.requestIdleCallback(build, { timeout: 2500 }) : window.setTimeout(build, 600);
    return () => {
      disposed = true;
      if (hasIdle) window.cancelIdleCallback(idle);
      else window.clearTimeout(idle);
      coin.current?.dispose();
      coin.current = null;
    };
  }, [reduced]);

  // The coin turns only while the card is open and on screen (a pinned card can be scrolled away).
  const seen = useRef(true);
  useEffect(() => {
    const el = coinCanvas.current;
    if (coinState !== "ready" || !el) return;
    const io = new IntersectionObserver(([e]) => {
      seen.current = Boolean(e?.isIntersecting);
      coin.current?.setActive(open && seen.current);
    });
    io.observe(el);
    return () => io.disconnect();
  }, [coinState, open]);
  useEffect(() => {
    if (coinState === "ready") coin.current?.setActive(open && seen.current);
  }, [coinState, open]);

  const kit = id?.kit;
  const number = id?.number ?? null;
  useEffect(() => {
    const c = coin.current;
    if (coinState !== "ready" || !c || !fonts || !kit) return;
    c.setFace({ kit, number, ticker: p.ticker, ink: letteringOn(kit) }, fonts);
  }, [coinState, fonts, kit, number, p.ticker]);

  function onMove(e: PointerEvent<HTMLDivElement>) {
    if (reduced || e.pointerType !== "mouse") return;
    const r = e.currentTarget.getBoundingClientRect();
    const nx = (e.clientX - r.left) / r.width - 0.5;
    const ny = (e.clientY - r.top) / r.height - 0.5;
    if (tilt.current) tilt.current.style.transform = `rotateX(${(-ny * 7).toFixed(2)}deg) rotateY(${(nx * 9).toFixed(2)}deg)`;
    if (sheen.current) sheen.current.style.transform = `translateX(${(nx * 60).toFixed(1)}%)`;
  }
  function onLeave() {
    if (tilt.current) tilt.current.style.transform = "";
    if (sheen.current) sheen.current.style.transform = "";
    onPointerLeave();
  }

  const up = p.change24h >= 0;
  return (
    <div
      id={CARD_ID}
      hidden={!open}
      inert={!open}
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleId}
      className={s.card}
      style={style}
      onPointerEnter={onPointerEnter}
      onPointerMove={onMove}
      onPointerLeave={onLeave}
    >
      <div ref={tilt} className={s.cardTilt}>
        <span ref={sheen} className={s.cardSheen} aria-hidden="true" />
        <div className="flex items-start gap-4">
          {coinState === "failed" ? (
            <Kit club={p.club} number={number} size={80} />
          ) : (
            <canvas ref={coinCanvas} className={s.coin} aria-hidden="true" />
          )}
          <div className="flex min-w-0 flex-1 flex-col gap-1 pt-1">
            <span className="truncate text-[0.8125rem] text-faint">{p.club}</span>
            <h2 id={titleId} key={p.id} className={cn(s.flap, "m-0 text-[1.625rem] leading-[1.1]")} aria-label={p.name}>
              {p.name.split(" ").map((word, w, words) => {
                const before = words.slice(0, w).join(" ").length + (w ? 1 : 0);
                return (
                  <Fragment key={w}>
                    <span aria-hidden="true">
                      {[...word].map((ch, i) => (
                        <span key={i} style={{ animationDelay: `${(before + i) * 22}ms` }}>
                          {ch}
                        </span>
                      ))}
                    </span>
                    {w < words.length - 1 ? " " : null}
                  </Fragment>
                );
              })}
            </h2>
            <span className="text-[0.8125rem] text-soft">
              {POSITION_NAMES[p.position] ?? p.position}, token {p.ticker}
            </span>
          </div>
          {pinned ? (
            <button type="button" onClick={onClose} aria-label="Close" className={s.cardClose}>
              <X size={16} strokeWidth={1.5} aria-hidden="true" />
            </button>
          ) : null}
        </div>

        <div className="mt-4 flex items-baseline gap-3">
          <span className={cn(s.fig, "text-[2.25rem]")}>{formatPrice(p.price)}</span>
          <span className={cn(s.fig, "text-[1.125rem]", up ? "text-up" : "text-down")}>{formatPct(p.change24h, { signed: true })}</span>
          <span className="text-[0.8125rem] text-faint">vs 24h ago</span>
        </div>
        <CardLine values={values} up={up} />

        <dl className="m-0 mt-3 grid grid-cols-2 gap-x-4 gap-y-3">
          <Fact label="Market cap" value={formatUsdCompact(p.marketCap)} />
          <Fact label="Traded today" value={formatUsdCompact(p.volume24h)} />
          <Fact label="Last matchday" value={p.lastScore != null ? `${p.lastScore.toFixed(1)} pts${p.lastBoardRank ? `, ${ordinal(p.lastBoardRank)}` : ""}` : "Did not play"} />
          <Fact label="Form" value={`${p.avgScore.toFixed(1)} pts a match`} />
        </dl>

        <Link href={`/trade/${p.id}`} className={cn(s.primary, s.cardAction)}>
          Buy {p.ticker}
        </Link>
      </div>
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-[0.8125rem] text-faint">{label}</dt>
      <dd className="m-0 truncate text-[0.9375rem] text-ink tabular-nums">{value}</dd>
    </div>
  );
}

function ordinal(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${n % 10 > 3 ? "th" : s}`;
}

/** The day's price as one line, drawn in as the card opens. */
function CardLine({ values, up }: { values: number[]; up: boolean }) {
  if (values.length < 2) return <div className="mt-3 h-12" />;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * 272).toFixed(1)},${(44 - ((v - min) / span) * 40).toFixed(1)}`).join(" ");
  const tone = up ? "var(--up)" : "var(--down)";
  return (
    <svg viewBox="0 0 272 48" width="100%" height="48" preserveAspectRatio="none" className="mt-3" aria-hidden="true">
      <polyline points={pts} fill="none" stroke={tone} strokeWidth="2" vectorEffect="non-scaling-stroke" pathLength={1} className={s.cardLine} />
    </svg>
  );
}
