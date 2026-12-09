"use client";

import { useEffect, useId, useSyncExternalStore } from "react";
import { clubIdentity, clubTile, playerIdentity, type ClubIdentity } from "@/lib/identity/clubs";
import { requestShirt, shirtImage, shirtKey, shirtPx, shirts3dSupported, subscribeShirts, subscribeSupport } from "@/lib/shirt-avatar-store";
import { cn } from "@/lib/utils";

/** A front-on shirt in a 64-unit box: collar at the top, sleeves out to the sides. */
/** The shirt outline in the 64-unit artwork box. */
export const SHIRT = "M24 6 L12 10 L4 22 L11 27 L14 24 L14 57 Q14 60 17 60 L47 60 Q50 60 50 57 L50 24 L53 27 L60 22 L52 10 L40 6 Q36 12 32 12 Q28 12 24 6 Z";

function Pattern({ kit }: { kit: ClubIdentity }) {
  switch (kit.pattern) {
    case "stripes":
      return (
        <>
          {[14, 26, 38, 50].map((x) => (
            <rect key={x} x={x - 3} y={0} width={6} height={64} fill={kit.second} />
          ))}
        </>
      );
    case "band":
      return (
        <>
          <rect x={25} y={0} width={14} height={64} fill={kit.trim} />
          <rect x={26.5} y={0} width={11} height={64} fill={kit.second} />
        </>
      );
    case "sleeves":
      return (
        <>
          <rect x={0} y={0} width={14.5} height={64} fill={kit.second} />
          <rect x={49.5} y={0} width={14.5} height={64} fill={kit.second} />
        </>
      );
    case "hoops":
      return (
        <>
          {[22, 36, 50].map((y) => (
            <rect key={y} x={0} y={y} width={64} height={6} fill={kit.second} />
          ))}
        </>
      );
    default:
      return null;
  }
}

/** The shirt itself, in the club's colours, with the player's number. Decorative: a name always sits beside it. */
/** `size` in px, or a CSS length (e.g. "0.7em") to scale with the text around it. */
/**
 * The 3D shirt for a club and number at a size, once it has been drawn (lib/shirt-avatars.ts); undefined until then,
 * and always without WebGL. Asks for it on first use. `club` null asks for nothing.
 */
function useShirt3d(club: string | null, number: number | null | undefined, size: number | string, bake?: number): string | undefined {
  // The number shows from 24px up, as on the flat shirt.
  const shown = number != null && (typeof size === "string" || size >= 24) ? number : null;
  const px = bake ?? shirtPx(size);
  const key = club ? shirtKey(club, shown, px) : "";
  const image = useSyncExternalStore(
    subscribeShirts,
    () => (key ? shirtImage(key) : undefined),
    () => undefined
  );
  useEffect(() => {
    if (club) requestShirt(key, clubIdentity(club), shown, px);
  }, [club, key, shown, px]);
  return image;
}

