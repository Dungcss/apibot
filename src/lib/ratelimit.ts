/**
 * In-memory rate limiting + daily token metering, keyed by user id.
 *
 * IMPORTANT — scope: this lives in the Node process. It is correct for a single
 * instance (docker compose, one `next start` node). If APIBot runs on more than
 * one node / serverless replica, swap the three Maps below for Redis:
 *   - RPM / concurrency : `ZADD` + `ZREMRANGEBYSCORE` sliding window, or a
 *                         token bucket Lua script; concurrency = a decrementable
 *                         counter with TTL as a safety net.
 *   - TPD               : `INCRBY` on key `tpd:{userId}:{utcDate}` with
 *                         `EXPIREAT` set to next UTC midnight.
 * Keep the exported signatures identical so the gateway does not change.
 *
 * Limits come from the plan (`src/lib/plans.ts`):
 *   rpm         — 0 = unlimited (platform cap of UNLIMITED_RPM applies)
 *   tpd         — 0 = unlimited tokens per day
 *   concurrency — concurrent STREAMING requests
 */

import { planOf, type Plan } from "@/lib/plans";

/** Hard platform cap when a plan says "unlimited" (protects the upstream bill). */
export const UNLIMITED_RPM = 100_000;
/** Window for the RPM limiter. */
export const WINDOW_MS = 60_000;
const SWEEP_EVERY_MS = 60_000;

type WindowState = { next: number[]; seen: number };
type TpdState = { day: number; tokens: number };
type ConcState = { active: number };

const windows = new Map<string, WindowState>();
const tpd = new Map<string, TpdState>();
const concurrency = new Map<string, ConcState>();
let lastSweep = 0;

/** UTC day index (days since epoch) — the TPD counter resets at 00:00 UTC. */
export function utcDay(now = Date.now()): number {
  return Math.floor(now / 86_400_000);
}

/** Epoch seconds at which the UTC day containing `now` ends. */
export function nextUtcMidnight(now = Date.now()): number {
  return (utcDay(now) + 1) * 86_400;
}

function sweep(now: number) {
  if (now - lastSweep < SWEEP_EVERY_MS) return;
  lastSweep = now;
  for (const [k, v] of windows) {
    if (now - v.seen > WINDOW_MS * 2 && v.next.every((t) => t <= now)) windows.delete(k);
  }
  const day = utcDay(now);
  for (const [k, v] of tpd) if (v.day !== day) tpd.delete(k);
  for (const [k, v] of concurrency) if (v.active <= 0) concurrency.delete(k);
}

export type RateLimitResult = {
  /** False when the request must be rejected with 429. */
  ok: boolean;
  /** Seconds until the next slot opens (0 when ok). */
  retryAfter: number;
  /** Requests per minute allowed by the plan. */
  limit: number;
  /** Requests still available in the current window (after this call). */
  remaining: number;
  /** Epoch seconds when the oldest request leaves the window. */
  reset: number;
};

/**
 * Sliding-window RPM check. Counts the current request when allowed.
 * Does not mutate state when denied, so a retried request is still served as
 * soon as `retryAfter` elapses.
 */
export function checkRateLimit(userId: string, plan: Plan | string, now: number = Date.now()): RateLimitResult {
  const p = typeof plan === "string" ? planOf(plan) : plan;
  const limit = p.rpm > 0 ? p.rpm : UNLIMITED_RPM;
  sweep(now);
  const state = windows.get(userId) ?? { next: [], seen: now };
  state.next = state.next.filter((t) => t > now - WINDOW_MS);
  state.seen = now;
  if (state.next.length >= limit) {
    windows.set(userId, state);
    const oldest = state.next[0] ?? now;
    const retryAfter = Math.max(1, Math.ceil((oldest + WINDOW_MS - now) / 1000));
    return { ok: false, retryAfter, limit, remaining: 0, reset: Math.ceil((oldest + WINDOW_MS) / 1000) };
  }
  state.next.push(now);
  windows.set(userId, state);
  const remaining = limit - state.next.length;
  const reset = Math.ceil(now / 1000) + Math.ceil(WINDOW_MS / 1000);
  return { ok: true, retryAfter: 0, limit, remaining, reset };
}

