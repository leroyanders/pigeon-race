import { describe, expect, it } from "vitest";
import type {
  ArrivalEvent,
  ClockCheckEvent,
  PowerOnEvent,
  RaceEvent,
  RingReplacedEvent,
  TimerEvent,
} from "../protocol.js";
import { computeRace } from "./computeRace.js";
import type { RaceInput } from "./types.js";

// ---- helpers ---------------------------------------------------------------

const RELEASE = "2026-06-01T07:00:00Z";
const RESET = "2000-01-01T00:00:00Z";

/** ISO time `min` minutes (may be fractional / negative) after `base`. */
function at(min: number, base = RELEASE): string {
  return new Date(Date.parse(base) + Math.round(min * 60_000)).toISOString();
}

function race(over: Partial<RaceEvent> = {}): RaceEvent {
  return {
    type: "race",
    race_id: "R1",
    release_at: RELEASE,
    entries: [{ ring: "A", loft_id: "L1" }],
    distances_m: { L1: 50_000 },
    ...over,
  };
}

function arrival(timer_id: string, seq: number, ring: string, clock: string, race_id = "R1"): ArrivalEvent {
  return { type: "arrival", timer_id, seq, race_id, ring, clock };
}
function powerOn(timer_id: string, seq: number, clock = RESET): PowerOnEvent {
  return { type: "power_on", timer_id, seq, clock };
}
function check(timer_id: string, seq: number, clock: string, true_time: string): ClockCheckEvent {
  return { type: "clock_check", timer_id, seq, clock, true_time };
}
function replaced(old_ring: string, new_ring: string): RingReplacedEvent {
  return { type: "ring_replaced", old_ring, new_ring };
}

function run(r: RaceEvent, timerEvents: TimerEvent[], ringReplacements: RingReplacedEvent[] = []) {
  return computeRace({ race: r, timerEvents, ringReplacements });
}

