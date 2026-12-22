/**
 * Zuppler order search (ZA1): POST https://orders-api5.zuppler.com/v6/search.
 *
 * Shape and limits from ZA0 (docs/reports/2026-12-zuppler-api-probe.md):
 *  - body: { operator: "AND", conditions: [restaurant_id any_of, order_at
 *    in_ranges [[from, to]]], sort, page, per_page }, times as UTC wall-clock
 *    without an offset ("YYYY-MM-DDTHH:MM:SS");
 *  - response: { results: [...], pagination: { page, per_page, total } } with
 *    pagination.total ALWAYS 0 - so the last page is the first short page;
 *  - 10 restaurant ids per call worked, 50 did not -> batches of 10;
 *  - hits carry no updated_at.
 *
 * Fail closed (brief §ZA1): any non-2xx after retries, a 401 after the one
 * refresh, a malformed page or a runaway page count throws, and the caller
 * ingests NOTHING from that run - a partial read is never treated as the
 * whole truth. Customer fields in the hit (customer_name) are dropped here.
 */
import { withAuthRetry, type ZupplerAuth } from "./auth";
import {
  backoffMs,
  fetchWithTimeout,
  isRetryable,
  MAX_TRIES,
  parseRetryAfter,
  rateLimitHeaders,
  redact,
  sleep as realSleep,
  ZupplerHttpError,
  ZupplerShapeError,
  type FetchLike,
} from "./http";

export const SEARCH_URL = "https://orders-api5.zuppler.com/v6/search";
export const ID_BATCH = 10;
export const PER_PAGE = 100;
/** 100 per page x 50 = 5,000 orders in one window: past that the window is wrong, not busy. */
export const MAX_PAGES = 50;

export interface ZupplerSearchHit {
  uuid: string;
  state: string;
  restaurantId: number;
  /** ISO UTC. */
  orderAt: string;
  /** ISO UTC (Zuppler sends it without a suffix; ZA0 showed it is UTC). */
  createdAt: string | null;
  workflowId: number | null;
  workflowNodeId: string | null;
  orderType: string | null;
  /** Zuppler's order total as sent (units as Zuppler sends them). */
  total: number | null;
  channelId: number | null;
  paymentType: string | null;
}

export interface SearchParams {
  restaurantIds: readonly number[];
  from: Date;
  to: Date;
}

