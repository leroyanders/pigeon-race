You are implementing the pure scoring core of a take-home project (pigeon race scorer, Tech Lead test, 4-hour budget overall). Repo: /Users/leroyanders/Personal/pigeon-race (TypeScript, ESM, Node 20 locally, vitest, deps already installed — do not run npm install).

Read first, fully: AGENTS.md, docs/DECISIONS.md (THE SPEC), src/protocol.ts, src/core/types.ts. Do not edit those files. Other agents are working in parallel on src/db, src/http, src/server.ts, src/simulator, Dockerfile, docker-compose.yml — do not touch them. Do not commit.

## Deliverable
1. `src/core/computeRace.ts` exporting `export const computeRace: ComputeRace` (type from ./types.js). Pure: no I/O, no Date.now(), deterministic.
2. `src/core/computeRace.test.ts` — vitest, one clearly named test (or describe block) per dispute below. Build events with small helper factories in the test file.

## Algorithm (implements DECISIONS.md sections 3–6; follow it exactly)
Parse every ISO timestamp to epoch ms once (Date.parse).

**Per timer (group timerEvents by timer_id, sort by seq; if two events share timer_id+seq keep the first and warn):**
- Segment index starts at 0; each `power_on` starts a new segment (the power_on event itself belongs to the new segment).
- Segment 0 offset = 0. Segment k≥1 offset = true_time − clock of the first clock_check (by seq) in that segment; undefined if none. If other clock_checks in the same segment disagree by >1000 ms, warn. A clock_check in segment 0 with |offset| > 1000 ms → warn (still offset 0).
- trueTime(event) = clock + offset when offset known, else unknown.
- For an event with unknown trueTime, bounds: lo = trueTime of the nearest earlier-seq event of the SAME timer with known trueTime (−Infinity if none); hi = trueTime of nearest later-seq known event (+Infinity if none). Exact events: lo = hi = trueTime.
- Warn about seq gaps per timer (e.g. "timer T1: seq gap 4..6"), compactly.

**Ring mapping:** union-find over all ringReplacements (old_ring ∪ new_ring). An arrival maps to entry E if find(arrival.ring) === find(E.ring). If two entries of this race share a component, both excluded `ambiguous_ring`. Arrivals (regardless of their race_id field — DECISIONS §4 says race_id on arrivals is not trusted) whose ring component matches no entry: ignore, but add ONE warning listing unknown rings seen at timers whose time window plausibly relates to this race (simplest acceptable: rings of arrivals whose race_id equals this race_id and that match no entry).

**Per entry:**
- If `distances_m[loft_id]` missing → excluded `no_distance`.
- Candidates = arrivals mapped to this entry, as intervals [lo, hi].
- Drop candidates with hi <= release.
- E = min exact trueTime among remaining exact candidates with trueTime > release (Infinity if none).
- Inexact candidate "matters" if hi > release AND lo < E. If any matters → excluded: reason `release_order_unknown` if that candidate has lo <= release, else `time_unverified` (if several, prefer release_order_unknown). Include a short detail (timer_id, seq).
- Else if E === Infinity → excluded `no_arrival`.
- Else flight_ms = E − release; speed = Math.round(distance_m * 6_000_000 / flight_ms) / 100 (this is m/min rounded to 2 dp; computing ×100 in one division avoids float drift). Guard flight_ms > 0 (it is, since E > release).
- results sorted by speed desc, then ring asc. `ring` in output = the entry ring.
- excluded sorted by ring.

## Required tests (at least)
1. Happy path: 3 birds, different lofts/distances, correct order and rounding (check one value by hand, e.g. 50_000 m in 40 min → 1250).
2. Rounding: a value that would mis-round with naive float math, two decimals.
3. Duplicates: the same arrival event twice (same timer_id+seq) changes nothing.
4. Order independence: shuffle input arrays (several permutations) → identical report.
5. Pre-release arrivals ignored; repeat arrivals → first post-release counts.
6. Unentered ring ignored and warned.
7. Power outage + clock_check: timer resets to 2000-01-01T00:00:00Z at power_on; arrival in that segment BEFORE the clock_check (by seq) is corrected using the later check; result correct.
8. Power outage without clock_check, bird's first post-release arrival in unverified segment → excluded (time_unverified when a verified post-release event precedes it in seq; release_order_unknown when only pre-release events precede it).
9. Unverified arrival that is provably before release (hi <= release, e.g. a verified event after it with true time before release) → dropped, a later verified arrival counts.
10. Unverified repeat arrival after a verified first arrival does not affect the result.
11. Two outages: segment 1 verified, segment 2 verified with different offsets; each corrected by its own check.
12. Ring replaced: entry registered with ring A, timer saw ring B, ring_replaced A→B (and a chain A→B→C with arrival C) → counted under ring A. Without ring_replaced → no_arrival + warning about unknown ring.
13. Ambiguous ring: two entries linked by a chain → both excluded.
14. Missing distance → no_distance.
15. Arrival's race_id differs from race but ring+time fit → still counted (document why in test name).
16. Multi-timer: same bird recorded by two timers (a loft with two timers) → earliest counts.

## Done when
`npx tsc --noEmit` passes (other agents' files may be mid-edit; ensure YOUR files have no errors, and say so) and `npx vitest run src/core` passes.

Report back (under 300 words): file list, test count, any place you deviated from or found a gap/contradiction in DECISIONS.md (be specific), anything undone.
