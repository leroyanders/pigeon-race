# Decisions and assumptions

The organisers do not answer questions, so every ambiguity in the brief is resolved here.
Each item: the decision, and why. Items marked **[A]** are assumptions about the world that the brief does not state.

## 1. Architecture: store raw events, compute results on read

Events arrive in any order, duplicated, and hours late. Any incremental "update the leaderboard
on each event" approach has to handle every reordering case and repair state when an old
`power_on` or `ring_replaced` shows up late. Instead:

- `POST /events` validates and appends the event to one append-only table (`events`, JSONB payload).
- `GET /races/{id}/results` loads the race, all timer events and all ring replacements, and runs a
  **pure function** `computeRace()` (in `src/core`) over them.

Consequences:
- Order of arrival never matters: the same set of events always gives the same result.
- A late event fixes the result automatically on the next read. Results are eventually correct.
- The hard logic is a pure function with no I/O: it is tested with plain unit tests.
- Cost: every read recomputes. A village club has dozens of birds and a few timers; this is
  milliseconds. If it ever mattered, cache by `max(events.id)`. Deliberately not done.

## 2. Idempotency and duplicates

Key per event (`dedupKey` in `src/protocol.ts`), unique index in the DB:

| event | key |
|---|---|
| timer events | `timer:{timer_id}:{seq}` (the brief says this pair is unique) |
| `race` | `race:{race_id}` |
| `ring_replaced` | `ring:{old_ring}` |

- Same key, identical payload → `200` (a retry, no-op).
- Same key, **different** payload → `409 Conflict`, the stored event is kept. A retry is never
  different; a different payload means a bug or tampering, and silently overwriting history is worse
  than rejecting. Correcting a race means a new `race_id`.
- Newly stored → `201`. Invalid → `400` with the reason. Both 200 and 201 are 2xx, so senders stop retrying.

## 3. Timer clocks (the main dispute)

Per timer, events are ordered by `seq` (it increases with real time within one timer).
The `seq` sequence is cut into **segments** by `power_on` events.

- **Segment 0** (before the first `power_on`): the clock is correct. Offset = 0.
- **Segment k ≥ 1** (after a `power_on`): the clock was reset to an unknown value but runs at the correct
  rate. The offset is unknown until a `clock_check` with a seq inside this segment arrives:
  `offset = true_time − clock`. Corrected time of any event in the segment = `clock + offset`.
  This also applies to arrivals **before** the `clock_check` within the same segment: the rate is correct,
  so one check fixes the whole segment.
- Several `clock_check` in one segment must agree (rate is correct). If they disagree by more than 1 s,
  we use the first one by seq and add a warning.
- A `clock_check` in segment 0 is used as a consistency check only (warn if offset ≠ 0).

**Arrivals in a segment without a `clock_check` have no true time.** We do not guess.
We still use seq ordering to bound them: the true time of such an arrival lies between the nearest
earlier-seq and later-seq events of the same timer that do have a known true time.

## 4. Which arrival counts

For each entry (bird), the candidate arrivals are all arrivals whose ring maps to the entry (see 5),
from any timer, regardless of the arrival's `race_id`. **[A]** The timer tags `race_id` itself and
its value is not trusted; the ring and the time decide.

- Arrivals with true time ≤ `release_at` are ignored (bird sat in the loft before basketing).
- The counted arrival is the **first** arrival after release. Repeat arrivals are ignored.
- If an unverified arrival (section 3) may be the first post-release arrival, the bird's time is
  unknown: the bird is **excluded** with reason `time_unverified` (or `release_order_unknown` if
  we cannot even tell it was after release). We do not fall back to a later verified arrival,
  because that would give the bird a slower time than it really flew, and we do not guess a faster one.
  The judge sees it in the report and the result fixes itself when the `clock_check` arrives.
- Arrivals of rings not in `entries` (after ring mapping) are ignored and listed as warnings.

## 5. Ring replacements

`ring_replaced(old, new)` links two ring numbers of the same bird. Links form chains
(A→B, later B→C). We build connected components of rings (union-find); an arrival matches an
entry if its ring is in the same component as the entry ring. Order and timing of replacements
do not matter, a late `ring_replaced` fixes past races on the next read.

- **[A]** Ring numbers are never reused for another bird.
- If two entries of one race end up in the same component, both are excluded (`ambiguous_ring`).
- If the owner never sends `ring_replaced`, arrivals of the new ring look like an unknown bird.
  We cannot fix that; it is listed in warnings so the judge can ask the owner.

## 6. Speed and output

- Flight time = first counted arrival true time − `release_at`, in milliseconds.
- Distance = `distances_m[entry.loft_id]`. Missing → excluded (`no_distance`).
- `speed_m_per_min = round(distance_m * 60000 / flight_ms, 2)`, half away from zero.
- Sorted by speed descending; ties by ring ascending (deterministic).
- `GET /races/{id}/results` returns exactly the protocol list. Unknown race → `404`.
- `GET /races/{id}/report` (extra) returns `{results, excluded, warnings}` for the judge.

## 7. Things we know we cannot detect

- **Bird recorded at someone else's loft.** The protocol has no `timer_id → loft_id` mapping, so
  we trust that a timer records its own loft. **[A]** A loft may have several timers.
- **Missing events.** If a `power_on` has not arrived yet, later arrivals are treated as segment 0.
  When it arrives the result corrects itself. Gaps in `seq` per timer are reported as warnings
  so the judge knows the result may still change. **[A]** seq gaps are not treated as errors because
  we do not know where a timer's seq starts.
- **Timer cheating** (a tampered device sending a fake earlier `clock`). Out of scope for 4 hours;
  see "What is missing" in the README.
