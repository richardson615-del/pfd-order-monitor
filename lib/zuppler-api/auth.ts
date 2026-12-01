/**
 * Zuppler API sign-in + refresh for the bridge's own Zuppler user (ZA1, path A).
 *
 * ZA0 (docs/reports/2026-12-zuppler-api-probe.md):
 *   POST https://users-api5.zuppler.com/v5/get_auth_token {email, password}
 *   POST https://users-api5.zuppler.com/v5/refresh_token  {refresh_token}
 *   -> oauth_token (opaque, 24 h), refresh_token (30 days), token_expires_at,
 *      refresh_token_expires_at (epoch seconds).
 * The token goes out as `Authorization: Bearer <oauth_token>`.
 *
 * Rules (brief §ZA1):
 *  - refresh at 80% of the token's lifetime;
 *  - single flight: one in-process promise AND a DB lease, so parallel crons
 *    never sign in twice; a run that loses the lease waits for the winner's
 *    token instead of signing in itself;
 *  - on a 401 refresh once, then fail;
 *  - never return, log or print a token outside this module's callers'
 *    Authorization header. Every error message is redacted.
 *
 * Env (names only): ZUPPLER_API_USER, ZUPPLER_API_PASSWORD. Both unset ->
 * ZupplerAuthError("not configured"); nothing else breaks.
 */
import {
  fetchWithTimeout,
  redact,
  ZupplerAuthError,
  ZupplerHttpError,
  ZupplerShapeError,
  sleep as realSleep,
  type FetchLike,
} from "./http";

export const USERS_API = "https://users-api5.zuppler.com/v5";
/** ZA0 measured 24 h; used only when a response carries no expiry. */
export const DEFAULT_LIFETIME_MS = 24 * 3600_000;
export const REFRESH_AT_FRACTION = 0.8;
/** Never use a token in its last minute, whatever the fraction says. */
export const EXPIRY_MARGIN_MS = 60_000;
export const LEASE_MS = 30_000;
/** A run that lost the lease re-reads this often, this many times, for the winner's token. */
export const LEASE_WAIT_MS = 1_000;
export const LEASE_WAIT_TRIES = 8;

export interface StoredTokens {
  accessToken: string | null;
  refreshToken: string | null;
  /** epoch ms */
  expiresAt: number | null;
  refreshExpiresAt: number | null;
  refreshedAt: number | null;
  consecutiveFailures: number;
}

export interface NewTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  refreshExpiresAt: number | null;
  refreshedAt: number;
  obtainedBy: "password" | "refresh";
}

/** Persistence for the one token row. The Supabase implementation is ./token-store.ts. */
export interface TokenStore {
  read(): Promise<StoredTokens>;
  /** Stores new tokens, clears the failure streak and the lease. */
  save(t: NewTokens): Promise<void>;
  /** Records a redacted failure reason, bumps the streak, clears the lease. Returns the new streak. */
  recordFailure(reason: string, nowMs: number): Promise<number>;
  /** Takes the lease if it is free or expired. True when this owner now holds it. */
  tryLock(owner: string, nowMs: number, untilMs: number): Promise<boolean>;
  unlock(owner: string): Promise<void>;
}

export interface AuthDeps {
  fetch: FetchLike;
  store: TokenStore;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  user?: string | null;
  password?: string | null;
  /** Lease owner id; defaults to a random per-instance id. */
  owner?: string;
}

/** Is the stored access token due for replacement at `now`? */
export function refreshDue(t: Pick<StoredTokens, "accessToken" | "expiresAt" | "refreshedAt">, now: number): boolean {
  if (!t.accessToken || !t.expiresAt) return true;
  if (now >= t.expiresAt - EXPIRY_MARGIN_MS) return true;
  const issued = t.refreshedAt ?? t.expiresAt - DEFAULT_LIFETIME_MS;
  const lifetime = Math.max(0, t.expiresAt - issued);
  return now >= issued + REFRESH_AT_FRACTION * lifetime;
}

