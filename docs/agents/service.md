You are building the service layer of a take-home project (pigeon race scorer, Tech Lead test, 4-hour budget overall). Repo: /Users/leroyanders/Personal/pigeon-race (TypeScript ESM, Node 20 locally, deps installed: fastify 5, pg 8, zod 4, vitest 4, typescript, tsx — do not add deps without strong reason). Docker Desktop is running on this Mac (arm64).

Read first, fully: AGENTS.md, docs/DECISIONS.md (THE SPEC — §1, §2, §6 are yours), src/protocol.ts, src/core/types.ts, package.json. Do not edit those. Other agents in parallel own src/core/computeRace.ts (exports `computeRace: ComputeRace`, NOT yet written) and src/simulator/ (entry `src/simulator/main.ts`, NOT yet written). Don't touch their files. Do not commit.

## Deliverables
1. `src/db/migrations.sql` + `src/db/store.ts`:
   - Table `events(id bigserial primary key, dedup_key text not null unique, type text not null, race_id text, payload jsonb not null, received_at timestamptz not null default now())`, plus indexes useful for loading (type; race_id for race events). Idempotent (`create table if not exists`). Run on startup.
   - `connect(databaseUrl)` that retries until Postgres is reachable (≈60 s total), then migrates.
   - `insertEvent(e: Event): Promise<'created'|'duplicate'|'conflict'>` using `dedupKey(e)` from protocol: `insert ... on conflict (dedup_key) do nothing returning id`; if nothing inserted, load the existing payload and compare deeply (key-order-insensitive; JSONB normalises key order, so compare canonicalised JSON) → duplicate or conflict. Must be race-safe under concurrent identical retries.
   - `loadRaceInput(raceId): Promise<RaceInput | null>` → the race event, ALL timer events (arrival/power_on/clock_check — all timers, the core filters), ALL ring_replaced. Payloads parsed back to protocol types.
   - Store an interface type `Store` so the HTTP layer can be tested with a fake.
2. `src/http/app.ts`: `buildApp(deps: { store: Store; compute: ComputeRace }): FastifyInstance`.
   - `POST /events`: body validated with `Event` zod schema (from protocol). Invalid JSON / schema error → 400 `{error, issues}`. created → 201, duplicate → 200, conflict → 409 `{error}`. All JSON.
   - `GET /races/:raceId/results` → 200 with exactly `ResultRow[]` (`compute(input).results`), 404 if race unknown.
   - `GET /races/:raceId/report` → full RaceReport.
   - `GET /health` → 200 when DB reachable (store.ping()).
   - Body limit sensible (1 MB). Log at info, no request-body logging.
3. `src/server.ts`: reads `DATABASE_URL`, `PORT` (default 8080), connects store, `buildApp({store, compute: computeRace})` importing `./core/computeRace.js`, listens on 0.0.0.0, graceful shutdown on SIGTERM/SIGINT (close fastify + pool).
4. Tests:
   - `src/http/app.test.ts`: fastify `inject` with an in-memory fake Store and fake compute: 201/200/409/400 paths, 404, results shape.
   - `src/db/store.test.ts`: integration against real Postgres, `describe.skipIf(!process.env.TEST_DATABASE_URL)`. Cover created/duplicate/conflict, concurrent identical inserts (Promise.all of 10) → exactly one created, loadRaceInput. Run it against a throwaway `postgres:17-alpine` container and stop it when done.
5. `Dockerfile`: multi-stage, `node:22-alpine` (multi-arch: amd64+arm64), `npm ci`, `npm run build`, prod stage with `npm ci --omit=dev` and `dist/`, non-root user. Same image runs both app (`node dist/server.js`) and simulator (`node dist/simulator/main.js`). Add `.dockerignore`.
6. `docker-compose.yml`:
   - `db`: `postgres:17-alpine`, named volume `pgdata` (persistence across `down`/`up` — do NOT use `down -v` anywhere in docs), healthcheck pg_isready.
   - `app`: build ., `DATABASE_URL`, port 8080:8080, depends_on db healthy, healthcheck via wget on /health, restart unless-stopped.
   - `simulator`: same image, command `node dist/simulator/main.js`, env `APP_URL=http://app:8080`, depends_on app healthy, restart unless-stopped.
   - Nothing requiring accounts or paid services.

## Verify
- `npx vitest run src/http src/db` passes (with TEST_DATABASE_URL set for the db test run once; report both).
- Typecheck of your files clean.
- The orchestrator will do the end-to-end run. Do validate `docker compose config` parses.

Report back (under 300 words): file list, test results, decisions you made beyond DECISIONS.md, anything undone.
