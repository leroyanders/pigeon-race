# How AI agents were used

Tooling: Claude Code (Claude Opus) as the orchestrator, three Claude sub-agents working in parallel.
The commit history shows the order of work.

## Process

1. **Brief → contract, by the orchestrator, before any agent started** (commit `Contract first`).
   The orchestrator read the brief and wrote the parts every other piece depends on:
   - `src/protocol.ts`: zod schemas and idempotency keys, the single source for API and simulator;
   - `src/core/types.ts`: the `computeRace()` signature and exclusion reasons;
   - `docs/DECISIONS.md`: every dispute resolved in writing, used as the spec;
   - `AGENTS.md`: ownership of each directory, rules, definition of done.
   Reason: parallel agents only work if they cannot disagree on the interface. Ambiguity is
   resolved once, by a human-reviewed document, not three times by three agents.

2. **Three agents in parallel, disjoint files:**

   | agent | owns | key instruction |
   |---|---|---|
   | core | `src/core/` | pure function, exact algorithm for clock segments and bounds, a named test per dispute |
   | service | `src/db`, `src/http`, `src/server.ts`, Docker | race-safe idempotent insert, integration test against a throwaway Postgres |
   | simulator | `src/simulator/` | **must not import the core**: computes expected results from its own ground truth |

   The simulator rule is the main quality device: the e2e check compares two independent
   implementations of the scoring rules (core vs. simulator ground truth), so a shared bug cannot hide.
   Agents were told not to commit; the orchestrator reviewed each piece and committed it separately.

3. **Review and integration by the orchestrator:** read every report and the core code, re-ran
   all tests, then ran `test/e2e.sh` (written by the orchestrator while the agents worked).

## What the review caught or the agents pushed back on

- Core agent rejected one instruction: "keep the first of two events with the same seq" would make
  the result depend on arrival order. It keeps a deterministic choice instead. Accepted.
- Service agent found the busybox `wget` healthcheck resolves `localhost` to IPv6 and never passed;
  switched to `127.0.0.1`. It also found port 8080 taken on the dev machine → `APP_PORT`.
- Simulator agent made ring and timer ids unique per race: reusing them would collide on dedup keys
  (409) and on ring replacements, which apply across races by design.
- Orchestrator: local agent-tooling state files got into the first commit; removed in the next one.
- Gaps the agents reported in DECISIONS (unverified arrivals at a loft with two timers, unknown-ring
  warnings when `race_id` is untrusted) are listed in the README under "What is missing".

## Verification used

- `npx tsc --noEmit`, `npm test` (core 22, simulator 12, http/db 13 tests).
- `test/e2e.sh`: 10 races × faults (outages with and without clock checks, double outages, late ring
  chains, silent-then-burst timers, duplicates) → `10 OK, 0 MISMATCH`; replay → no change;
  `down`/`up` → results identical.

## Prompts

The full prompts given to the agents are in [docs/agents/](agents/). They reference `AGENTS.md`
and `DECISIONS.md` rather than repeating them.
