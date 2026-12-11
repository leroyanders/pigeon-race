# Instructions for AI agents working in this repo

Read `docs/DECISIONS.md` first. It is the spec. If code and DECISIONS disagree, DECISIONS wins;
if DECISIONS is wrong, say so in your report instead of silently diverging.

## Layout and ownership

| path | what | depends on |
|---|---|---|
| `src/protocol.ts` | wire schemas (zod), `dedupKey` | — (frozen contract, do not edit) |
| `src/core/` | pure `computeRace()` | protocol only. **No I/O, no DB, no Date.now()** |
| `src/db/`, `src/http/`, `src/server.ts` | Postgres store, Fastify API | protocol, core |
| `src/simulator/` | timer simulator + scenario generator with ground truth | protocol only (never imports core) |
| `test/` | e2e checks against a running stack | — |

The simulator must not import `src/core`: it produces the expected results from its own
ground truth (true flight times), so the e2e check compares two independent implementations.

## Rules

- TypeScript, ESM (`.js` suffix in relative imports), `strict`. Node 22 in Docker, ≥ 20 locally.
- Tests: vitest, files `*.test.ts` next to the code. Every dispute in DECISIONS gets a named test.
- Times inside the core are integer epoch milliseconds. Parse ISO once at the boundary.
- No new dependencies without a reason written in your report.
- Do not commit. The orchestrator reviews and commits each piece separately.
- Before reporting done: `npx tsc --noEmit` and `npx vitest run` pass.
- Report: what you built, decisions you made that DECISIONS did not cover, anything left undone.