/** Deterministic shuffle (mulberry32) so tests are reproducible. */
function shuffle<T>(xs: T[], seed: number): T[] {
  const out = [...xs];
  let s = seed >>> 0;
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

// ---- tests -----------------------------------------------------------------

describe("computeRace", () => {
  it("happy path: three birds, different lofts and distances, sorted by speed", () => {
    const r = race({
      entries: [
        { ring: "A", loft_id: "L1" },
        { ring: "B", loft_id: "L2" },
        { ring: "C", loft_id: "L3" },
      ],
      distances_m: { L1: 50_000, L2: 60_000, L3: 40_000 },
    });
    const report = run(r, [
      arrival("T1", 1, "A", at(40)), // 50000 / 40 = 1250
      arrival("T2", 1, "B", at(50)), // 60000 / 50 = 1200
      arrival("T3", 1, "C", at(30)), // 40000 / 30 = 1333.333.. -> 1333.33
    ]);
    expect(report.results).toEqual([
      { ring: "C", speed_m_per_min: 1333.33 },
      { ring: "A", speed_m_per_min: 1250 },
      { ring: "B", speed_m_per_min: 1200 },
    ]);
    expect(report.excluded).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it("rounding: exact half rounds up even where naive float math rounds down (10005 m / 4000 s = 150.075)", () => {
    const r = race({ distances_m: { L1: 10_005 } });
    const report = run(r, [arrival("T1", 1, "A", at(4000 / 60))]);
    expect(report.results).toEqual([{ ring: "A", speed_m_per_min: 150.08 }]);
  });

  it("rounding: ties in speed are ordered by ring ascending", () => {
    const r = race({
      entries: [
        { ring: "Z", loft_id: "L1" },
        { ring: "M", loft_id: "L1" },
      ],
    });
    const report = run(r, [arrival("T1", 1, "Z", at(40)), arrival("T1", 2, "M", at(40))]);
    expect(report.results.map((x) => x.ring)).toEqual(["M", "Z"]);
  });

  it("duplicates: the same arrival event delivered twice changes nothing", () => {
    const events = [arrival("T1", 1, "A", at(40))];
    const once = run(race(), events);
    const twice = run(race(), [...events, { ...events[0]! }]);
    expect(twice).toEqual(once);
    expect(twice.results).toEqual([{ ring: "A", speed_m_per_min: 1250 }]);
  });

  it("order independence: shuffled timer events and ring replacements give an identical report", () => {
    const r = race({
      entries: [
        { ring: "A", loft_id: "L1" },
        { ring: "B", loft_id: "L2" },
        { ring: "C", loft_id: "L1" },
      ],
      distances_m: { L1: 50_000, L2: 70_000 },
    });
    const events: TimerEvent[] = [
      arrival("T1", 1, "A", at(-30)),
      arrival("T1", 2, "A", at(41)),
      powerOn("T1", 3),
      arrival("T1", 4, "C", "2000-01-01T00:05:00Z"),
      check("T1", 5, "2000-01-01T00:10:00Z", at(50)),
      arrival("T2", 1, "B2", at(45)),
      arrival("T2", 2, "X", at(46)),
      arrival("T2", 7, "B2", at(60)),
    ];
    const reps = [replaced("B", "B1"), replaced("B1", "B2")];
    const base = run(r, events, reps);
    expect(base.results.length).toBe(3);
    for (let seed = 1; seed <= 10; seed++) {
      expect(run(r, shuffle(events, seed), shuffle(reps, seed + 100))).toEqual(base);
    }
  });

  it("pre-release arrivals are ignored and only the first post-release arrival counts", () => {
    const report = run(race(), [
      arrival("T1", 1, "A", at(-60)), // sat in the loft before basketing
      arrival("T1", 2, "A", at(0)), // exactly at release: not after release
      arrival("T1", 3, "A", at(40)), // counts
      arrival("T1", 4, "A", at(45)), // repeat, ignored
    ]);
    expect(report.results).toEqual([{ ring: "A", speed_m_per_min: 1250 }]);
  });

  it("unentered ring is ignored and listed in warnings", () => {
    const report = run(race(), [arrival("T1", 1, "A", at(40)), arrival("T1", 2, "STRAY", at(42))]);
    expect(report.results).toEqual([{ ring: "A", speed_m_per_min: 1250 }]);
    expect(report.warnings.some((w) => w.includes("STRAY"))).toBe(true);
  });

  it("power outage + clock_check: arrival before the check in the same segment is corrected by it", () => {
    // Timer resets to 2000-01-01 at power_on (true time release+10min).
    // Bird arrives at true release+40min = clock 00:30:00; check later at clock 00:35 = true release+45.
    const report = run(race(), [
      arrival("T1", 1, "OTHER", at(-5), "R0"),
      powerOn("T1", 2, RESET),
      arrival("T1", 3, "A", "2000-01-01T00:30:00Z"),
      check("T1", 4, "2000-01-01T00:35:00Z", at(45)),
    ]);
    expect(report.results).toEqual([{ ring: "A", speed_m_per_min: 1250 }]);
    expect(report.excluded).toEqual([]);
  });

  it("power outage without clock_check: time_unverified when a verified post-release event precedes it", () => {
    const report = run(race(), [
      check("T1", 1, at(5), at(5)), // verified, after release
      powerOn("T1", 2, RESET),
      arrival("T1", 3, "A", "2000-01-01T00:30:00Z"),
    ]);
    expect(report.results).toEqual([]);
    expect(report.excluded).toEqual([
      { ring: "A", reason: "time_unverified", detail: expect.stringContaining("T1 seq 3") },
    ]);
  });

  it("power outage without clock_check: release_order_unknown when only pre-release events precede it", () => {
    const report = run(race(), [
      arrival("T1", 1, "A", at(-60)), // verified, before release
      powerOn("T1", 2, RESET),
      arrival("T1", 3, "A", "2000-01-01T00:30:00Z"),
    ]);
    expect(report.excluded).toEqual([
      { ring: "A", reason: "release_order_unknown", detail: expect.stringContaining("T1 seq 3") },
    ]);
  });

  it("unverified arrival provably before release (later verified event is pre-release) is dropped; later verified arrival counts", () => {
    const report = run(race(), [
      powerOn("T1", 1, RESET), // segment 1: no clock_check
      arrival("T1", 2, "A", "2000-01-01T00:01:00Z"),
      powerOn("T1", 3, RESET), // segment 2: verified
      check("T1", 4, "2000-01-01T00:00:10Z", at(-20)), // true time before release
      arrival("T1", 5, "A", "2000-01-01T01:00:10Z"), // = release + 40 min
    ]);
    expect(report.results).toEqual([{ ring: "A", speed_m_per_min: 1250 }]);
    expect(report.excluded).toEqual([]);
  });

  it("unverified repeat arrival after a verified first arrival does not affect the result", () => {
    const report = run(race(), [
      arrival("T1", 1, "A", at(40)),
      powerOn("T1", 2, RESET),
      arrival("T1", 3, "A", "2000-01-01T00:10:00Z"),
    ]);
    expect(report.results).toEqual([{ ring: "A", speed_m_per_min: 1250 }]);
  });

  it("two outages: each verified segment is corrected by its own clock_check offset", () => {
    const r = race({
      entries: [
        { ring: "A", loft_id: "L1" },
        { ring: "B", loft_id: "L1" },
      ],
    });
    const report = run(r, [
      powerOn("T1", 1, RESET),
      check("T1", 2, "2000-01-01T00:00:00Z", at(10)), // offset: clock 00:00 = release+10
      arrival("T1", 3, "A", "2000-01-01T00:30:00Z"), // = release+40 -> 1250
      powerOn("T1", 4, "2010-05-05T00:00:00Z"),
      arrival("T1", 5, "B", "2010-05-05T00:40:00Z"), // before its check, = release+50 -> 1000
      check("T1", 6, "2010-05-05T00:50:00Z", at(60)), // offset: clock 00:00 = release+10
    ]);
    expect(report.results).toEqual([
      { ring: "A", speed_m_per_min: 1250 },
      { ring: "B", speed_m_per_min: 1000 },
    ]);
  });

  it("clock checks that disagree within a segment: first by seq is used, warning added", () => {
    const report = run(race(), [
      powerOn("T1", 1, RESET),
      arrival("T1", 2, "A", "2000-01-01T00:30:00Z"),
      check("T1", 3, "2000-01-01T00:31:00Z", at(41)),
      check("T1", 4, "2000-01-01T00:32:00Z", at(52)),
    ]);
    expect(report.results).toEqual([{ ring: "A", speed_m_per_min: 1250 }]);
    expect(report.warnings.some((w) => w.includes("disagrees"))).toBe(true);
  });

  it("ring replaced A->B: arrival of B counts under entry ring A", () => {
    const report = run(race(), [arrival("T1", 1, "B", at(40))], [replaced("A", "B")]);
    expect(report.results).toEqual([{ ring: "A", speed_m_per_min: 1250 }]);
    expect(report.warnings).toEqual([]);
  });

  it("ring replaced chain A->B->C: arrival of C counts under entry ring A", () => {
    const report = run(race(), [arrival("T1", 1, "C", at(40))], [replaced("B", "C"), replaced("A", "B")]);
    expect(report.results).toEqual([{ ring: "A", speed_m_per_min: 1250 }]);
  });

  it("ring replaced but never reported: entry has no_arrival and the new ring is warned as unknown", () => {
    const report = run(race(), [arrival("T1", 1, "B", at(40))]);
    expect(report.results).toEqual([]);
    expect(report.excluded).toEqual([{ ring: "A", reason: "no_arrival" }]);
    expect(report.warnings.some((w) => w.includes("B"))).toBe(true);
  });

  it("ambiguous ring: two entries linked by a replacement chain are both excluded", () => {
    const r = race({
      entries: [
        { ring: "A", loft_id: "L1" },
        { ring: "C", loft_id: "L1" },
      ],
    });
    const report = run(r, [arrival("T1", 1, "B", at(40))], [replaced("A", "B"), replaced("B", "C")]);
    expect(report.results).toEqual([]);
    expect(report.excluded.map((e) => [e.ring, e.reason])).toEqual([
      ["A", "ambiguous_ring"],
      ["C", "ambiguous_ring"],
    ]);
  });

  it("missing distance for the entry's loft: excluded no_distance", () => {
    const r = race({ entries: [{ ring: "A", loft_id: "NOPE" }] });
    const report = run(r, [arrival("T1", 1, "A", at(40))]);
    expect(report.excluded).toEqual([{ ring: "A", reason: "no_distance", detail: expect.any(String) }]);
  });

  it("arrival tagged with another race_id still counts: the timer sets race_id itself and it is not trusted (DECISIONS §4)", () => {
    const report = run(race(), [arrival("T1", 1, "A", at(40), "SOME_OLD_RACE")]);
    expect(report.results).toEqual([{ ring: "A", speed_m_per_min: 1250 }]);
  });

  it("multi-timer: the same bird recorded by two timers of one loft, earliest true time counts", () => {
    const report = run(race(), [arrival("T2", 1, "A", at(41)), arrival("T1", 9, "A", at(40))]);
    expect(report.results).toEqual([{ ring: "A", speed_m_per_min: 1250 }]);
  });

  it("seq gaps per timer are reported as a warning", () => {
    const report = run(race(), [
      arrival("T1", 1, "A", at(40)),
      arrival("T1", 4, "A", at(50)),
      arrival("T1", 6, "A", at(55)),
    ]);
    expect(report.warnings).toContainEqual(expect.stringContaining("timer T1: seq gap 2..3, 5"));
  });
});
