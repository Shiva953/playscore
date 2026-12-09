// The oracle's view of real football, independent of where it comes from (ESPN live, or a recorded
// replay for tests and local runs). Everything here is plain JSON: it is saved in state.json.
import type { CompetitionCode, EventCode, StatLine, WindowKind } from "@score/core";

/** pre: not started · live: in play · ht: half time · ft: finished · pst: postponed · off: abandoned/cancelled. */
export type FixtureState = "pre" | "live" | "ht" | "ft" | "pst" | "off";

export const DONE: readonly FixtureState[] = ["ft", "pst", "off"];

export interface Fixture {
  /** Provider-scoped id, e.g. "espn:401915367". */
  id: string;
  comp: CompetitionCode;
  /** Kickoff, ms. */
  kickoff: number;
  homeId: string;
  awayId: string;
  homeName: string;
  awayName: string;
  state: FixtureState;
  /** Match minute: −1 before kickoff, 0–90 in play (stoppage and extra time count as 90), 90 at full time. */
  minute: number;
  score: [number, number];
  /** When ft was first seen (ms): the freeze counts from the last of these. */
  endedAt?: number;
  /** What the scoreboard shows: when it changes, the match data is fetched again. */
  sig: string;
}

/** One line in the live feed: a timed event from the provider, or a counted stat that went up. */
export interface Incident {
  /** Stable across polls: the same event always gets the same id, so it is applied once. */
  id: string;
  fixture: string;
  code: EventCode | "kickoff" | "fulltime";
  minute: number;
  /** Registry player id, or null (team events, or a player we don't list). */
  player: string | null;
  teamId: string;
}

export interface MatchData {
  fixture: Fixture;
  /** Registry player → this match's stat line (only players who were in the squad). */
  lines: Record<string, StatLine>;
  /** Registry players in the matchday squad (starters and substitutes). */
  squad: string[];
  /** Timed events, in match order. */
  incidents: Incident[];
}

/** One matchday window: the fixtures that count for one round. */
export interface WindowPlan {
  kind: WindowKind;
  /** Block the window covers (ms): Fri→Tue for a weekend, Tue→Fri midweek; synthetic for replays. */
  start: number;
  end: number;
  fixtures: Fixture[];
}

/** Where match data comes from. */
export interface Source {
  name: "espn" | "replay";
  /** Clock mode the app shows ("demo" for compressed replays). */
  clock: "calendar" | "demo";
  /** How long after the last full time the stats are final (ms). */
  freezeMs: number;
  /** The first window starting at or after `after` with fixtures that count, or null if none is known yet. */
  nextWindow(after: number): Promise<WindowPlan | null>;
  /** Fixture states now (cheap: one scoreboard per competition and day). */
  refresh(fixtures: readonly Fixture[]): Promise<Fixture[]>;
  /** Full match data for one fixture. */
  match(f: Fixture): Promise<MatchData>;
}
