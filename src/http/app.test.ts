import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { canonicalJson, type InsertResult, type Store } from "../db/store.js";
import { dedupKey, type Event, type RaceEvent, type RingReplacedEvent, type TimerEvent } from "../protocol.js";
import type { ComputeRace, RaceInput } from "../core/types.js";

class FakeStore implements Store {
  events = new Map<string, Event>();
  healthy = true;

  async insertEvent(e: Event): Promise<InsertResult> {
    const key = dedupKey(e);
    const existing = this.events.get(key);
    if (!existing) {
      this.events.set(key, e);
      return "created";
    }
    return canonicalJson(existing) === canonicalJson(e) ? "duplicate" : "conflict";
  }

  async loadRaceInput(raceId: string): Promise<RaceInput | null> {
    const race = this.events.get(`race:${raceId}`) as RaceEvent | undefined;
    if (!race) return null;
    const all = [...this.events.values()];
    return {
      race,
      timerEvents: all.filter((e): e is TimerEvent => e.type === "arrival" || e.type === "power_on" || e.type === "clock_check"),
      ringReplacements: all.filter((e): e is RingReplacedEvent => e.type === "ring_replaced"),
    };
  }

  async ping(): Promise<void> {
    if (!this.healthy) throw new Error("down");
  }

  async close(): Promise<void> {}
}

// Fake core: every entry gets speed = number of arrivals seen for its ring.
const fakeCompute: ComputeRace = (input) => ({
  results: input.race.entries.map((en) => ({
    ring: en.ring,
    speed_m_per_min: input.timerEvents.filter((t) => t.type === "arrival" && t.ring === en.ring).length,
  })),
  excluded: [],
  warnings: ["fake"],
});

const race: RaceEvent = {
  type: "race",
  race_id: "R1",
  release_at: "2026-06-01T06:00:00Z",
  entries: [{ ring: "NL-1", loft_id: "L1" }],
  distances_m: { L1: 100000 },
};
const arrival = {
  type: "arrival",
  timer_id: "T1",
  seq: 1,
  race_id: "R1",
  ring: "NL-1",
  clock: "2026-06-01T07:00:00Z",
} as const;

describe("http app", () => {
  let store: FakeStore;
  let app: FastifyInstance;

  beforeEach(async () => {
    store = new FakeStore();
    app = buildApp({ store, compute: fakeCompute });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  const post = (payload: unknown) => app.inject({ method: "POST", url: "/events", payload: payload as object });

  it("201 on a new event, 200 on an identical retry", async () => {
    const first = await post(race);
    expect(first.statusCode).toBe(201);
    expect(first.json()).toEqual({ status: "created" });
    // Same payload, different key order: still a duplicate.
    const reordered = Object.fromEntries(Object.entries(race).reverse());
    const second = await post(reordered);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ status: "duplicate" });
  });

  it("409 on same key with a different payload, stored event kept", async () => {
    await post(arrival);
    const res = await post({ ...arrival, clock: "2026-06-01T07:00:01Z" });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toHaveProperty("error");
    expect(store.events.get("timer:T1:1")).toMatchObject({ clock: "2026-06-01T07:00:00Z" });
  });

  it("400 on schema error with issues", async () => {
    const res = await post({ type: "arrival", timer_id: "T1", seq: -1 });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error).toBe("invalid event");
    expect(body.issues.length).toBeGreaterThan(0);
    expect(body.issues[0]).toHaveProperty("path");
  });

  it("400 on unknown event type and on non-UTC timestamps", async () => {
    expect((await post({ type: "nope" })).statusCode).toBe(400);
    expect((await post({ ...arrival, clock: "2026-06-01T07:00:00+02:00" })).statusCode).toBe(400);
  });

  it("400 JSON on malformed JSON", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/events",
      headers: { "content-type": "application/json" },
      payload: "{not json",
    });
    expect(res.statusCode).toBe(400);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.json()).toHaveProperty("error");
    expect(res.json()).toHaveProperty("issues");
  });

  it("413 on a body over 1 MB", async () => {
    const res = await post({ ...race, entries: [{ ring: "x".repeat(1_100_000), loft_id: "L1" }] });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toHaveProperty("error");
  });

  it("404 for an unknown race on results and report", async () => {
    expect((await app.inject({ method: "GET", url: "/races/nope/results" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/races/nope/report" })).statusCode).toBe(404);
  });

  it("results returns exactly the ResultRow list; report returns the full report", async () => {
    await post(race);
    await post(arrival);
    const results = await app.inject({ method: "GET", url: "/races/R1/results" });
    expect(results.statusCode).toBe(200);
    expect(results.json()).toEqual([{ ring: "NL-1", speed_m_per_min: 1 }]);

    const report = await app.inject({ method: "GET", url: "/races/R1/report" });
    expect(report.statusCode).toBe(200);
    expect(report.json()).toEqual({ results: [{ ring: "NL-1", speed_m_per_min: 1 }], excluded: [], warnings: ["fake"] });
  });

  it("health reflects store reachability", async () => {
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    store.healthy = false;
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(503);
  });
});
