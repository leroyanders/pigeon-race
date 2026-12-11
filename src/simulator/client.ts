// HTTP client for the simulator. Events are idempotent (DECISIONS §2), so retrying is always safe.
import type { Event } from "../protocol.js";

export interface PostOptions {
  timeoutMs?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  log?: (level: "warn" | "error", msg: string) => void;
}

export interface PostResult {
  ok: boolean;
  status: number | null; // null = gave up on network errors/timeouts
  attempts: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function describe(e: Event): string {
  switch (e.type) {
    case "race":
      return `race ${e.race_id}`;
    case "ring_replaced":
      return `ring_replaced ${e.old_ring}->${e.new_ring}`;
    default:
      return `${e.type} ${e.timer_id}#${e.seq}`;
  }
}

export function backoffMs(attempt: number, base: number, max: number): number {
  const exp = Math.min(max, base * 2 ** (attempt - 1));
  return Math.round(exp / 2 + Math.random() * (exp / 2)); // "equal jitter"
}

export async function postEvent(appUrl: string, event: Event, opts: PostOptions = {}): Promise<PostResult> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const maxAttempts = opts.maxAttempts ?? 8;
  const base = opts.baseDelayMs ?? 250;
  const maxDelay = opts.maxDelayMs ?? 10_000;
  const log = opts.log ?? ((level, msg) => console[level](msg));
  const url = `${appUrl.replace(/\/$/, "")}/events`;
  const body = JSON.stringify(event);
  let lastStatus: number | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let reason: string;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      lastStatus = res.status;
      if (res.ok) return { ok: true, status: res.status, attempts: attempt };
      const text = await res.text().catch(() => "");
      if (res.status === 409) {
        log("warn", `WARN 409 conflict for ${describe(event)}: ${text.slice(0, 200)}`);
        return { ok: false, status: 409, attempts: attempt };
      }
      if (res.status >= 400 && res.status < 500) {
        log("error", `ERROR ${res.status} for ${describe(event)}: ${text.slice(0, 300)}`);
        return { ok: false, status: res.status, attempts: attempt };
      }
      reason = `HTTP ${res.status}`;
    } catch (err) {
      lastStatus = null;
      reason = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    }
    if (attempt < maxAttempts) {
      const delay = backoffMs(attempt, base, maxDelay);
      log("warn", `WARN ${describe(event)} attempt ${attempt} failed (${reason}), retrying in ${delay} ms`);
      await sleep(delay);
    } else {
      log("error", `ERROR ${describe(event)} gave up after ${attempt} attempts (${reason})`);
    }
  }
  return { ok: false, status: lastStatus, attempts: maxAttempts };
}

/** GET JSON with timeout and the same retry policy on network errors / 5xx. */
export async function getJson(
  url: string,
  opts: PostOptions = {},
): Promise<{ status: number | null; body: unknown }> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const maxAttempts = opts.maxAttempts ?? 5;
  const base = opts.baseDelayMs ?? 250;
  const maxDelay = opts.maxDelayMs ?? 10_000;
  let last: { status: number | null; body: unknown } = { status: null, body: null };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      const text = await res.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        /* keep text */
      }
      last = { status: res.status, body };
      if (res.status < 500) return last;
    } catch {
      last = { status: null, body: null };
    }
    if (attempt < maxAttempts) await sleep(backoffMs(attempt, base, maxDelay));
  }
  return last;
}
