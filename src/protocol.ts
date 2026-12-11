// Wire protocol from the brief. Single source of truth for the API, the core and the simulator.
import { z } from "zod";

const isoUtc = z
  .string()
  .refine((s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(s) && !Number.isNaN(Date.parse(s)), {
    message: "expected ISO 8601 UTC timestamp like 2026-06-01T07:12:30Z",
  });
const id = z.string().min(1).max(200);
const seq = z.number().int().nonnegative();

export const RaceEvent = z.object({
  type: z.literal("race"),
  race_id: id,
  release_at: isoUtc,
  entries: z.array(z.object({ ring: id, loft_id: id })).min(1),
  distances_m: z.record(id, z.number().positive()),
});

export const ArrivalEvent = z.object({
  type: z.literal("arrival"),
  timer_id: id,
  seq,
  race_id: id,
  ring: id,
  clock: isoUtc,
});

export const PowerOnEvent = z.object({
  type: z.literal("power_on"),
  timer_id: id,
  seq,
  clock: isoUtc,
});

export const ClockCheckEvent = z.object({
  type: z.literal("clock_check"),
  timer_id: id,
  seq,
  clock: isoUtc,
  true_time: isoUtc,
});

export const RingReplacedEvent = z.object({
  type: z.literal("ring_replaced"),
  old_ring: id,
  new_ring: id,
});

export const Event = z.discriminatedUnion("type", [
  RaceEvent,
  ArrivalEvent,
  PowerOnEvent,
  ClockCheckEvent,
  RingReplacedEvent,
]);

export type RaceEvent = z.infer<typeof RaceEvent>;
export type ArrivalEvent = z.infer<typeof ArrivalEvent>;
export type PowerOnEvent = z.infer<typeof PowerOnEvent>;
export type ClockCheckEvent = z.infer<typeof ClockCheckEvent>;
export type RingReplacedEvent = z.infer<typeof RingReplacedEvent>;
export type TimerEvent = ArrivalEvent | PowerOnEvent | ClockCheckEvent;
export type Event = z.infer<typeof Event>;

export interface ResultRow {
  ring: string;
  speed_m_per_min: number;
}

/** Idempotency key: a repeated event with the same key and identical payload is a no-op. */
export function dedupKey(e: Event): string {
  switch (e.type) {
    case "race":
      return `race:${e.race_id}`;
    case "arrival":
    case "power_on":
    case "clock_check":
      return `timer:${e.timer_id}:${e.seq}`;
    case "ring_replaced":
      return `ring:${e.old_ring}`;
  }
}