export interface SearchDeps {
  fetch: FetchLike;
  auth: ZupplerAuth;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export interface SearchResult {
  hits: ZupplerSearchHit[];
  /** HTTP calls made, retries included. */
  calls: number;
}

/** UTC wall-clock without an offset, exactly as the portal and ZA0 sent it. */
export function utcNoOffset(d: Date): string {
  return d.toISOString().slice(0, 19);
}

export function searchBody(restaurantIds: readonly number[], from: Date, to: Date, page: number) {
  return {
    operator: "AND",
    conditions: [
      { field: "restaurant_id", op: "any_of", value: [...restaurantIds] },
      { field: "order_at", op: "in_ranges", value: [[utcNoOffset(from), utcNoOffset(to)]] },
    ],
    sort: [{ field: "order_at", order: "desc" }],
    page,
    per_page: PER_PAGE,
  };
}

export function batches<T>(items: readonly T[], size = ID_BATCH): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const num = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return null;
};
const str = (v: unknown): string | null => (typeof v === "string" && v.length ? v : null);
/** "2026-12-01T17:34:07" (no suffix) is UTC; anything with a zone keeps it. */
const utcIso = (v: unknown): string | null => {
  const s = str(v);
  if (!s) return null;
  const withZone = /[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`;
  const t = Date.parse(withZone);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** One hit, validated. Throws ZupplerShapeError naming the field - never a value. */
export function parseHit(raw: unknown, index: number): ZupplerSearchHit {
  if (!raw || typeof raw !== "object") throw new ZupplerShapeError(`results[${index}] is not an object`);
  const r = raw as Record<string, unknown>;
  const uuid = str(r.uuid);
  if (!uuid || !UUID.test(uuid)) throw new ZupplerShapeError(`results[${index}].uuid missing or not a uuid`);
  const state = str(r.state);
  if (!state) throw new ZupplerShapeError(`results[${index}].state missing`);
  const restaurantId = num(r.restaurant_id);
  if (restaurantId == null) throw new ZupplerShapeError(`results[${index}].restaurant_id missing`);
  const orderAt = utcIso(r.order_at);
  if (!orderAt) throw new ZupplerShapeError(`results[${index}].order_at missing or unreadable`);
  return {
    uuid: uuid.toLowerCase(),
    state: state.toLowerCase(),
    restaurantId,
    orderAt,
    createdAt: utcIso(r.created_at),
    workflowId: num(r.workflow_id),
    workflowNodeId: str(r.workflow_node_id),
    orderType: str(r.order_type),
    total: num(r.total),
    channelId: num(r.channel_id),
    paymentType: str(r.payment_type),
  };
}

/** One page, validated. */
export function parsePage(json: unknown): ZupplerSearchHit[] {
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new ZupplerShapeError("search response is not an object");
  const j = json as Record<string, unknown>;
  if (!Array.isArray(j.results)) throw new ZupplerShapeError("search response has no results array");
  if (!j.pagination || typeof j.pagination !== "object") throw new ZupplerShapeError("search response has no pagination object");
  return j.results.map(parseHit);
}

async function postPage(deps: SearchDeps, body: unknown, counter: { calls: number }): Promise<unknown> {
  const sleep = deps.sleep ?? realSleep;
  let lastStatus: number | null = null;
  let retryAfterMs: number | null = null;
  let lastWhy = "";
  for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
    try {
      const res = await withAuthRetry(deps.auth, (token) => {
        counter.calls++;
        return fetchWithTimeout(deps.fetch, SEARCH_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        });
      });
      if (res.ok) {
        try {
          return await res.json();
        } catch {
          throw new ZupplerShapeError("search answered non-JSON");
        }
      }
      lastStatus = res.status;
      lastWhy = `search answered ${res.status}`;
      // ZP2: a 429 is Zuppler asking us to slow down - retrying at once only
      // spends more of the same limit. Fail the page; ZP3: the poller waits at
      // least as long as Retry-After asks (lib/zuppler-cooldown.ts).
      if (res.status === 429) {
        retryAfterMs = parseRetryAfter(res.headers.get("retry-after"), (deps.now ?? Date.now)());
        console.warn("zuppler search: rate limited", JSON.stringify(rateLimitHeaders(res.headers)));
      }
      if (res.status === 429 || !isRetryable(res.status)) break;
    } catch (err) {
      if (!(err instanceof ZupplerHttpError)) throw err; // auth / shape: final
      lastStatus = err.status;
      lastWhy = err.message;
      if (err.status === 429 || !isRetryable(err.status)) break;
    }
    if (attempt < MAX_TRIES) await sleep(backoffMs(attempt, deps.random));
  }
  throw new ZupplerHttpError(redact(lastWhy), lastStatus, retryAfterMs);
}

/**
 * Every order for these restaurants with order_at in [from, to], all pages,
 * all batches, deduped by uuid. Throws on any failure: callers must treat a
 * throw as "this run saw nothing" and ingest nothing.
 */
export async function searchOrders(params: SearchParams, deps: SearchDeps): Promise<SearchResult> {
  if (!(params.from instanceof Date) || !(params.to instanceof Date) || !(params.from < params.to)) {
    throw new Error("searchOrders: from must be before to");
  }
  const ids = [...new Set(params.restaurantIds.filter((n) => Number.isFinite(n)))];
  const counter = { calls: 0 };
  const byUuid = new Map<string, ZupplerSearchHit>();
  for (const batch of batches(ids)) {
    for (let page = 1; ; page++) {
      if (page > MAX_PAGES) throw new ZupplerShapeError(`more than ${MAX_PAGES} pages for one window - refusing a partial read`);
      const hits = parsePage(await postPage(deps, searchBody(batch, params.from, params.to, page), counter));
      for (const h of hits) byUuid.set(h.uuid, h);
      if (hits.length < PER_PAGE) break;
    }
  }
  return { hits: [...byUuid.values()], calls: counter.calls };
}
