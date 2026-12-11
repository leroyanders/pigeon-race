import type { RaceEvent, ResultRow, RingReplacedEvent, TimerEvent } from "../protocol.js";

export interface RaceInput {
  race: RaceEvent;
  /** All known events of every timer, in any order. The core sorts and filters itself. */
  timerEvents: TimerEvent[];
  /** All known ring replacements, in any order. */
  ringReplacements: RingReplacedEvent[];
}

export type ExclusionReason =
  | "no_arrival" // no arrival after release mapped to this entry
  | "time_unverified" // first post-release arrival lies in a clock segment with no clock_check
  | "release_order_unknown" // cannot tell whether an unverified arrival was before or after release
  | "no_distance" // loft_id of the entry missing in distances_m
  | "ambiguous_ring"; // ring chain links this entry to another entry

export interface Exclusion {
  ring: string;
  reason: ExclusionReason;
  detail?: string;
}

export interface RaceReport {
  results: ResultRow[];
  excluded: Exclusion[];
  /** Data-quality notes for the judge: seq gaps, unknown rings seen at timers, conflicting clock checks. */
  warnings: string[];
}

export type ComputeRace = (input: RaceInput) => RaceReport;
