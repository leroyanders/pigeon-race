# Pigeon race scorer

Scores village pigeon races from timer events. Timers lose power, reset their clocks,
go silent for hours and dump everything at once, senders retry, owners report ring
replacements late or never. The app accepts that stream in any order and always answers
with the result the evidence supports.

## Run

```bash
docker compose up --build
```

Three services start: `db` (Postgres 17), `app` (API on http://localhost:8080) and `simulator`,
which sends a new faulty race every 30 s and logs `RACE sim-42-N OK` when the app's results
match its own ground truth. Port taken? `APP_PORT=18080 docker compose up --build`.

```bash
curl localhost:8080/races/sim-42-0/results   # protocol answer
curl localhost:8080/races/sim-42-0/report    # + excluded birds with reasons, warnings for the judge
```

Data lives in the `pgdata` volume and survives `docker compose down` / `up`.
Only free multi-arch images (`node:22-alpine`, `postgres:17-alpine`): amd64 and Apple Silicon.

## Test

```bash
./test/e2e.sh            # full check on a clean machine, needs only Docker (~1 min)
```

It builds and starts the stack, runs the simulator in `--check` mode on 5 races (exit code 1 on
any mismatch), replays the same events to prove retries are no-ops, then does `down`/`up` and
checks the results survived. `APP_PORT=18080 ./test/e2e.sh` if 8080 is taken.

Unit tests (Node ≥ 20): `npm ci && npm test`. The Postgres integration tests run when
`TEST_DATABASE_URL` is set, for example:

```bash
docker run -d --rm --name pg-test -e POSTGRES_PASSWORD=pg -p 55432:5432 postgres:17-alpine
TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npm test
```

## API

| | |
|---|---|
| `POST /events` | one event (see `src/protocol.ts`). `201` stored, `200` identical retry, `409` same id with different content, `400` invalid |
| `GET /races/{id}/results` | `[{ring, speed_m_per_min}]`, fastest first. `404` unknown race |
| `GET /races/{id}/report` | `{results, excluded:[{ring, reason, detail}], warnings}` |
| `GET /health` | `200` when the database is reachable |

## How it works

```
POST /events ─► validate (zod) ─► append to events (unique dedup key) ─► Postgres
GET results  ─► load race + all timer events + ring replacements ─► computeRace() (pure) ─► JSON
```

The key decision: **store raw events, compute on read.** Arrival order then cannot matter by
construction, a late `power_on`, `clock_check` or `ring_replaced` fixes the result on the next
read, and all the hard logic is one pure function covered by plain unit tests.

How each dispute is resolved and why: **[docs/DECISIONS.md](docs/DECISIONS.md)**. In short:

- **Duplicates:** unique key `timer_id+seq` (race: `race_id`, ring: `old_ring`). Identical retry = no-op, different payload = 409, history is never overwritten.
- **Clock resets:** each `power_on` starts a clock segment. A `clock_check` gives that segment's
  offset, including for arrivals recorded *before* the check (the clock rate is correct). A segment
  without a check has no true time: we never guess. If such an arrival could be the bird's first
  after release, the bird is excluded with a reason in `/report` until the check arrives.
  Seq order bounds unverified arrivals, so a provably earlier or later one does not block a bird.
- **Rings:** replacements form chains; an arrival counts for an entry if its ring is connected to
  the entry ring. A late `ring_replaced` corrects past races.
- **First arrival after release** counts; earlier, repeat and unentered arrivals are ignored.

## Layout

```
src/protocol.ts      wire schemas, shared by API and simulator
src/core/            computeRace(): pure scoring + 22 tests, one per dispute
src/db/ src/http/    Postgres event log, Fastify API
src/simulator/       seeded fault scenarios with ground truth, HTTP client with retries
test/e2e.sh          end-to-end check
docs/DECISIONS.md    decisions and assumptions
docs/AI_WORKFLOW.md  how AI agents were used, with the prompts
AGENTS.md            standing instructions for agents in this repo
```

## Why this stack

TypeScript + Fastify + Postgres: what I would ship at work for a small, long-lived service.
One language for API, core and simulator, with the protocol defined once in zod and shared
(validation and types from one source). Postgres for a durable append-only log with a unique
index doing the idempotency under concurrent retries, and JSONB so the log keeps events exactly
as received.

## What is missing (stopped at the time limit)

- **Timer cheating.** A tampered timer could send an earlier `clock`. Possible next step: cross-check
  timers of one loft, reject arrivals implying impossible speeds, require a `clock_check` for every
  segment including segment 0 at the end of a race.
- **Bird recorded at a foreign loft:** no `timer → loft` mapping in the protocol; would need a
  timer registry.
- **Unverified arrivals at a loft with two timers** compete only by bounds per timer; the simulator
  does not generate that case.
- **Seq gaps** are reported as warnings, but results are not marked "provisional" in the protocol
  answer (it has no field for it); see `/report`.
- No auth on `POST /events`, no result caching (recompute is milliseconds at club scale),
  no UI (not evaluated).