/** `bake` sets the 3D image's pixel size when `size` is a CSS length that grows past what shirtPx assumes for one. */
export function Kit({ club, number, size = 40, bake, className }: { club: string; number?: number | null; size?: number | string; bake?: 64 | 112 | 208 | 416; className?: string }) {
  const kit = clubIdentity(club);
  const clip = useId();
  const image = useShirt3d(club, number, size, bake);

  // The 3D shirt, drawn once per club and number (lib/shirt-avatars.ts), in the same box as the SVG it replaces.
  if (image) {
    return (
      // eslint-disable-next-line @next/next/no-img-element -- a locally drawn blob, not a remote image to optimise
      <img src={image} alt="" aria-hidden="true" draggable={false} decoding="async" className={cn("shrink-0", className)} style={{ width: size, height: size }} />
    );
  }
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} className={cn("shrink-0", className)} aria-hidden="true">
      <defs>
        <clipPath id={clip}>
          <path d={SHIRT} />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clip})`}>
        <rect width={64} height={64} fill={kit.base} />
        <Pattern kit={kit} />
        {/* A quiet fold on the left panel gives the cloth some depth without a gradient. */}
        <path d="M14 24 L14 60 L20 60 L20 26 Z" fill="#000" opacity={0.12} />
      </g>
      <path d="M24 6 Q28 12 32 12 Q36 12 40 6" fill="none" stroke={kit.trim} strokeWidth={2.4} strokeLinecap="round" />
      <path d="M4.6 22.8 L10.8 26.6 M59.4 22.8 L53.2 26.6" stroke={kit.trim} strokeWidth={2.4} strokeLinecap="round" />
      {number != null && (typeof size === "string" || size >= 24) ? (
        <text
          x={32}
          y={46}
          textAnchor="middle"
          fontSize={number >= 10 ? 19 : 21}
          fontWeight={600}
          fill={kit.number}
          style={{ fontFamily: "var(--font-display-face)", letterSpacing: "-0.04em" }}
        >
          {number}
        </text>
      ) : null}
    </svg>
  );
}

/**
 * The shirt from behind: the player's name across the shoulders and their number, like the back of a replica.
 * Scales to its container's width (height follows the square viewBox). Decorative: name it beside or around it.
 * Name and number use the homepage faces when they're loaded, the app's display face otherwise.
 */
/** WCAG relative luminance of a #rrggbb colour. */
function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const lin = (v: number) => {
    const x = v / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}
function contrast(a: string, b: string): number {
  const [lo, hi] = [luminance(a), luminance(b)].sort((x, y) => x - y) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
/** Lettering that reads on the body (3:1, large text): the club's number colour, else its trim, else white or ink. */
export function letteringOn(kit: ClubIdentity): string {
  const options = [kit.number, kit.trim, "#ffffff", "#141b2d"];
  return options.find((c) => /^#[0-9a-f]{6}$/i.test(c) && contrast(c, kit.base) >= 3) ?? "#141b2d";
}

export function ShirtBack({ club, name, number, className }: { club: string; name: string; number?: number | null; className?: string }) {
  const kit = clubIdentity(club);
  const ink = letteringOn(kit);
  const clip = useId();
  // Fit the name across the back (about 30 of the 64 units) at the condensed width.
  const nameSize = Math.min(5.6, 30 / Math.max(name.length * 0.5, 1));
  return (
    <svg viewBox="0 0 64 64" width="100%" className={cn("block", className)} aria-hidden="true">
      <defs>
        <clipPath id={clip}>
          <path d={SHIRT} />
        </clipPath>
        <linearGradient id={`${clip}-fold`} x1="0" x2="1">
          <stop offset="0" stopColor="#000" stopOpacity="0.2" />
          <stop offset="0.35" stopColor="#000" stopOpacity="0" />
          <stop offset="0.7" stopColor="#fff" stopOpacity="0.06" />
          <stop offset="1" stopColor="#000" stopOpacity="0.22" />
        </linearGradient>
      </defs>
      <g clipPath={`url(#${clip})`}>
        <rect width={64} height={64} fill={kit.base} />
        <Pattern kit={kit} />
        <rect width={64} height={64} fill={`url(#${clip}-fold)`} />
      </g>
      <path d="M25 6.6 Q32 9.4 39 6.6" fill="none" stroke={kit.trim} strokeWidth={2} strokeLinecap="round" />
      <text
        x={32}
        y={22}
        textAnchor="middle"
        fontSize={nameSize}
        fontWeight={600}
        fill={ink}
        stroke={kit.base}
        strokeWidth={0.9}
        paintOrder="stroke"
        style={{ fontFamily: "var(--font-home-kit, var(--font-text))", fontStretch: "62%", letterSpacing: "0.06em", textTransform: "uppercase" }}
      >
        {name}
      </text>
      {number != null ? (
        <text
          x={32}
          y={49}
          textAnchor="middle"
          fontSize={number >= 10 ? 24 : 26}
          fontWeight={800}
          fill={ink}
          stroke={kit.base}
          strokeWidth={1.4}
          paintOrder="stroke"
          style={{ fontFamily: "var(--font-home-fig, var(--font-display-face))" }}
        >
          {number}
        </text>
      ) : null}
    </svg>
  );
}

/** The club as a small roundel in its colours (two halves), with its code when there's room. */
export function ClubMark({ club, size = 16, className, ring = true }: { club: string; size?: number; className?: string; ring?: boolean }) {
  const kit = clubIdentity(club);
  const showCode = size >= 28;
  const other = kit.pattern === "solid" ? kit.trim : kit.second;
  const clip = useId();
  return (
    <span title={club} className={cn("inline-flex shrink-0 rounded-full", ring && "ring-2 ring-[var(--kit-ring)]", className)} style={{ width: size, height: size }}>
      <svg viewBox="0 0 32 32" width={size} height={size} aria-hidden="true">
        <defs>
          <clipPath id={clip}>
            <circle cx={16} cy={16} r={16} />
          </clipPath>
        </defs>
        <g clipPath={`url(#${clip})`}>
          <rect width={32} height={32} fill={kit.base} />
          <polygon points="32,0 32,32 0,32" fill={other} />
        </g>
        {showCode ? (
          <text x={16} y={20} textAnchor="middle" fontSize={9.5} fontWeight={600} fill={kit.number} style={{ fontFamily: "var(--font-display-face)" }}>
            {kit.code}
          </text>
        ) : null}
      </svg>
    </span>
  );
}

/**
 * A player's face in the product: their shirt on a tile, with the club roundel in the corner.
 * Used wherever a player appears in a list, a card or a header.
 */
export function PlayerAvatar({ id, size = 36, className, mark = true }: { id: string; size?: number; className?: string; mark?: boolean }) {
  const p = playerIdentity(id);
  const shirt = Math.round(size * 0.86);
  // A 3D shirt carries its own depth and colour, so it stands without the tile. Decided from WebGL support rather than
  // from the image arriving, so the tile doesn't vanish under a shirt that is also changing; without WebGL the flat
  // shirt keeps its tile. (Server render and hydration keep the tile, as the server can't know.)
  const solid = useSyncExternalStore(subscribeSupport, shirts3dSupported, () => false);
  if (!p) return <span className={cn("inline-block shrink-0 rounded-xl bg-kit-tile", className)} style={{ width: size, height: size }} aria-hidden="true" />;
  const markSize = Math.max(10, Math.round(size * 0.36));
  return (
    <span
      className={cn("kit-tile relative inline-flex shrink-0 items-end justify-center rounded-[28%]", !solid && "bg-kit-tile", className)}
      style={{ width: size, height: size, backgroundColor: solid ? undefined : (clubTile(p.club) ?? undefined) }}
      aria-hidden="true"
    >
      <Kit club={p.club} number={p.number} size={shirt} className="kit-shirt -mb-[2%]" />
      {mark ? <ClubMark club={p.club} size={markSize} className="absolute -right-[8%] -bottom-[8%]" /> : null}
    </span>
  );
}
