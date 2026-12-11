// Timer simulator entry point: `node dist/simulator/main.js [--once] [--check]`.
// Env: APP_URL, SIM_SEED, SIM_RACES (0 = forever), SIM_PACE_MS, SIM_RACE_GAP_MS.
import type { ResultRow } from "../protocol.js";
import { getJson, postEvent } from "./client.js";
import { generateRace } from "./scenario.js";

const BASE_RELEASE_MS = Date.parse("2026-06-01T07:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ts = () => new Date().toISOString();
const log = (msg: string) => console.log(`${ts()} ${msg}`);

function envInt(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number, got "${v}"`);
  return Math.floor(n);
}

async function waitForHealth(appUrl: string, timeoutMs = 120_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let n = 0;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${appUrl}/health`, { signal: AbortSignal.timeout(3000) });
      if (res.status === 200) return true;
    } catch {
      /* not up yet */
    }
    if (n++ % 5 === 0) log(`waiting for ${appUrl}/health ...`);
    await sleep(2000);
  }
  return false;
}

/** Compact diff of two result lists; empty string when equal. */
export function diffResults(expected: ResultRow[], actual: ResultRow[]): string {
  const parts: string[] = [];
  const exp = new Map(expected.map((r) => [r.ring, r.speed_m_per_min]));
  const act = new Map(actual.map((r) => [r.ring, r.speed_m_per_min]));
  for (const [ring, s] of exp) {
    if (!act.has(ring)) parts.push(`missing ${ring}(${s})`);
    else if (act.get(ring) !== s) parts.push(`${ring}: expected ${s} got ${act.get(ring)}`);
  }
  for (const [ring, s] of act) if (!exp.has(ring)) parts.push(`unexpected ${ring}(${s})`);
  if (parts.length === 0) {
    const eo = expected.map((r) => r.ring).join(",");
    const ao = actual.map((r) => r.ring).join(",");
    if (eo !== ao) parts.push(`order: expected [${eo}] got [${ao}]`);
  }
  if (parts.length === 0 && actual.length !== expected.length) parts.push("duplicate rows");
  return parts.join("; ");
}

function normalise(body: unknown): ResultRow[] | null {
  if (!Array.isArray(body)) return null;
  return body.map((r: { ring?: unknown; speed_m_per_min?: unknown }) => ({
    ring: String(r?.ring),
    speed_m_per_min: Number(r?.speed_m_per_min),
  }));
}

async function main(): Promise<number> {
  const args = new Set(process.argv.slice(2));
  const once = args.has("--once");
  const check = args.has("--check");
  const appUrl = (process.env.APP_URL || "http://localhost:8080").replace(/\/$/, "");
  const seed = envInt("SIM_SEED", 42);
  const races = once ? 1 : envInt("SIM_RACES", 0);
  const paceMs = envInt("SIM_PACE_MS", 200);
  const gapMs = envInt("SIM_RACE_GAP_MS", 30_000);

  log(`simulator: app=${appUrl} seed=${seed} races=${races || "forever"} pace=${paceMs}ms check=${check}`);
  if (!(await waitForHealth(appUrl))) {
    log(`ERROR ${appUrl}/health did not return 200 within 2 min`);
    return 2;
  }

  let ok = 0;
  let mismatched = 0;
  for (let i = 0; races === 0 || i < races; i++) {
    if (i > 0 && gapMs > 0) await sleep(gapMs);
    const raceId = `sim-${seed}-${i}`;
    const sc = generateRace({ seed, raceId, releaseAt: new Date(BASE_RELEASE_MS + i * DAY_MS) });
    log(
      `RACE ${raceId} sending ${sc.events.length} events, faults [${sc.faults.join(",")}], expecting ${sc.expected.length} ranked`,
    );
    for (const n of sc.notes) log(`  ${n}`);

    const statuses: Record<string, number> = {};
    for (const ev of sc.events) {
      const r = await postEvent(appUrl, ev);
      const k = r.status === null ? "fail" : String(r.status);
      statuses[k] = (statuses[k] ?? 0) + 1;
      if (paceMs > 0) await sleep(paceMs);
    }
    log(`  sent: ${Object.entries(statuses).map(([k, v]) => `${k}x${v}`).join(" ")}`);

    const res = await getJson(`${appUrl}/races/${encodeURIComponent(raceId)}/results`);
    const actual = res.status === 200 ? normalise(res.body) : null;
    const diff = actual
      ? diffResults(sc.expected, actual)
      : `GET results returned ${res.status}: ${JSON.stringify(res.body).slice(0, 200)}`;
    if (diff === "") {
      ok++;
      log(`RACE ${raceId} OK (${sc.expected.length} ranked)`);
    } else {
      mismatched++;
      log(`RACE ${raceId} MISMATCH ${diff}`);
      if (check && races === 0) return 1;
    }
  }
  log(`done: ${ok} OK, ${mismatched} MISMATCH`);
  return check && mismatched > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(2);
  },
);