export type ConcurrencyResult = { ok: boolean; limit: number; active: number };

/** True when the user may open another streaming request (does not reserve). */
export function checkConcurrency(userId: string, plan: Plan | string): ConcurrencyResult {
  const p = typeof plan === "string" ? planOf(plan) : plan;
  const limit = p.concurrency > 0 ? p.concurrency : 1;
  const active = concurrency.get(userId)?.active ?? 0;
  return { ok: active < limit, limit, active };
}

/** Reserve one streaming slot for `userId`. */
export function acquireConcurrency(userId: string, plan: Plan | string): () => void {
  const p = typeof plan === "string" ? planOf(plan) : plan;
  const limit = p.concurrency > 0 ? p.concurrency : 1;
  const state = concurrency.get(userId) ?? { active: 0 };
  if (state.active >= limit) {
    // Fail soft: caller should have checked first; never deadlock by blocking.
    throw new Error(`Hết lượt request đồng thời (tối đa ${limit}).`);
  }
  state.active += 1;
  concurrency.set(userId, state);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.active = Math.max(0, state.active - 1);
    if (state.active === 0) concurrency.delete(userId);
  };
}

/** Current number of open streams (tests / diagnostics). */
export function activeStreams(userId: string): number {
  return concurrency.get(userId)?.active ?? 0;
}

/** Add tokens to today's UTC counter. */
export function recordTokens(userId: string, tokens: number): void {
  if (!Number.isFinite(tokens) || tokens <= 0) return;
  const day = utcDay();
  const state = tpd.get(userId);
  if (!state || state.day !== day) tpd.set(userId, { day, tokens: Math.round(tokens) });
  else state.tokens += Math.round(tokens);
}

/** Tokens used so far today (UTC). */
export function tokensUsedToday(userId: string, now: number = Date.now()): number {
  const state = tpd.get(userId);
  if (!state || state.day !== utcDay(now)) return 0;
  return state.tokens;
}

export type TpdResult = { ok: boolean; limit: number; used: number; remaining: number; reset: number };

/**
 * Check the daily token budget. `incoming` is the estimated prompt size of the
 * request about to be made (plus max output if known) so a huge prompt is
 * rejected before it burns upstream money.
 */
export function checkTokenBudget(userId: string, plan: Plan | string, incoming = 0, now: number = Date.now()): TpdResult {
  const p = typeof plan === "string" ? planOf(plan) : plan;
  const used = tokensUsedToday(userId, now);
  const reset = nextUtcMidnight(now);
  if (!p.tpd || p.tpd <= 0) {
    return { ok: true, limit: 0, used, remaining: Number.POSITIVE_INFINITY, reset };
  }
  const remaining = Math.max(0, p.tpd - used);
  return { ok: used + Math.max(0, incoming) <= p.tpd, limit: p.tpd, used, remaining, reset };
}

/** Standard `x-ratelimit-*` headers for a request that passed. */
export function rateLimitHeaders(r: Pick<RateLimitResult, "limit" | "remaining" | "reset">): Record<string, string> {
  return {
    "x-ratelimit-limit-requests": String(r.limit),
    "x-ratelimit-remaining-requests": String(Math.max(0, r.remaining)),
    "x-ratelimit-reset-requests": String(r.reset),
  };
}

/** Test / admin helper: wipe all limiter state. */
export function resetRateLimits(): void {
  windows.clear();
  tpd.clear();
  concurrency.clear();
  lastSweep = 0;
}

/** Debug snapshot for tests. */
export function rateLimitSnapshot(userId: string): {
  windowCount: number;
  tokensToday: number;
  active: number;
} {
  return {
    windowCount: windows.get(userId)?.next.length ?? 0,
    tokensToday: tokensUsedToday(userId),
    active: activeStreams(userId),
  };
}
