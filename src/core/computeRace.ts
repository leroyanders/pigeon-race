// Pure race scoring. Implements docs/DECISIONS.md sections 3-6.
// No I/O, no clock: the same input always gives the same report.
import type { ArrivalEvent, TimerEvent } from "../protocol.js";
import type { ComputeRace, Exclusion, ExclusionReason, RaceReport } from "./types.js";

/** Clock checks within one segment may disagree by this much before we warn (DECISIONS §3). */
const CLOCK_TOLERANCE_MS = 1000;
/** Max seq-gap ranges listed per timer in one warning. */
const MAX_GAP_RANGES = 5;

interface TimedArrival {
  ev: ArrivalEvent;
  /** Lower bound of the true time (exact when lo === hi). */
  lo: number;
  /** Upper bound of the true time. */
  hi: number;
  exact: boolean;
}

/** Deterministic pick among events with the same timer_id+seq (DB normally prevents this). */
function canonical(e: TimerEvent): string {
  return JSON.stringify(e, Object.keys(e).sort());
}

/** Analyse one timer: segments, offsets, bounded true times for every arrival. */
function analyseTimer(timerId: string, raw: TimerEvent[], warnings: string[]): TimedArrival[] {
  // Group by seq, keep one deterministic event per seq.
  const bySeq = new Map<number, TimerEvent>();
  let conflicting = false;
  for (const e of raw) {
    const prev = bySeq.get(e.seq);
    if (!prev) {
      bySeq.set(e.seq, e);
      continue;
    }
    const a = canonical(prev);
    const b = canonical(e);
    if (a !== b) {
      conflicting = true;
      if (b < a) bySeq.set(e.seq, e);
    }
  }
  if (conflicting) warnings.push(`timer ${timerId}: conflicting events with the same seq; one was kept`);

  const events = [...bySeq.values()].sort((x, y) => x.seq - y.seq);

  // Seq gaps.
  const gaps: string[] = [];
  let gapCount = 0;
  for (let i = 1; i < events.length; i++) {
    const prev = events[i - 1]!.seq;
    const cur = events[i]!.seq;
    if (cur - prev > 1) {
      gapCount++;
      if (gaps.length < MAX_GAP_RANGES) gaps.push(cur - prev === 2 ? `${prev + 1}` : `${prev + 1}..${cur - 1}`);
    }
  }
  if (gapCount > 0) {
    const more = gapCount > gaps.length ? ` (+${gapCount - gaps.length} more)` : "";
    warnings.push(`timer ${timerId}: seq gap ${gaps.join(", ")}${more}; results may change when missing events arrive`);
  }

  // Segments: each power_on starts a new one (and belongs to it).
  const segOf: number[] = [];
  let seg = 0;
  for (const e of events) {
    if (e.type === "power_on") seg++;
    segOf.push(seg);
  }

  // Offsets per segment from clock_checks (first by seq wins).
  const offsets = new Map<number, number>([[0, 0]]);
  const firstCheck = new Map<number, number>();
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.type !== "clock_check") continue;
    const s = segOf[i]!;
    const off = Date.parse(e.true_time) - Date.parse(e.clock);
    if (s === 0) {
      if (Math.abs(off) > CLOCK_TOLERANCE_MS) {
        warnings.push(`timer ${timerId}: clock_check seq ${e.seq} shows offset ${off} ms before any power_on; clock assumed correct`);
      }
      continue;
    }
    const first = firstCheck.get(s);
    if (first === undefined) {
      firstCheck.set(s, off);
      offsets.set(s, off);
    } else if (Math.abs(off - first) > CLOCK_TOLERANCE_MS) {
      warnings.push(`timer ${timerId}: clock_check seq ${e.seq} disagrees with earlier check in the same segment by ${off - first} ms; using the first`);
    }
  }

  // True time per event (undefined = unknown).
  const trueTime: (number | undefined)[] = events.map((e, i) => {
    const off = offsets.get(segOf[i]!);
    return off === undefined ? undefined : Date.parse(e.clock) + off;
  });

  // Bounds from nearest known neighbours by seq.
  const lo: number[] = new Array(events.length);
  const hi: number[] = new Array(events.length);
  let last = -Infinity;
  for (let i = 0; i < events.length; i++) {
    const t = trueTime[i];
    if (t !== undefined) last = t;
    lo[i] = t ?? last;
  }
  let next = Infinity;
  for (let i = events.length - 1; i >= 0; i--) {
    const t = trueTime[i];
    if (t !== undefined) next = t;
    hi[i] = t ?? next;
  }

  const out: TimedArrival[] = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.type !== "arrival") continue;
    out.push({ ev: e, lo: lo[i]!, hi: hi[i]!, exact: trueTime[i] !== undefined });
  }
  return out;
}

