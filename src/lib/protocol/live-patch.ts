// Live round updates as small patches instead of refetches. The oracle keeps the last view it sent,
// diffs the new one against it and pushes only what changed; the app applies the patch to its copy.
// `seq` chains the patches: a patch applies only to the view it was made from (`from`), anything
// else (a missed message, a reconnect) makes the app fetch the whole view once.
//
// Scores are keyed by player and re-sorted on apply (so their order costs nothing on the wire);
// events are keyed by id, newest first; every other field is sent whole when it changes.
import type { LiveScoreView, MatchEventView } from "./types";

export interface PatchableView {
  seq: number;
  scores: LiveScoreView[];
  events: MatchEventView[];
  [key: string]: unknown;
}

export interface ViewPatch {
  from: number;
  seq: number;
  /** Fields replaced whole, and fields gone. */
  set?: Record<string, unknown>;
  unset?: string[];
  scores?: { upsert?: LiveScoreView[]; remove?: string[] };
  /** New events (newest first) and retracted ids (a goal ruled out by VAR, say). */
  events?: { add?: MatchEventView[]; remove?: string[] };
}

export const EVENTS_KEPT = 80;

/** Scores best first; ties by player id, so the oracle and the app always agree on the order. */
export function compareScores(a: LiveScoreView, b: LiveScoreView): number {
  return b.points - a.points || (a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0);
}

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

export function diffView(prev: PatchableView, next: PatchableView): ViewPatch | null {
  const p: ViewPatch = { from: prev.seq, seq: next.seq };
  let changed = false;
  for (const k of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    if (k === "seq" || k === "scores" || k === "events") continue;
    if (same(prev[k], next[k])) continue;
    if (next[k] === undefined) (p.unset ??= []).push(k);
    else (p.set ??= {})[k] = next[k];
    changed = true;
  }
  const before = new Map(prev.scores.map((s) => [s.playerId, s]));
  const upsert = next.scores.filter((s) => !same(before.get(s.playerId), s));
  const keep = new Set(next.scores.map((s) => s.playerId));
  const remove = prev.scores.filter((s) => !keep.has(s.playerId)).map((s) => s.playerId);
  if (upsert.length || remove.length) {
    p.scores = { ...(upsert.length ? { upsert } : {}), ...(remove.length ? { remove } : {}) };
    changed = true;
  }
  const had = new Map(prev.events.map((e) => [e.id, e]));
  const add = next.events.filter((e) => !had.has(e.id));
  const now = new Set(next.events.map((e) => e.id));
  const gone = prev.events.filter((e) => !now.has(e.id)).map((e) => e.id);
  if (add.length || gone.length) {
    p.events = { ...(add.length ? { add } : {}), ...(gone.length ? { remove: gone } : {}) };
    changed = true;
  }
  return changed ? p : null;
}

/** Apply a patch made from `view`. Returns null if it was made from a different view (fetch again). */
export function applyView<V extends PatchableView>(view: V, patch: ViewPatch): V | null {
  if (patch.from !== view.seq) return null;
  const out = { ...view, ...(patch.set ?? {}), seq: patch.seq } as V;
  for (const k of patch.unset ?? []) delete (out as Record<string, unknown>)[k];
  if (patch.scores) {
    const m = new Map(view.scores.map((s) => [s.playerId, s]));
    for (const id of patch.scores.remove ?? []) m.delete(id);
    for (const s of patch.scores.upsert ?? []) m.set(s.playerId, s);
    out.scores = [...m.values()].sort(compareScores);
  }
  if (patch.events) {
    const gone = new Set(patch.events.remove ?? []);
    // New events are newer than everything held, and both lists are newest first.
    out.events = [...(patch.events.add ?? []), ...view.events.filter((e) => !gone.has(e.id))].slice(0, EVENTS_KEPT);
  }
  return out;
}
