You are building the timer simulator of a take-home project (pigeon race scorer, Tech Lead test, 4-hour budget overall). Repo: /Users/leroyanders/Personal/pigeon-race (TypeScript ESM, Node 20 locally / 22 in Docker, deps installed: zod, vitest — use global fetch, no new deps).

Read first, fully: AGENTS.md, docs/DECISIONS.md (THE SPEC for how the app scores), src/protocol.ts. Do not edit them. Other agents in parallel own src/core, src/db, src/http, src/server.ts, Dockerfile, docker-compose.yml — don't touch. IMPORTANT: never import from src/core — the simulator computes expected results from its own ground truth so the end-to-end check compares two independent implementations. Do not commit.

## Context
A club releases birds together; each flies home to its own loft where a timer records ring arrivals. The app receives events via `POST {APP_URL}/events` (one JSON event per request, 2xx = accepted; 201 new, 200 duplicate, 409 conflict, 400 invalid) and serves `GET {APP_URL}/races/{race_id}/results` → `[{ring, speed_m_per_min}]` fastest first, speed = metres/min rounded to 2 dp (compute as Math.round(distance_m*6_000_000/flight_ms)/100), ties by ring asc.

## Deliverables
1. `src/simulator/rng.ts`: small seeded PRNG. Everything deterministic from a seed.
2. `src/simulator/scenario.ts`: `generateRace(opts: {seed; raceId; releaseAt; ...}) → { events /* in SEND order, faults applied */; expected: ResultRow[]; notes: string[] }`.
   Ground truth model: N lofts (3–6), each with 1 timer (sometimes 2), 2–4 entered birds per loft, distance per loft 30–400 km, bird speed 900–1700 m/min → true arrival = release + distance/speed. Each timer's events get increasing seq starting at 1 in TRUE time order. Timer clock = true time until its first outage.
   Inject faults (each scenario picks several, seeded; describe them in `notes`):
   a. Pre-release arrivals.
   b. Repeat arrivals after the first one.
   c. Arrivals of rings not entered in the race.
   d. Power outage after release: `power_on` with clock reset to `2000-01-01T00:00:00Z`, then later a `clock_check`; some arrivals in that segment happen BEFORE the check. Expected: true times.
   e. Power outage with NO clock_check ever, and a bird whose first post-release arrival is in that segment → that bird is EXCLUDED from expected (DECISIONS §4). Keep it unambiguous.
   f. Two outages on one timer, each with its own clock_check.
   g. Ring replacement: bird registered with old ring, timer records the new ring; `ring_replaced` is sent LATE. Expected counts it under the entry ring. Sometimes a chain old→mid→new.
   h. Bird that never arrives.
   Send order: `race` first, then timer events. Delivery faults: each timer either streams in order or stays silent then dumps everything in one shuffled burst; `ring_replaced` at the very end; ~15% of events duplicated at random later positions.
3. `src/simulator/client.ts`: `postEvent(appUrl, event)` with 5 s timeout and retry with exponential backoff + jitter on network error/5xx/timeout. 4xx except 409 → log error, no retry. 409 → log warn.
4. `src/simulator/main.ts`: env `APP_URL`, `SIM_SEED` (42), `SIM_RACES` (0 = forever), `SIM_PACE_MS` (200), `SIM_RACE_GAP_MS` (30000). Waits for `/health`. raceId = `sim-${seed}-${i}`, releaseAt = 2026-06-01T07:00:00Z + i days (deterministic: a restarted simulator re-sends identical events, which must be duplicates). After sending, fetch results, compare with expected, log `RACE … OK` or `MISMATCH` with a diff. Flags `--once`, `--check` (exit 1 on any mismatch).
5. `src/simulator/scenario.test.ts`: determinism, expected sorted, every fault type appears across seeds 1..50, all events pass `Event.safeParse`, per-timer seq strictly increasing in true-time order, fault-e bird not in expected.

Report back (under 300 words): file list, test results, the exact command to run the check, any place DECISIONS.md was ambiguous for generating expected results, anything undone.
