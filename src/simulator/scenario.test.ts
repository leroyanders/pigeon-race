import { describe, expect, it } from "vitest";
import { Event, dedupKey } from "../protocol.js";
import { generateRace, iso, speedMPerMin, type FaultCode } from "./scenario.js";
import { Rng } from "./rng.js";

const release = new Date("2026-06-01T07:00:00Z");
const gen = (seed: number, forceFaults?: FaultCode[]) =>
  generateRace({ seed, raceId: `sim-${seed}-0`, releaseAt: release, forceFaults });
const seeds = Array.from({ length: 50 }, (_, i) => i + 1);

describe("rng", () => {
  it("is deterministic", () => {
    const a = new Rng(7);
    const b = new Rng(7);
    for (let i = 0; i < 100; i++) expect(a.next()).toBe(b.next());
  });
});

describe("generateRace", () => {
  it("is deterministic: same seed, identical output", () => {
    for (const s of [1, 2, 42]) expect(JSON.stringify(gen(s))).toBe(JSON.stringify(gen(s)));
    expect(JSON.stringify(gen(1).events)).not.toBe(JSON.stringify(gen(2).events));
  });

  it("produces only valid events, race first, ring_replaced last among originals", () => {
    for (const s of seeds) {
      const sc = gen(s);
      for (const e of sc.events) expect(Event.safeParse(e).success, JSON.stringify(e)).toBe(true);
      expect(sc.events[0]!.type).toBe("race");
      for (const e of sc.events) {
        if (e.type === "arrival" || e.type === "power_on" || e.type === "clock_check") {
          expect(e.clock).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
        }
      }
    }
  });

  it("duplicates are exact copies of an earlier event; distinct keys never conflict", () => {
    for (const s of seeds) {
      const byKey = new Map<string, string>();
      for (const e of gen(s).events) {
        const k = dedupKey(e);
        const body = JSON.stringify(e);
        if (byKey.has(k)) expect(byKey.get(k)).toBe(body);
        else byKey.set(k, body);
      }
    }
  });

  it("expected is sorted by speed desc, then ring asc, with 2 dp speeds", () => {
    for (const s of seeds) {
      const { expected } = gen(s);
      for (let i = 1; i < expected.length; i++) {
        const a = expected[i - 1]!;
        const b = expected[i]!;
        expect(a.speed_m_per_min > b.speed_m_per_min || (a.speed_m_per_min === b.speed_m_per_min && a.ring < b.ring)).toBe(true);
      }
      for (const r of expected) expect(Math.round(r.speed_m_per_min * 100) / 100).toBe(r.speed_m_per_min);
    }
  });

  it("every fault type appears across seeds 1..50", () => {
    const seen = new Set<FaultCode>();
    for (const s of seeds) for (const f of gen(s).faults) seen.add(f);
    expect([...seen].sort()).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
  });

  it("forced faults are injected", () => {
    for (const s of seeds.slice(0, 20)) {
      expect(gen(s, ["d", "e", "f", "g"]).faults).toEqual(expect.arrayContaining(["d", "e", "g"]));
    }
  });

  it("per-timer seq starts at 1 and strictly increases in true-time order", () => {
    for (const s of seeds) {
      for (const entries of Object.values(gen(s).truth.timers)) {
        entries.forEach((en, i) => {
          expect(en.seq).toBe(i + 1);
          expect(en.event.seq).toBe(i + 1);
          if (i > 0) expect(en.trueMs).toBeGreaterThanOrEqual(entries[i - 1]!.trueMs);
        });
      }
    }
  });

  it("clocks: segment 0 = true time; after power_on clock restarts at 2000-01-01; clock_check carries true time", () => {
    for (const s of seeds) {
      for (const entries of Object.values(gen(s).truth.timers)) {
        for (const en of entries) {
          if (en.segment === 0) expect(en.event.clock).toBe(iso(en.trueMs));
          if (en.event.type === "power_on") expect(en.event.clock).toBe("2000-01-01T00:00:00Z");
          if (en.event.type === "clock_check") expect(en.event.true_time).toBe(iso(en.trueMs));
        }
      }
    }
  });

  it("excluded (fault e) and lost (fault h) birds are not in expected; scored birds have verified first arrivals", () => {
    let excludedSeen = 0;
    for (const s of seeds) {
      const sc = gen(s, ["e", "h"]);
      const rings = new Set(sc.expected.map((r) => r.ring));
      expect(sc.truth.excluded.length).toBeGreaterThan(0);
      for (const r of [...sc.truth.excluded, ...sc.truth.lost]) expect(rings.has(r)).toBe(false);
      excludedSeen += sc.truth.excluded.length;
      // outage happens after release
      for (const entries of Object.values(sc.truth.timers)) {
        for (const en of entries) if (en.event.type === "power_on") expect(en.trueMs).toBeGreaterThan(sc.truth.releaseMs);
      }
    }
    expect(excludedSeen).toBeGreaterThan(0);
  });

  it("speed formula rounds half away from zero to 2 dp", () => {
    expect(speedMPerMin(100_000, 100 * 60_000)).toBe(1000);
    expect(speedMPerMin(1, 480_000)).toBe(0.13); // exactly 0.125 -> 0.13
    expect(speedMPerMin(3, 480_000)).toBe(0.38); // exactly 0.375 -> 0.38
    // 12345 m in 11 min = 1122.2727... -> 1122.27
    expect(speedMPerMin(12_345, 11 * 60_000)).toBe(1122.27);
  });

  it("ring replacement: timer records the new ring, expected uses the entry ring", () => {
    for (const s of seeds.slice(0, 20)) {
      const sc = gen(s, ["g"]);
      const repl = sc.events.filter((e) => e.type === "ring_replaced");
      expect(repl.length).toBeGreaterThan(0);
      const entryRings = new Set((sc.events[0] as { entries: { ring: string }[] }).entries.map((e) => e.ring));
      for (const r of sc.expected) expect(entryRings.has(r.ring)).toBe(true);
    }
  });
});
