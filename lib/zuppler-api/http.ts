/**
 * Shared HTTP plumbing for the Zuppler API client (ZA1): typed errors, token
 * redaction, a per-call timeout and the retry classifier.
 *
 * Every error message that leaves lib/zuppler-api/ goes through redact(), so
 * a token can't reach a log line, a thrown error, zuppler_poll_runs.error or
 * zuppler_api_tokens.last_error even if Zuppler echoes it back.
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** A Zuppler call refused our credentials, after the one permitted refresh. */
export class ZupplerAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZupplerAuthError";
  }
}

/** The response was not the shape ZA0 recorded. Fail closed: ingest nothing from this read. */
export class ZupplerShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZupplerShapeError";
  }
}

/**
 * Non-2xx / network / timeout after retries. `status` is null for network
 * errors and timeouts. `retryAfterMs` (ZP3): how long the answer's Retry-After
 * asked us to wait, null when it didn't say.
 */
export class ZupplerHttpError extends Error {
  constructor(message: string, readonly status: number | null, readonly retryAfterMs: number | null = null) {
    super(message);
    this.name = "ZupplerHttpError";
  }
}

/** ZP3: Retry-After as milliseconds from now. Seconds or an HTTP date; a past date is 0; anything else is null. */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | null {
  const v = (value ?? "").trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  // An HTTP date names a month; Date.parse alone would also accept "-5" or "1.5" as a date.
  if (!/[a-z]{3}/i.test(v)) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - now) : null;
}

const RATE_LIMIT_HEADER = /^(retry-after|(x-)?rate-?limit(-[a-z0-9-]+)?)$/i;

/** ZP3: the answer's rate-limit headers, and no others, for the log. Values redacted and cut. */
export function rateLimitHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (RATE_LIMIT_HEADER.test(name)) out[name.toLowerCase()] = redact(value).slice(0, 100);
  });
  return out;
}

const TOKENISH = /\b(?:Bearer\s+)?[A-Za-z0-9_\-]{24,}\b/g;

/**
 * Removes every known secret and anything token-shaped (24+ url-safe chars)
 * from a message. Over-redacts on purpose: uuids are 36 chars with dashes and
 * survive as fragments, which is fine for a log line.
 */
export function redact(message: string, secrets: readonly (string | null | undefined)[] = []): string {
  let out = String(message ?? "");
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join("<redacted>");
  return out.replace(TOKENISH, (m) => (/^[0-9a-f-]{36}$/i.test(m) ? m : "<redacted>")).slice(0, 300);
}

export const CALL_TIMEOUT_MS = 10_000;
export const MAX_TRIES = 3;

/** 429, 5xx and network/timeout are worth another try; any other status is final. */
export function isRetryable(status: number | null): boolean {
  return status === null || status === 429 || (status >= 500 && status <= 599);
}

/** Exponential backoff with full jitter: try 1 -> up to 500 ms, try 2 -> up to 1 s, ... capped at 4 s. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(4_000, 500 * 2 ** Math.max(0, attempt - 1));
  return Math.floor(random() * ceiling);
}

/** fetch with an AbortController timeout. A timeout surfaces as ZupplerHttpError(status null). */
export async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs = CALL_TIMEOUT_MS
): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: ac.signal });
  } catch (err: any) {
    const why = err?.name === "AbortError" ? `timeout after ${timeoutMs} ms` : `network: ${err?.message ?? err}`;
    throw new ZupplerHttpError(why, null);
  } finally {
    clearTimeout(timer);
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
