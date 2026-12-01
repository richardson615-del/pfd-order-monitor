/**
 * ZupplerOrderSource (ZA1): the one interface the poller (ZA2) and anything
 * after it talks to. Today it is a Zuppler user session (path A, ZA0); if
 * Zuppler later issues a partner token, a new implementation of this
 * interface swaps in and no caller changes.
 *
 *   search  orders-api5 /v6/search, authenticated, fail-closed (./search.ts)
 *   load    the existing LoadOrder GraphQL call (lib/zuppler-mapper.ts
 *           fetchZupplerOrder) - unauthenticated, unchanged
 */
import { fetchZupplerOrder } from "../zuppler-mapper";
import { ZupplerAuth } from "./auth";
import { searchOrders, type SearchParams, type SearchResult } from "./search";
import { supabaseTokenStore } from "./token-store";
import type { FetchLike } from "./http";

export interface ZupplerOrderSource {
  /** False when the bridge's Zuppler user isn't configured: the poller must not run. */
  configured(): boolean;
  search(params: SearchParams): Promise<SearchResult>;
  load(orderUuid: string): Promise<any>;
}

export function zupplerApiSource(
  opts: { fetch?: FetchLike; auth?: ZupplerAuth } = {}
): ZupplerOrderSource {
  const fetchImpl: FetchLike = opts.fetch ?? ((u, i) => fetch(u, i));
  let auth = opts.auth ?? null;
  const getAuth = () => (auth ??= new ZupplerAuth({ fetch: fetchImpl, store: supabaseTokenStore() }));
  return {
    configured: () => Boolean(process.env.ZUPPLER_API_USER && process.env.ZUPPLER_API_PASSWORD) || Boolean(opts.auth?.configured()),
    search: (params) => searchOrders(params, { fetch: fetchImpl, auth: getAuth() }),
    load: (uuid) => fetchZupplerOrder(uuid),
  };
}

export { ZupplerAuth, refreshDue, withAuthRetry } from "./auth";
export type { TokenStore, StoredTokens, NewTokens } from "./auth";
export { searchOrders, parseHit, parsePage, searchBody, utcNoOffset, ID_BATCH, PER_PAGE } from "./search";
export type { ZupplerSearchHit, SearchParams, SearchResult } from "./search";
export { ZupplerAuthError, ZupplerHttpError, ZupplerShapeError, redact } from "./http";
