/**
 * ZP3: how long the poller leaves Zuppler's order search alone after a 429.
 *
 * ZP2 ended the run on a 429, but the next cron run (a minute later) asked
 * again, so a blocked search was still called 1,440 times a day. Now a 429
 * blocks the search for the longer of Zuppler's Retry-After and our own
 * backoff (5, 10, 20, 40, 60 min, with jitter), stored in
 * zuppler_poller_state (migration 083) so every later run sees it. Only the
 * search waits: orders we already hold are still re-read (ZE1's limited pass),
 * and the webhook and the order email are untouched.
 *
 * Pure; lib/zuppler-poll.ts applies it and lib/zuppler-poll-store.ts stores it.
 */

export const COOLDOWN_BASE_MS = 5 * 60_000;
export const COOLDOWN_CAP_MS = 60 * 60_000;
/** Up to this share of a step is added (or, at the cap, taken off) at random. */
export const COOLDOWN_JITTER = 0.2;
/** A Retry-After longer than this is treated as this: one bad header must not stop the search for good. */
export const RETRY_AFTER_CAP_MS = 24 * 3600_000;
/** After a recovery, one sweep per run for this long. */
export const RAMP_MS = 60 * 60_000;

export interface SearchCooldown {
  blockedUntil: number | null;
  /** Runs in a row that ended in a 429. */
  streak: number;
  recoveredAt: number | null;
}

/** 5, 10, 20, 40, 60, 60... minutes with jitter; always between 5 and 60. */
export function cooldownBackoffMs(streak: number, random: () => number = Math.random): number {
  const step = COOLDOWN_BASE_MS * 2 ** Math.min(20, Math.max(0, streak - 1));
  const jitter = COOLDOWN_JITTER * random();
  return Math.round(step >= COOLDOWN_CAP_MS ? COOLDOWN_CAP_MS * (1 - jitter) : Math.min(COOLDOWN_CAP_MS, step * (1 + jitter)));
}

/** The state after one more run that ended in a 429. */
export function cooldownAfter429(prev: SearchCooldown, retryAfterMs: number | null | undefined, now: number, random: () => number = Math.random): SearchCooldown {
  const streak = prev.streak + 1;
  const asked = Math.min(RETRY_AFTER_CAP_MS, Math.max(0, retryAfterMs ?? 0));
  return { blockedUntil: now + Math.max(asked, cooldownBackoffMs(streak, random)), streak, recoveredAt: null };
}

export const searchBlocked = (c: SearchCooldown | null | undefined, now: number): boolean => c?.blockedUntil != null && c.blockedUntil > now;

/** One sweep per run: while trying again after a block, and for the first hour after it worked. */
export function searchRamping(c: SearchCooldown | null | undefined, now: number): boolean {
  if (!c) return false;
  return c.streak > 0 || (c.recoveredAt != null && now - c.recoveredAt < RAMP_MS);
}
