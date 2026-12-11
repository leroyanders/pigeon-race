// Scenario generator: builds one race from a seeded ground truth (true flight times), turns it into
// the events real timers would send (with clock faults), then mangles delivery (bursts, shuffles,
// duplicates, late ring replacements). Expected results come from the ground truth only.
// Never import src/core here: the e2e check must compare two independent implementations.
import type { Event, ResultRow, RaceEvent, TimerEvent, RingReplacedEvent } from "../protocol.js";
import { Rng } from "./rng.js";

export type FaultCode = "a" | "b" | "c" | "d" | "e" | "f" | "g" | "h";

export const FAULT_DESCRIPTIONS: Record<FaultCode, string> = {
  a: "pre-release arrival",
  b: "repeat arrivals",
  c: "ring not entered",
  d: "power outage with clock_check",
  e: "power outage without clock_check (bird excluded)",
  f: "two outages on one timer",
  g: "ring replacement sent late",
  h: "lost bird",
};

export interface GenerateOptions {
  seed: number;
  raceId: string;
  releaseAt: Date;
  /** Force these faults on (others still chosen randomly). */
  forceFaults?: FaultCode[];
  /** Probability that an event is duplicated later in the send order. Default 0.15. */
  duplicateRate?: number;
}

export interface TimelineEntry {
  seq: number;
  trueMs: number;
  /** Index of the clock segment (0 = before first power_on). */
  segment: number;
  verified: boolean;
  event: TimerEvent;
}

export interface Scenario {
  /** In SEND order, faults applied. */
  events: Event[];
  expected: ResultRow[];
  notes: string[];
  faults: FaultCode[];
  truth: {
    releaseMs: number;
    timers: Record<string, TimelineEntry[]>;
    /** Entry rings excluded because their first post-release arrival has no verified time. */
    excluded: string[];
    /** Entry rings that never arrive after release. */
    lost: string[];
    sendModes: Record<string, "stream" | "burst">;
  };
}

const EPOCH_RESET_MS = Date.parse("2000-01-01T00:00:00Z");
const SEC = 1000;
const MIN = 60 * SEC;
const ALL_FAULTS: FaultCode[] = ["a", "b", "c", "d", "e", "f", "g", "h"];