/** Epoch seconds, epoch ms or an ISO string -> epoch ms; null when unreadable. */
export function toEpochMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v < 1e11 ? v * 1000 : v;
  if (typeof v === "string" && v.trim()) {
    if (/^\d+$/.test(v.trim())) return toEpochMs(Number(v.trim()));
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/**
 * Reads a sign-in / refresh response. Accepts the ZA0 field names and the
 * common alternatives, at the top level or under `user` / `data`. A response
 * without an access token is a shape surprise, never a silent success.
 */
export function parseTokenResponse(json: unknown, now: number, obtainedBy: NewTokens["obtainedBy"]): NewTokens {
  const roots = [json, (json as any)?.user, (json as any)?.data, (json as any)?.data?.user].filter(
    (x) => x && typeof x === "object"
  ) as Record<string, unknown>[];
  const pick = (...keys: string[]) => {
    for (const r of roots) for (const k of keys) if (r[k] != null && r[k] !== "") return r[k];
    return null;
  };
  const access = pick("oauth_token", "access_token", "auth_token", "token");
  if (typeof access !== "string" || access.length < 8) {
    throw new ZupplerShapeError(`token response has no access token (keys: ${roots.flatMap((r) => Object.keys(r)).slice(0, 20).join(",")})`);
  }
  const refresh = pick("refresh_token");
  const expiresIn = pick("expires_in");
  const expiresAt =
    toEpochMs(pick("token_expires_at", "expires_at", "oauth_token_expires_at")) ??
    (typeof expiresIn === "number" ? now + expiresIn * 1000 : null) ??
    now + DEFAULT_LIFETIME_MS;
  return {
    accessToken: access,
    refreshToken: typeof refresh === "string" && refresh.length >= 8 ? refresh : null,
    expiresAt,
    refreshExpiresAt: toEpochMs(pick("refresh_token_expires_at", "refresh_expires_at")),
    refreshedAt: now,
    obtainedBy,
  };
}

export class ZupplerAuth {
  private readonly fetch: FetchLike;
  private readonly store: TokenStore;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly user: string | null;
  private readonly password: string | null;
  private readonly owner: string;
  private inflight: Promise<string> | null = null;

  constructor(deps: AuthDeps) {
    this.fetch = deps.fetch;
    this.store = deps.store;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? realSleep;
    this.user = deps.user === undefined ? process.env.ZUPPLER_API_USER ?? null : deps.user;
    this.password = deps.password === undefined ? process.env.ZUPPLER_API_PASSWORD ?? null : deps.password;
    this.owner = deps.owner ?? `run-${Math.random().toString(36).slice(2, 10)}`;
  }

  configured(): boolean {
    return Boolean(this.user && this.password);
  }

  /** A usable access token, refreshing first when due. */
  async getToken(): Promise<string> {
    const t = await this.store.read();
    if (t.accessToken && !refreshDue(t, this.now())) return t.accessToken;
    return this.singleFlight(null);
  }

  /** After a 401: a token other than `rejected`, refreshing unless another run already did. */
  async replaceRejected(rejected: string): Promise<string> {
    return this.singleFlight(rejected);
  }

  private singleFlight(rejected: string | null): Promise<string> {
    if (!this.inflight) {
      this.inflight = this.obtain(rejected).finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  private usable(t: StoredTokens, rejected: string | null): boolean {
    return Boolean(t.accessToken) && t.accessToken !== rejected && !refreshDue(t, this.now());
  }

  private async obtain(rejected: string | null): Promise<string> {
    const now = this.now();
    if (!(await this.store.tryLock(this.owner, now, now + LEASE_MS))) {
      // Another run is signing in. Wait for its token rather than racing it.
      for (let i = 0; i < LEASE_WAIT_TRIES; i++) {
        await this.sleep(LEASE_WAIT_MS);
        const t = await this.store.read();
        if (this.usable(t, rejected)) return t.accessToken as string;
      }
      throw new ZupplerAuthError("Zuppler sign-in is held by another run and produced no token");
    }

    try {
      // The lease may have been freed by a run that just stored a fresh token.
      const current = await this.store.read();
      if (this.usable(current, rejected)) {
        await this.store.unlock(this.owner);
        return current.accessToken as string;
      }

      let fresh: NewTokens | null = null;
      let refreshProblem: string | null = null;
      const refreshOk =
        current.refreshToken && (!current.refreshExpiresAt || current.refreshExpiresAt > this.now() + EXPIRY_MARGIN_MS);
      if (refreshOk) {
        try {
          fresh = await this.call("/refresh_token", { refresh_token: current.refreshToken }, "refresh");
        } catch (err: any) {
          refreshProblem = err?.message ?? String(err);
        }
      }
      if (!fresh) {
        if (!this.configured()) {
          throw new ZupplerAuthError(
            `Zuppler API user not configured (ZUPPLER_API_USER / ZUPPLER_API_PASSWORD)${refreshProblem ? `; refresh failed: ${refreshProblem}` : ""}`
          );
        }
        fresh = await this.call("/get_auth_token", { email: this.user, password: this.password }, "password");
      }
      await this.store.save(fresh);
      return fresh.accessToken;
    } catch (err: any) {
      const reason = this.clean(err?.message ?? String(err));
      await this.store.recordFailure(reason, this.now()).catch(() => 0);
      if (err instanceof ZupplerAuthError) throw new ZupplerAuthError(reason);
      throw new ZupplerAuthError(`Zuppler sign-in failed: ${reason}`);
    }
  }

  private async call(path: string, body: Record<string, unknown>, how: NewTokens["obtainedBy"]): Promise<NewTokens> {
    const res = await fetchWithTimeout(this.fetch, `${USERS_API}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new ZupplerHttpError(`${path} answered ${res.status}`, res.status);
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new ZupplerShapeError(`${path} answered non-JSON`);
    }
    return parseTokenResponse(json, this.now(), how);
  }

  /** Redacts the password, the user and anything token-shaped. */
  clean(message: string): string {
    return redact(message, [this.password, this.user]);
  }
}

/**
 * Runs `call` with a token; on 401 replaces the token once and retries; a
 * second 401 is a ZupplerAuthError. The token is handed only to `call`.
 */
export async function withAuthRetry(auth: ZupplerAuth, call: (token: string) => Promise<Response>): Promise<Response> {
  const token = await auth.getToken();
  const first = await call(token);
  if (first.status !== 401) return first;
  const next = await auth.replaceRejected(token);
  const second = await call(next);
  if (second.status === 401) throw new ZupplerAuthError("Zuppler refused a freshly obtained token (401 after refresh)");
  return second;
}
