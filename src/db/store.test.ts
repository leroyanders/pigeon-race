// Integration test against a real Postgres. Skipped unless TEST_DATABASE_URL is set, e.g.:
//   docker run -d --rm --name pigeon-test-pg -e POSTGRES_PASSWORD=pg -p 55432:5432 postgres:17-alpine
//   TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npx vitest run src/db
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { connect, type PgStore } from "./store.js";
import type { Event, RaceEvent } from "../protocol.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("PgStore (integration)", () => {
  let store: PgStore;
  let admin: pg.Pool;

  beforeAll(async () => {
    store = await connect(url!, { timeoutMs: 30_000 });
    // Migrations are idempotent: running connect twice must not fail.
    await (await connect(url!, { timeoutMs: 5_000 })).close();
    admin = new pg.Pool({ connectionString: url });
  });
  afterAll(async () => {
    await store?.close();
    await admin?.end();
  });
  beforeEach(async () => {
    await admin.query("truncate events");
  });

  const race: RaceEvent = {
    type: "race",
    race_id: "R1",
    release_at: "2026-06-01T06:00:00Z",
    entries: [
      { ring: "NL-1", loft_id: "L1" },
      { ring: "NL-2", loft_id: "L2" },
    ],
    distances_m: { L1: 100000, L2: 120500.5 },
  };

  it("created, duplicate (key order ignored), conflict", async () => {
    expect(await store.insertEvent(race)).toBe("created");
    const reordered = Object.fromEntries(Object.entries(race).reverse()) as Event;
    expect(await store.insertEvent(reordered)).toBe("duplicate");
    expect(await store.insertEvent({ ...race, release_at: "2026-06-01T06:00:01Z" })).toBe("conflict");

    const rows = await admin.query("select payload from events where dedup_key = 'race:R1'");
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].payload.release_at).toBe("2026-06-01T06:00:00Z"); // stored event kept
  });

  it("concurrent identical inserts: exactly one created, rest duplicate", async () => {
    const e: Event = { type: "arrival", timer_id: "T1", seq: 7, race_id: "R1", ring: "NL-1", clock: "2026-06-01T07:00:00Z" };
    const results = await Promise.all(Array.from({ length: 10 }, () => store.insertEvent(e)));
    expect(results.filter((r) => r === "created")).toHaveLength(1);
    expect(results.filter((r) => r === "duplicate")).toHaveLength(9);
    const count = await admin.query("select count(*)::int as n from events");
    expect(count.rows[0].n).toBe(1);
  });

  it("loadRaceInput returns null for an unknown race", async () => {
    expect(await store.loadRaceInput("nope")).toBeNull();
  });

  it("loadRaceInput returns the race, all timer events of all timers and all ring replacements", async () => {
    const events: Event[] = [
      race,
      { type: "race", race_id: "R2", release_at: "2026-06-02T06:00:00Z", entries: [{ ring: "X", loft_id: "L1" }], distances_m: { L1: 1 } },
      { type: "arrival", timer_id: "T1", seq: 3, race_id: "R1", ring: "NL-1", clock: "2026-06-01T07:00:00Z" },
      { type: "arrival", timer_id: "T2", seq: 1, race_id: "OTHER", ring: "NL-2", clock: "2026-06-01T07:10:00Z" },
      { type: "power_on", timer_id: "T1", seq: 2, clock: "2000-01-01T00:00:00Z" },
      { type: "clock_check", timer_id: "T1", seq: 4, clock: "2000-01-01T01:00:00Z", true_time: "2026-06-01T07:30:00Z" },
      { type: "ring_replaced", old_ring: "NL-2", new_ring: "NL-2b" },
    ];
    for (const e of events) expect(await store.insertEvent(e)).toBe("created");

    const input = await store.loadRaceInput("R1");
    expect(input).not.toBeNull();
    expect(input!.race).toEqual(race);
    expect(input!.timerEvents).toHaveLength(4);
    expect(input!.timerEvents).toEqual(expect.arrayContaining(events.slice(2, 6)));
    expect(input!.ringReplacements).toEqual([{ type: "ring_replaced", old_ring: "NL-2", new_ring: "NL-2b" }]);
  });
});
