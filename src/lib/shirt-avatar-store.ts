/*
 * Which 3D shirt avatars exist yet (8 Dec). <Kit> asks for its shirt here and shows its SVG until the image arrives.
 * Shirts are drawn in idle time, a few per idle period, by one shared renderer (shirt-avatars.ts, loaded on first
 * request), so a page full of avatars never blocks scrolling or input. Without WebGL nothing is drawn and every
 * shirt stays an SVG.
 */
import type { ClubIdentity } from "@/lib/identity/clubs";
import type { ShirtBaker } from "@/lib/shirt-avatars";

type Job = { key: string; kit: ClubIdentity; number: number | null; px: number };

const images = new Map<string, string>();
const listeners = new Set<() => void>();
const queue: Job[] = [];
const asked = new Set<string>();
let baker: Promise<ShirtBaker | null> | null = null;
let scheduled = false;
let notifyQueued = false;

/** Rendered pixel size for a CSS size: about 2.4x, in three steps so one image serves a range of sizes. */
export function shirtPx(size: number | string): number {
  const css = typeof size === "number" ? size : 40;
  return css <= 24 ? 64 : css <= 48 ? 112 : css <= 104 ? 208 : 416;
}

export function shirtKey(club: string, number: number | null, px: number): string {
  return `${club}|${number ?? ""}|${px}`;
}

export function subscribeShirts(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function shirtImage(key: string): string | undefined {
  return images.get(key);
}

function notify() {
  if (notifyQueued) return;
  notifyQueued = true;
  requestAnimationFrame(() => {
    notifyQueued = false;
    for (const fn of listeners) fn();
  });
}

function loadBaker(): Promise<ShirtBaker | null> {
  baker ??= (async () => {
    try {
      const figures = getComputedStyle(document.body).getPropertyValue("--font-display-face").trim() || "sans-serif";
      await document.fonts.load(`600 20px ${figures}`).catch(() => null);
      const { createShirtBaker } = await import("@/lib/shirt-avatars");
      const b = createShirtBaker(figures);
      await b.ready;
      return b;
    } catch {
      return null; // No WebGL: the SVGs stay.
    }
  })();
  return baker;
}

const idle = (fn: (deadline?: IdleDeadline) => void) =>
  typeof window.requestIdleCallback === "function" ? window.requestIdleCallback(fn, { timeout: 1500 }) : window.setTimeout(fn, 120);

function schedule() {
  if (scheduled) return;
  scheduled = true;
  idle(async (deadline) => {
    const b = await loadBaker();
    if (!b) {
      queue.length = 0;
      scheduled = false;
      return;
    }
    // A few shirts per idle period: each draw is about a millisecond; the PNG encode happens off the main thread.
    const until = performance.now() + Math.max(4, Math.min(deadline?.timeRemaining() ?? 8, 12));
    const pending: Promise<void>[] = [];
    while (queue.length && performance.now() < until) {
      const job = queue.shift()!;
      pending.push(
        b.bake(job.kit, job.number, job.px).then((blob) => {
          if (blob) {
            images.set(job.key, URL.createObjectURL(blob));
            notify();
          }
        })
      );
    }
    await Promise.all(pending);
    scheduled = false;
    if (queue.length) schedule();
  });
}

let supported: boolean | undefined;
/**
 * Whether 3D shirts will arrive here, decided once with a throwaway WebGL context. Avatars use it to drop their tile
 * up front, so the only change when a 3D shirt lands is the shirt itself.
 */
export function shirts3dSupported(): boolean {
  if (supported === undefined) {
    try {
      const gl = document.createElement("canvas").getContext("webgl2");
      supported = Boolean(gl);
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {
      supported = false;
    }
  }
  return supported;
}
const never = () => () => {};
export const subscribeSupport = never;

/** Ask for a shirt; it's drawn once per club, number and size step, then shared by every avatar that shows it. */
export function requestShirt(key: string, kit: ClubIdentity, number: number | null, px: number) {
  if (asked.has(key)) return;
  asked.add(key);
  queue.push({ key, kit, number, px });
  schedule();
}
