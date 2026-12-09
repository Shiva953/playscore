/* eslint-disable @typescript-eslint/no-explicit-any -- recorded ESPN JSON */
// Replays recorded real matches (scripts/record-espn.ts) on a compressed clock, through the same ESPN
// parser: for local runs (`bun run stack`) and the app e2e, which can't wait for a real weekend.
// Each window replays one recording; its matches kick off in three slots after the open phase.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CompetitionCode } from "@score/core";
import { parseEvent, parseSummary } from "./espn";
import type { Fixture, MatchData, Source, WindowPlan } from "./types";

interface Recording {
  name: string;
  matches: { comp: CompetitionCode; event: any; summary: any }[];
}

// Works under Bun and Node (vitest): import.meta.dir is Bun-only.
const DIR = join(dirname(fileURLToPath(import.meta.url)), "replay");

export function loadRecording(name: string): Recording {
  return JSON.parse(readFileSync(join(DIR, `${name}.json`), "utf8")) as Recording;
}

/** A recorded summary as it would have looked at `minute` (events so far, stats pro rata). */
export function sliceSummary(summary: any, minute: number, done: boolean): any {
  const cut = done ? Infinity : minute * 60;
  const share = done ? 1 : Math.max(0, Math.min(1, minute / 90));
  return {
    header: { competitions: [{ status: done ? { type: { name: "STATUS_FULL_TIME", state: "post", completed: true } } : minute < 0 ? { type: { name: "STATUS_SCHEDULED", state: "pre" } } : { type: { name: "STATUS_SECOND_HALF", state: "in" }, clock: minute * 60 } }] },
    keyEvents: minute < 0 ? [] : (summary.keyEvents ?? []).filter((k: any) => Number(k?.clock?.value ?? 0) <= cut),
    rosters: (summary.rosters ?? []).map((r: any) => ({
      ...r,
      roster: (r.roster ?? []).map((p: any) => ({ ...p, stats: (p.stats ?? []).map((s: any) => ({ ...s, value: Math.floor(Number(s.value) * share) })) })),
    })),
  };
}

export function replaySource(opts: { recordings: string[]; openMs: number; matchMs: number; slotGapMs: number; freezeMs: number; now?: () => number }): Source {
  const now = opts.now ?? Date.now;
  const recs = opts.recordings.map(loadRecording);
  /** Window plans by `after`, so re-planning the same round gives the same fixtures. */
  const plans = new Map<number, { plan: WindowPlan; rec: Recording; byId: Map<string, { comp: CompetitionCode; summary: any }> }>();
  let made = 0;

  /** The recording behind a fixture id (`replay:<tag>:<event>`), also after a restart. */
  const findSrc = (id: string): { comp: CompetitionCode; summary: any } | undefined => {
    for (const p of plans.values()) {
      const hit = p.byId.get(id);
      if (hit) return hit;
    }
    const event = id.split(":")[2];
    for (const r of recs) for (const m of r.matches) if (String(m.event?.id) === event) return { comp: m.comp, summary: m.summary };
    return undefined;
  };
  const minuteAt = (f: Fixture, t: number) => (t < f.kickoff ? -1 : Math.min(90, Math.floor(((t - f.kickoff) / opts.matchMs) * 90)));
  const advance = (f: Fixture, t: number): Fixture => {
    const m = minuteAt(f, t);
    const state = m < 0 ? "pre" : m >= 90 ? "ft" : "live";
    const src = findSrc(f.id);
    const sliced = src ? sliceSummary(src.summary, m, state === "ft") : null;
    const goals = (side: string) => (sliced?.keyEvents ?? []).filter((k: any) => (String(k.type?.type).startsWith("goal") || k.type?.type === "penalty---scored" || k.type?.type === "own-goal") && String(k.team?.id) === side).length;
    const score: [number, number] = [goals(f.homeId), goals(f.awayId)];
    return { ...f, state, minute: state === "ft" ? 90 : m, score, sig: `${state}|${m}|${score.join("-")}`, endedAt: f.endedAt ?? (state === "ft" ? f.kickoff + opts.matchMs : undefined) };
  };

  return {
    name: "replay",
    clock: "demo",
    freezeMs: opts.freezeMs,
    async nextWindow(after) {
      const hit = plans.get(after);
      if (hit) return { ...hit.plan, fixtures: hit.plan.fixtures.map((f) => advance(f, now())) };
      const rec = recs[made++ % recs.length]!;
      const base = Math.max(after, now()) + opts.openMs;
      const tag = (base / 1000).toFixed(0);
      const byId = new Map<string, { comp: CompetitionCode; summary: any }>();
      const fixtures = rec.matches
        .map((m, i) => {
          const f = parseEvent(m.event, m.comp);
          if (!f) return null;
          const id = `replay:${tag}:${f.id.replace(/^espn:/, "")}`;
          byId.set(id, { comp: m.comp, summary: m.summary });
          const out: Fixture = { ...f, id, kickoff: base + (i % 3) * opts.slotGapMs, state: "pre", minute: -1, score: [0, 0], sig: "pre" };
          return out;
        })
        .filter((f): f is Fixture => !!f)
        .sort((a, b) => a.kickoff - b.kickoff || a.id.localeCompare(b.id));
      const plan: WindowPlan = { kind: fixtures.some((f) => f.comp === "UCL") ? "ucl" : "league", start: base - opts.openMs, end: base + 2 * opts.slotGapMs + opts.matchMs, fixtures };
      plans.set(after, { plan, rec, byId });
      return plan;
    },
    async refresh(fixtures) {
      const t = now();
      return fixtures.map((f) => advance(f, t));
    },
    async match(f): Promise<MatchData> {
      const src = findSrc(f.id);
      if (!src) throw new Error(`replay: unknown fixture ${f.id}`);
      const cur = advance(f, now());
      return parseSummary(sliceSummary(src.summary, cur.minute, cur.state === "ft"), cur);
    },
  };
}