/** Union-find over ring numbers. */
class Rings {
  private parent = new Map<string, string>();
  find(r: string): string {
    let root = r;
    for (let p = this.parent.get(root); p !== undefined && p !== root; p = this.parent.get(root)) root = p;
    // Path compression.
    let cur = r;
    while (cur !== root) {
      const p = this.parent.get(cur)!;
      this.parent.set(cur, root);
      cur = p;
    }
    return root;
  }
  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    // Deterministic root: lexicographically smaller.
    if (ra < rb) this.parent.set(rb, ra);
    else this.parent.set(ra, rb);
  }
}

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export const computeRace: ComputeRace = ({ race, timerEvents, ringReplacements }): RaceReport => {
  const warnings: string[] = [];
  const release = Date.parse(race.release_at);

  // Per-timer clock analysis.
  const byTimer = new Map<string, TimerEvent[]>();
  for (const e of timerEvents) {
    const list = byTimer.get(e.timer_id);
    if (list) list.push(e);
    else byTimer.set(e.timer_id, [e]);
  }
  const arrivals: TimedArrival[] = [];
  for (const timerId of [...byTimer.keys()].sort(byString)) {
    arrivals.push(...analyseTimer(timerId, byTimer.get(timerId)!, warnings));
  }

  // Ring components.
  const rings = new Rings();
  for (const r of ringReplacements) rings.union(r.old_ring, r.new_ring);

  const entriesByRoot = new Map<string, string[]>();
  for (const entry of race.entries) {
    const root = rings.find(entry.ring);
    const list = entriesByRoot.get(root);
    if (list) list.push(entry.ring);
    else entriesByRoot.set(root, [entry.ring]);
  }

  const candidatesByRoot = new Map<string, TimedArrival[]>();
  const unknownRings = new Set<string>();
  for (const a of arrivals) {
    const root = rings.find(a.ev.ring);
    if (entriesByRoot.has(root)) {
      const list = candidatesByRoot.get(root);
      if (list) list.push(a);
      else candidatesByRoot.set(root, [a]);
    } else if (a.ev.race_id === race.race_id) {
      unknownRings.add(a.ev.ring);
    }
  }
  if (unknownRings.size > 0) {
    warnings.push(
      `arrivals tagged with this race for rings not in entries (no ring_replaced link): ${[...unknownRings].sort(byString).join(", ")}`,
    );
  }

  const results: RaceReport["results"] = [];
  const excluded: Exclusion[] = [];
  const exclude = (ring: string, reason: ExclusionReason, detail?: string) =>
    excluded.push(detail === undefined ? { ring, reason } : { ring, reason, detail });

  for (const entry of race.entries) {
    const root = rings.find(entry.ring);
    const sameComponent = entriesByRoot.get(root)!;
    if (sameComponent.length > 1) {
      const others = sameComponent.filter((r) => r !== entry.ring).sort(byString);
      exclude(entry.ring, "ambiguous_ring", `ring chain links it to ${others.join(", ") || entry.ring}`);
      continue;
    }
    const distance = race.distances_m[entry.loft_id];
    if (distance === undefined) {
      exclude(entry.ring, "no_distance", `no distance for loft ${entry.loft_id}`);
      continue;
    }

    const candidates = (candidatesByRoot.get(root) ?? []).filter((c) => c.hi > release);
    let first = Infinity;
    for (const c of candidates) if (c.exact && c.lo > release && c.lo < first) first = c.lo;

    const blocking = candidates
      .filter((c) => !c.exact && c.lo < first)
      .sort((x, y) => {
        // release_order_unknown first, then deterministic by timer/seq.
        const ox = x.lo <= release ? 0 : 1;
        const oy = y.lo <= release ? 0 : 1;
        return ox - oy || byString(x.ev.timer_id, y.ev.timer_id) || x.ev.seq - y.ev.seq;
      });
    const b = blocking[0];
    if (b) {
      exclude(
        entry.ring,
        b.lo <= release ? "release_order_unknown" : "time_unverified",
        `arrival timer ${b.ev.timer_id} seq ${b.ev.seq} has no clock_check in its segment`,
      );
      continue;
    }
    if (first === Infinity) {
      exclude(entry.ring, "no_arrival");
      continue;
    }
    const flightMs = first - release;
    // round(distance * 60000 / flight, 2) computed as one division to avoid float drift.
    const speed = Math.round((distance * 6_000_000) / flightMs) / 100;
    results.push({ ring: entry.ring, speed_m_per_min: speed });
  }

  results.sort((a, b) => b.speed_m_per_min - a.speed_m_per_min || byString(a.ring, b.ring));
  excluded.sort((a, b) => byString(a.ring, b.ring) || byString(a.reason, b.reason));
  return { results, excluded, warnings };
};
