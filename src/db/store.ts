import { readFile } from "node:fs/promises";
import pg from "pg";
import { dedupKey, type Event, type RaceEvent, type RingReplacedEvent, type TimerEvent } from "../protocol.js";
import type { RaceInput } from "../core/types.js";

export type InsertResult = "created" | "duplicate" | "conflict";

/** Persistence port used by the HTTP layer. The Postgres implementation is below; tests use a fake. */
export interface Store {
  insertEvent(e: Event): Promise<InsertResult>;
  loadRaceInput(raceId: string): Promise<RaceInput | null>;
  /** Resolves when the database is reachable, rejects otherwise. */
  ping(): Promise<void>;
  close(): Promise<void>;
}

/** JSON with object keys sorted recursively, so two payloads compare equal regardless of key order. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) out[k] = sortKeys((v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

const TIMER_TYPES = ["arrival", "power_on", "clock_check"] as const;

export class PgStore implements Store {
  constructor(private readonly pool: pg.Pool) {}

  async insertEvent(e: Event): Promise<InsertResult> {
    const key = dedupKey(e);
    const raceId = e.type === "race" ? e.race_id : null;
    const inserted = await this.pool.query(
      `insert into events (dedup_key, type, race_id, payload)
       values ($1, $2, $3, $4::jsonb)
       on conflict (dedup_key) do nothing
       returning id`,
      [key, e.type, raceId, JSON.stringify(e)],
    );
    if (inserted.rowCount === 1) return "created";

    // Lost the race (or a retry): the conflicting row is committed by now, because
    // `on conflict do nothing` waits for a concurrent inserter of the same key to finish.
    const existing = await this.pool.query<{ payload: unknown }>(
      `select payload from events where dedup_key = $1`,
      [key],
    );
    const row = existing.rows[0];
    if (!row) {
      // Only possible if the concurrent inserter rolled back; retry once as a fresh insert.
      return this.insertEvent(e);
    }
    return canonicalJson(row.payload) === canonicalJson(e) ? "duplicate" : "conflict";
  }

  async loadRaceInput(raceId: string): Promise<RaceInput | null> {
    const race = await this.pool.query<{ payload: RaceEvent }>(
      `select payload from events where dedup_key = $1`,
      [`race:${raceId}`],
    );
    const raceRow = race.rows[0];
    if (!raceRow) return null;

    const [timers, rings] = await Promise.all([
      this.pool.query<{ payload: TimerEvent }>(
        `select payload from events where type = any($1::text[]) order by id`,
        [TIMER_TYPES],
      ),
      this.pool.query<{ payload: RingReplacedEvent }>(
        `select payload from events where type = 'ring_replaced' order by id`,
      ),
    ]);

    return {
      race: raceRow.payload,
      timerEvents: timers.rows.map((r) => r.payload),
      ringReplacements: rings.rows.map((r) => r.payload),
    };
  }

  async ping(): Promise<void> {
    await this.pool.query("select 1");
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

async function loadMigrations(): Promise<string> {
  // src/db/migrations.sql when run via tsx; dist/db/migrations.sql in the Docker image
  // (copied there by the Dockerfile, tsc does not copy .sql); repo src/ as a fallback for local `npm start`.
  const candidates = [new URL("./migrations.sql", import.meta.url), new URL("../../src/db/migrations.sql", import.meta.url)];
  for (const url of candidates) {
    try {
      return await readFile(url, "utf8");
    } catch {
      // try next
    }
  }
  throw new Error("migrations.sql not found");
}

export async function migrate(pool: pg.Pool): Promise<void> {
  await pool.query(await loadMigrations());
}

/** Connects (retrying until Postgres is reachable, ~60 s), runs migrations, returns the store. */
export async function connect(
  databaseUrl: string,
  opts: { timeoutMs?: number; log?: (msg: string) => void } = {},
): Promise<PgStore> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const log = opts.log ?? (() => {});
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
  // An idle client losing its connection must not crash the process; the pool replaces it.
  pool.on("error", (err) => log(`pg pool error: ${err.message}`));

  const deadline = Date.now() + timeoutMs;
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query("select 1");
      break;
    } catch (err) {
      if (Date.now() >= deadline) {
        await pool.end().catch(() => {});
        throw new Error(`database not reachable after ${attempt} attempts: ${(err as Error).message}`);
      }
      log(`database not reachable yet (attempt ${attempt}): ${(err as Error).message}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  await migrate(pool);
  return new PgStore(pool);
}