export function iso(ms: number): string {
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

/** Expected speed, per DECISIONS §6 (round half away from zero; all values here are positive). */
export function speedMPerMin(distanceM: number, flightMs: number): number {
  return Math.round((distanceM * 6_000_000) / flightMs) / 100;
}

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Random whole second strictly inside (lo, hi); null if there is no such second. */
function secondBetween(rng: Rng, lo: number, hi: number, maxSpanMs = 30 * MIN): number | null {
  const first = Math.floor(lo / SEC) + 1;
  const last = Math.ceil(hi / SEC) - 1;
  if (last < first) return null;
  const capped = Math.min(last, first + Math.floor(maxSpanMs / SEC));
  return rng.int(first, capped) * SEC;
}

interface Bird {
  ring: string; // entry ring
  loft: number;
  lost: boolean;
  /** Ring(s) the timer records for this bird (replacement chain), or just [ring]. */
  recordedRings: string[];
  firstMs: number;
}

interface RawTimerEvent {
  trueMs: number;
  order: number;
  kind: "arrival" | "power_on" | "clock_check";
  ring?: string;
}

interface Timer {
  id: string;
  loft: number;
  raw: RawTimerEvent[];
}

export function generateRace(opts: GenerateOptions): Scenario {
  const rng = new Rng(hashString(`${opts.seed}|${opts.raceId}`));
  const R = Math.floor(opts.releaseAt.getTime() / SEC) * SEC;
  const raceId = opts.raceId;
  const notes: string[] = [];
  let order = 0;

  // ---- choose faults ------------------------------------------------------------------
  const faults = new Set<FaultCode>(opts.forceFaults ?? []);
  for (const f of ALL_FAULTS) if (rng.chance(0.5)) faults.add(f);
  while (faults.size < 3) faults.add(rng.pick(ALL_FAULTS));

  // ---- lofts, timers, birds -----------------------------------------------------------
  const nLofts = rng.int(3, 6);
  const distances: number[] = [];
  const timersByLoft: Timer[][] = [];
  const birds: Bird[] = [];
  let ringNo = 0;
  const pad = (n: number) => String(n).padStart(3, "0");

  for (let l = 0; l < nLofts; l++) {
    distances.push(rng.int(30_000, 400_000));
    const nTimers = rng.chance(0.3) ? 2 : 1;
    timersByLoft.push([]);
    for (let t = 0; t < nTimers; t++) {
      timersByLoft[l]!.push({ id: `${raceId}-L${l + 1}-T${t + 1}`, loft: l, raw: [] });
    }
    const nBirds = rng.int(2, 4);
    for (let b = 0; b < nBirds; b++) {
      const ring = `R-${raceId}-${pad(++ringNo)}`;
      const speed = 900 + rng.next() * 800; // m/min
      const flightSec = Math.max(1, Math.round((distances[l]! / speed) * 60));
      birds.push({ ring, loft: l, lost: false, recordedRings: [ring], firstMs: R + flightSec * SEC });
    }
  }
  // Fault e needs a loft with a single timer (so seq order alone decides which arrival is first).
  if (faults.has("e") && !timersByLoft.some((ts) => ts.length === 1)) timersByLoft[0]!.splice(1);
  const timers = timersByLoft.flat();
  const ringOwner = new Map<string, Bird>();
  for (const b of birds) ringOwner.set(b.ring, b);

  const addArrival = (t: Timer, trueMs: number, ring: string) =>
    t.raw.push({ trueMs, order: order++, kind: "arrival", ring });
  const loftTimer = (loft: number) => rng.pick(timersByLoft[loft]!);

  // h: lost bird (never arrives after release)
  if (faults.has("h")) {
    const b = rng.pick(birds);
    b.lost = true;
    notes.push(`h: ${b.ring} is lost and never arrives`);
  }

  // g: ring replacement, sent late
  const replacements: RingReplacedEvent[] = [];
  if (faults.has("g")) {
    const candidates = birds.filter((b) => !b.lost);
    const b = rng.pick(candidates.length ? candidates : birds);
    if (rng.chance(0.4)) {
      const mid = `${b.ring}-M`;
      const nu = `${b.ring}-N`;
      b.recordedRings = [mid, nu];
      replacements.push({ type: "ring_replaced", old_ring: b.ring, new_ring: mid });
      replacements.push({ type: "ring_replaced", old_ring: mid, new_ring: nu });
      notes.push(`g: ${b.ring} re-ringed twice (${b.ring} -> ${mid} -> ${nu}); timer records ${mid}/${nu}, replacements sent last`);
    } else {
      const nu = `${b.ring}-N`;
      b.recordedRings = [nu];
      replacements.push({ type: "ring_replaced", old_ring: b.ring, new_ring: nu });
      notes.push(`g: ${b.ring} re-ringed to ${nu}; timer records ${nu}, replacement sent last`);
    }
  }
  const recRing = (b: Bird) => rng.pick(b.recordedRings);

  // first arrivals
  for (const b of birds) {
    if (!b.lost) addArrival(loftTimer(b.loft), b.firstMs, b.recordedRings[0]!);
  }

  // a: pre-release arrivals (bird sat in the loft before basketing)
  if (faults.has("a")) {
    const n = rng.int(1, 3);
    for (let i = 0; i < n; i++) {
      const b = rng.pick(birds);
      const t = loftTimer(b.loft);
      const ms = R - rng.int(1, 180) * MIN;
      addArrival(t, ms, recRing(b));
      notes.push(`a: ${b.ring} recorded by ${t.id} ${Math.round((R - ms) / MIN)} min before release`);
    }
  }

  // b: repeat arrivals after the first one
  if (faults.has("b")) {
    const arrived = birds.filter((b) => !b.lost);
    const n = Math.min(arrived.length, rng.int(1, 3));
    for (const b of rng.shuffle(arrived).slice(0, n)) {
      const reps = rng.int(1, 2);
      for (let i = 0; i < reps; i++) {
        addArrival(loftTimer(b.loft), b.firstMs + rng.int(1, 90) * MIN, recRing(b));
      }
      notes.push(`b: ${b.ring} recorded ${reps} more time(s) after its first arrival`);
    }
  }

  // c: rings not entered in the race
  const maxFirst = Math.max(...birds.map((b) => b.firstMs));
  if (faults.has("c")) {
    const n = rng.int(1, 3);
    for (let i = 0; i < n; i++) {
      const t = rng.pick(timers);
      const ring = `X-${raceId}-${pad(i + 1)}`;
      addArrival(t, rng.int((R + 10 * MIN) / SEC, (maxFirst + 30 * MIN) / SEC) * SEC, ring);
      notes.push(`c: unknown ring ${ring} recorded by ${t.id}`);
    }
  }

  // ---- clock faults (at most one per timer) -----------------------------------------------
  const used = new Set<string>();
  const postReleaseArrivals = (t: Timer) =>
    t.raw.filter((e) => e.kind === "arrival" && e.trueMs > R).map((e) => e.trueMs).sort((x, y) => x - y);
  const lastEventBefore = (t: Timer, ms: number) =>
    Math.max(R, ...t.raw.filter((e) => e.trueMs < ms).map((e) => e.trueMs));
  const addClock = (t: Timer, kind: "power_on" | "clock_check", ms: number) =>
    t.raw.push({ trueMs: ms, order: order++, kind });

  // e: outage with no clock_check; birds whose first arrival falls after it are excluded.
  if (faults.has("e")) {
    const options = timers.filter(
      (t) => timersByLoft[t.loft]!.length === 1 && birds.some((b) => b.loft === t.loft && !b.lost),
    );
    if (options.length) {
      const t = rng.pick(options);
      const firsts = birds
        .filter((b) => b.loft === t.loft && !b.lost)
        .map((b) => b.firstMs)
        .sort((x, y) => x - y);
      // try a random bird; fall back to the first bird (always far from release)
      const j0 = rng.int(0, firsts.length - 1);
      let T: number | null = null;
      for (const j of [j0, 0]) {
        // strictly after release and after the previous bird's first arrival, at most 20 min before this one
        const lo = Math.max(j === 0 ? R : firsts[j - 1]!, firsts[j]! - 20 * MIN);
        T = secondBetween(rng, lo, firsts[j]!);
        if (T !== null) break;
      }
      if (T !== null) {
        addClock(t, "power_on", T);
        used.add(t.id);
        notes.push(`e: ${t.id} power outage ${iso(T)} with no clock_check ever; later first arrivals are unverified`);
      }
    }
  }

  // d: outage with clock_check, at least one arrival between power_on and the check
  if (faults.has("d")) {
    const options = timers.filter((t) => !used.has(t.id) && postReleaseArrivals(t).length > 0);
    if (options.length) {
      const t = rng.pick(options);
      const arr = postReleaseArrivals(t);
      const a = rng.pick(arr);
      let T = secondBetween(rng, lastEventBefore(t, a), a, 20 * MIN);
      let target = a;
      if (T === null) {
        target = arr[0]!;
        T = secondBetween(rng, lastEventBefore(t, target), target, 20 * MIN)!;
      }
      const C = target + rng.int(1, 45 * 60) * SEC;
      addClock(t, "power_on", T);
      addClock(t, "clock_check", C);
      used.add(t.id);
      notes.push(`d: ${t.id} power outage at ${iso(T)} (clock reset to 2000-01-01), clock_check at ${iso(C)} after some arrivals`);
    }
  }

  // f: two outages on one timer, each with its own clock_check
  if (faults.has("f")) {
    const options = timers.filter((t) => {
      const arr = postReleaseArrivals(t);
      return !used.has(t.id) && arr.length >= 2 && arr[arr.length - 1]! - arr[0]! >= 4 * SEC;
    });
    if (options.length) {
      const t = rng.pick(options);
      const arr = postReleaseArrivals(t);
      const a0 = arr[0]!;
      const aN = arr[arr.length - 1]!;
      const T1 = secondBetween(rng, R, a0, 20 * MIN)!;
      const x = rng.int(a0 / SEC + 1, aN / SEC - 2) * SEC;
      const C1 = x;
      const T2 = rng.int(C1 / SEC + 1, aN / SEC - 1) * SEC;
      const C2 = aN + rng.int(1, 30 * 60) * SEC;
      addClock(t, "power_on", T1);
      addClock(t, "clock_check", C1);
      addClock(t, "power_on", T2);
      addClock(t, "clock_check", C2);
      used.add(t.id);
      notes.push(`f: ${t.id} two outages (${iso(T1)}, ${iso(T2)}), each followed by a clock_check`);
    }
  }

  // ---- per-timer timeline: seq in true-time order, clocks, segments ------------------------
  const timeline: Record<string, TimelineEntry[]> = {};
  for (const t of timers) {
    const sorted = [...t.raw].sort((x, y) => x.trueMs - y.trueMs || x.order - y.order);
    let segment = 0;
    let segStart: number | null = null;
    const entries: TimelineEntry[] = [];
    const checked = new Set<number>([0]);
    sorted.forEach((e, i) => {
      if (e.kind === "power_on") {
        segment++;
        segStart = e.trueMs;
      }
      const clock = segStart === null ? e.trueMs : EPOCH_RESET_MS + (e.trueMs - segStart);
      const seq = i + 1;
      let event: TimerEvent;
      if (e.kind === "arrival") {
        event = { type: "arrival", timer_id: t.id, seq, race_id: raceId, ring: e.ring!, clock: iso(clock) };
      } else if (e.kind === "power_on") {
        event = { type: "power_on", timer_id: t.id, seq, clock: iso(clock) };
      } else {
        checked.add(segment);
        event = { type: "clock_check", timer_id: t.id, seq, clock: iso(clock), true_time: iso(e.trueMs) };
      }
      entries.push({ seq, trueMs: e.trueMs, segment, verified: false, event });
    });
    for (const en of entries) en.verified = checked.has(en.segment);
    timeline[t.id] = entries;
  }

  // ---- expected results from ground truth ---------------------------------------------------
  const ringToEntry = new Map<string, string>();
  for (const b of birds) for (const r of [b.ring, ...b.recordedRings]) ringToEntry.set(r, b.ring);
  const first = new Map<string, TimelineEntry>();
  for (const entries of Object.values(timeline)) {
    for (const en of entries) {
      if (en.event.type !== "arrival" || en.trueMs <= R) continue;
      const entry = ringToEntry.get(en.event.ring);
      if (!entry) continue;
      const cur = first.get(entry);
      if (!cur || en.trueMs < cur.trueMs) first.set(entry, en);
    }
  }
  const expected: ResultRow[] = [];
  const excluded: string[] = [];
  const lost: string[] = [];
  for (const b of birds) {
    const f = first.get(b.ring);
    if (!f) {
      lost.push(b.ring);
      continue;
    }
    if (!f.verified) {
      excluded.push(b.ring);
      continue;
    }
    expected.push({ ring: b.ring, speed_m_per_min: speedMPerMin(distances[b.loft]!, f.trueMs - R) });
  }
  expected.sort((x, y) =>
    y.speed_m_per_min - x.speed_m_per_min || (x.ring < y.ring ? -1 : x.ring > y.ring ? 1 : 0),
  );
  if (excluded.length) notes.push(`e: excluded (time_unverified): ${excluded.join(", ")}`);

  // ---- send order -----------------------------------------------------------------------
  const raceEvent: RaceEvent = {
    type: "race",
    race_id: raceId,
    release_at: iso(R),
    entries: birds.map((b) => ({ ring: b.ring, loft_id: `loft-${b.loft + 1}` })),
    distances_m: Object.fromEntries(distances.map((d, l) => [`loft-${l + 1}`, d])),
  };
  const sendModes: Record<string, "stream" | "burst"> = {};
  const queued: { key: number; tie: number; ev: Event }[] = [];
  let tie = 0;
  for (const t of timers) {
    const entries = timeline[t.id]!;
    if (entries.length === 0) continue;
    const burst = rng.chance(0.35);
    sendModes[t.id] = burst ? "burst" : "stream";
    if (burst) {
      const key = entries[entries.length - 1]!.trueMs + rng.int(0, 120) * MIN;
      for (const en of rng.shuffle(entries)) queued.push({ key, tie: tie++, ev: en.event });
    } else {
      for (const en of entries) queued.push({ key: en.trueMs, tie: tie++, ev: en.event });
    }
  }
  queued.sort((x, y) => x.key - y.key || x.tie - y.tie);
  const bursts = Object.entries(sendModes).filter(([, m]) => m === "burst").map(([id]) => id);
  if (bursts.length) notes.push(`delivery: silent then shuffled burst from ${bursts.join(", ")}`);

  const base: Event[] = [raceEvent, ...queued.map((q) => q.ev), ...replacements];
  const events = [...base];
  const dupRate = opts.duplicateRate ?? 0.15;
  let dups = 0;
  for (const ev of base) {
    if (!rng.chance(dupRate)) continue;
    const at = events.indexOf(ev);
    events.splice(rng.int(at + 1, events.length), 0, JSON.parse(JSON.stringify(ev)) as Event);
    dups++;
  }
  if (dups) notes.push(`delivery: ${dups} event(s) sent twice`);

  const injected = new Set<FaultCode>();
  for (const n of notes) {
    const code = n.slice(0, 2);
    if (/^[a-h]:$/.test(code)) injected.add(code[0] as FaultCode);
  }

  return {
    events,
    expected,
    notes,
    faults: ALL_FAULTS.filter((f) => injected.has(f)),
    truth: { releaseMs: R, timers: timeline, excluded, lost, sendModes },
  };
}
