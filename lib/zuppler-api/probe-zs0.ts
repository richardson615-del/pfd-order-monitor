/**
 * ZS0 follow-up probe (approved by Nick 2026-12-02): the 3 read-only checks
 * from docs/reports/2026-12-zuppler-write-and-payments-probe.md "Waiting on
 * Nick", run server-side with the bridge's own Zuppler user (ZUPPLER_API_USER).
 *
 *   1. payments read, GET only: payments-api /v5/transactions and
 *      /v5/transactions/balance for 2-3 known orders (incl. #3c437f87), plus a
 *      GET introspection of the payments GraphQL (names only);
 *   2. v4 order actions: GET orders-api /v4/orders/{uuid}, keeping only
 *      actions[].name/url/method and form field NAMES (and link rel names);
 *   3. LoadOrder `Order` type field list (introspection) and a re-read of the
 *      orders' totals, next to the bridge's stored total and revision.
 *
 * Rules:
 *  - No writes of any kind. Every call goes through guardedFetch(), which
 *    allows GET, plus POST only to the orders-api5 GraphQL with a `query`
 *    (never a mutation). Any path that looks like a write (/edit, adjustments,
 *    refund, cancel, ...) is refused before the network.
 *  - Nothing from a response is kept unless it survives sanitize(): field
 *    names and types, plus values only for whitelisted status/type keys and
 *    numeric money keys. Order ids are cut to their first 8 chars. Strings
 *    shaped like an email, phone or token are dropped even when whitelisted.
 *  - The token goes only into the Authorization header of a guarded call.
 */
import { fetchWithTimeout, redact, type FetchLike } from "./http";
import type { ZupplerAuth } from "./auth";

export const PAYMENTS_API = "https://payments-api.zuppler.com";
export const ORDERS_V4 = "https://orders-api.zuppler.com/v4/orders";
export const ORDERS_GRAPHQL = "https://orders-api5.zuppler.com/graphql";
/** After this the route makes no calls at all (the probe is a one-off). */
export const PROBE_EXPIRES_AT = Date.parse("2026-12-06T00:00:00Z");
export const EDITED_ORDER_PREFIX = "3c437f87";

const WRITE_PATH = /\/(edit|adjustments?(\.json)?|refund\w*|create_\w+|update_time|cancel\w*|confirm|complete[d]?|send|assign|accept|reject|prepare|deliver\w*|charge\w*|capture|void)(\/|\?|$)/i;

export class ProbeRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProbeRefused";
  }
}

/** Throws ProbeRefused for anything that is not a plain read. Pure, so it is unit-tested. */
export function assertReadOnly(method: string, url: string, body?: string | null): void {
  const m = method.toUpperCase();
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ProbeRefused(`not a URL`);
  }
  if (WRITE_PATH.test(u.pathname)) throw new ProbeRefused(`write-looking path ${u.pathname}`);
  if (m === "GET") {
    if (body) throw new ProbeRefused("GET with a body");
    for (const v of u.searchParams.values()) {
      if (/\bmutation\b/i.test(v)) throw new ProbeRefused("mutation in a GET query");
    }
    return;
  }
  if (m === "POST" && u.origin + u.pathname === ORDERS_GRAPHQL) {
    let parsed: any;
    try {
      parsed = JSON.parse(body ?? "");
    } catch {
      throw new ProbeRefused("GraphQL body is not JSON");
    }
    const q = String(parsed?.query ?? "").trim();
    if (!/^(query\b|\{)/.test(q) || /\bmutation\b/i.test(q)) throw new ProbeRefused("GraphQL body is not a plain query");
    return;
  }
  throw new ProbeRefused(`${m} ${u.host}${u.pathname} is not allowed`);
}

export function guardedFetch(fetchImpl: FetchLike): FetchLike {
  return (url, init = {}) => {
    assertReadOnly(init.method ?? "GET", url, typeof init.body === "string" ? init.body : init.body ? "x" : null);
    return fetchImpl(url, init);
  };
}

// ---------------------------------------------------------------- sanitize

const KEEP_STRING_KEYS = new Set([
  "status", "state", "type", "kind", "payload_type", "billable_type", "currency", "transaction_type",
  "gateway", "processor", "method", "account_type", "category", "action", "result", "__typename",
]);
const KEEP_NUMBER_KEY = /^(amount|amount_cents|total|subtotal|tip|tax|delivery|balance|fee|fees|discount|service|value|count|total_count|total_entries|page|per_page|pages|total_pages|included_tax|hidden|refunded|captured|authorized|debit|credit)$/i;
const PII_STRING = /@|\+?\d[\d\s().-]{8,}\d|[A-Za-z0-9_\-]{24,}/;

/**
 * Shape of a JSON value: objects -> {key: shape}, arrays -> {count, of},
 * scalars -> their type name, unless the key is whitelisted (then the value,
 * if it is not PII-shaped). Depth-capped.
 */
export function sanitize(value: unknown, key = "", depth = 0): unknown {
  if (depth > 6) return "…";
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    return { count: value.length, of: value.length ? mergeShapes(value.slice(0, 20).map((v) => sanitize(v, key, depth + 1))) : null };
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 80)) out[k] = sanitize(v, k, depth + 1);
    return out;
  }
  if (typeof value === "number") return KEEP_NUMBER_KEY.test(key) ? value : "number";
  if (typeof value === "boolean") return KEEP_STRING_KEYS.has(key) || /^(is_|has_)|ed$/.test(key) ? value : "boolean";
  if (typeof value === "string") {
    if (KEEP_STRING_KEYS.has(key) && value.length <= 40 && !PII_STRING.test(value)) return value;
    return "string";
  }
  return typeof value;
}

/** Keeps the distinct status-like values seen across array elements instead of only the first. */
function mergeShapes(shapes: unknown[]): unknown {
  const first = shapes[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) {
    const distinct = [...new Set(shapes.map((s) => JSON.stringify(s)))];
    return distinct.length === 1 ? first : distinct.slice(0, 8).map((s) => JSON.parse(s));
  }
  const out: Record<string, unknown> = {};
  for (const s of shapes) {
    if (!s || typeof s !== "object") continue;
    for (const [k, v] of Object.entries(s as Record<string, unknown>)) {
      if (!(k in out)) out[k] = v;
      else if (typeof v !== "object" && JSON.stringify(out[k]) !== JSON.stringify(v)) {
        const prev = Array.isArray(out[k]) ? (out[k] as unknown[]) : [out[k]];
        if (!prev.some((p) => JSON.stringify(p) === JSON.stringify(v))) out[k] = [...prev, v].slice(0, 8);
      }
    }
  }
  return out;
}

/** `https://…/v4/orders/<uuid>/x?token=…` -> `/v4/orders/{uuid}/x` (host kept, ids and query dropped). */
export function cleanUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return null;
  let u: URL;
  try {
    u = new URL(raw, "https://orders-api.zuppler.com");
  } catch {
    return "unparseable";
  }
  const path = u.pathname
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "{uuid}")
    .replace(/\/\d+(?=\/|\.|$)/g, "/{id}")
    .replace(/[A-Za-z0-9_\-]{24,}/g, "{token}");
  return `${u.host}${path}${u.search ? " (+query: " + [...u.searchParams.keys()].join(",") + ")" : ""}`;
}

/** Field NAMES of an action's form, wherever Zuppler puts them. Values are never read. */
export function formFieldNames(action: any): string[] {
  const names = new Set<string>();
  const visit = (node: any, depth: number) => {
    if (!node || depth > 4) return;
    if (Array.isArray(node)) {
      for (const n of node) {
        if (n && typeof n === "object" && typeof n.name === "string") names.add(n.name);
        else if (typeof n === "string") names.add(n);
        if (n && typeof n === "object") visit(n.fields ?? n.inputs ?? n.params ?? null, depth + 1);
      }
      return;
    }
    if (typeof node === "object") {
      for (const k of Object.keys(node)) names.add(k);
    }
  };
  for (const key of ["fields", "form", "inputs", "params", "parameters", "properties", "schema"]) {
    const v = action?.[key];
    if (v == null) continue;
    if (key === "form" && v && typeof v === "object" && !Array.isArray(v)) {
      visit(v.fields ?? v.inputs ?? v.params ?? v.properties ?? v, 0);
    } else if (key === "schema" && v && typeof v === "object") {
      visit(v.properties ?? v, 0);
    } else visit(v, 0);
  }
  return [...names].filter((n) => n.length <= 60).slice(0, 40);
}

export interface V4Summary {
  actions: { name: string | null; method: string | null; url: string | null; actionKeys: string[]; fieldNames: string[] }[];
  links: { rel: string; method: string | null; url: string | null }[];
  topKeys: string[];
}

/** Only actions[].name/url/method + form field names, and link rels. Everything else in the order is dropped. */
export function summarizeV4(json: any): V4Summary {
  const root = json?.order && typeof json.order === "object" ? json.order : json;
  const rawActions: any[] = Array.isArray(root?.actions)
    ? root.actions
    : root?.actions && typeof root.actions === "object"
      ? Object.entries(root.actions).map(([name, a]: [string, any]) => ({ name, ...(a && typeof a === "object" ? a : {}) }))
      : [];
  const actions = rawActions.slice(0, 40).map((a) => ({
    name: typeof a?.name === "string" ? a.name.slice(0, 60) : typeof a?.id === "string" ? a.id.slice(0, 60) : null,
    method: typeof a?.method === "string" ? a.method.toUpperCase().slice(0, 10) : null,
    url: cleanUrl(a?.url ?? a?.href),
    actionKeys: a && typeof a === "object" ? Object.keys(a).slice(0, 30) : [],
    fieldNames: formFieldNames(a),
  }));
  const rawLinks = root?.links;
  const links = Array.isArray(rawLinks)
    ? rawLinks.slice(0, 40).map((l: any) => ({ rel: String(l?.rel ?? l?.name ?? "?").slice(0, 60), method: l?.method ? String(l.method).toUpperCase() : null, url: cleanUrl(l?.href ?? l?.url) }))
    : rawLinks && typeof rawLinks === "object"
      ? Object.entries(rawLinks).slice(0, 40).map(([rel, l]: [string, any]) => ({
          rel,
          method: l && typeof l === "object" && l.method ? String(l.method).toUpperCase() : null,
          url: cleanUrl(typeof l === "string" ? l : l?.href ?? l?.url),
        }))
      : [];
  return { actions, links, topKeys: root && typeof root === "object" ? Object.keys(root).slice(0, 80) : [] };
}

// ---------------------------------------------------------------- runner

export interface ProbeOrder {
  /** first 8 chars only, for the report */
  short: string;
  uuid: string;
  bridgeTotal: number | null;
  revision: number;
  why: string;
}

export interface ProbeDeps {
  fetch: FetchLike;
  auth: ZupplerAuth;
  orders: ProbeOrder[];
}

interface CallResult {
  status: number | null;
  shape?: unknown;
  note?: string;
}

const short = (uuid: string) => uuid.slice(0, 8);

async function readJson(res: Response): Promise<unknown | undefined> {
  const text = await res.text().catch(() => "");
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Error answers: only whitelisted keys, and a message only after redaction and PII scrubbing. */
function errorShape(json: unknown): unknown {
  if (!json || typeof json !== "object") return undefined;
  const out: Record<string, unknown> = { keys: Object.keys(json as object).slice(0, 20) };
  for (const k of ["error", "message", "errors"]) {
    const v = (json as any)[k];
    const s = typeof v === "string" ? v : Array.isArray(v) && typeof v[0] === "string" ? v[0] : Array.isArray(v) && typeof v[0]?.message === "string" ? v[0].message : null;
    if (s && !/@|\d{7,}/.test(s)) out[k] = redact(s).slice(0, 120);
  }
  return out;
}

async function call(deps: ProbeDeps, url: string, init: RequestInit, authed: boolean): Promise<CallResult> {
  const f = guardedFetch(deps.fetch);
  try {
    // One token, no retry on 401: a refusal is itself the answer, and a
    // re-sign-in per refused call would churn the poller's token.
    const res = authed
      ? await fetchWithTimeout(f, url, { ...init, headers: { Accept: "application/json", ...(init.headers ?? {}), Authorization: `Bearer ${await deps.auth.getToken()}` } })
      : await fetchWithTimeout(f, url, { ...init, headers: { Accept: "application/json", ...(init.headers ?? {}) } });
    const json = await readJson(res);
    return res.ok ? { status: res.status, shape: json } : { status: res.status, shape: errorShape(json) };
  } catch (err: any) {
    return { status: null, note: redact(`${err?.name ?? "Error"}: ${err?.message ?? err}`).slice(0, 160) };
  }
}

const INTROSPECT_ROOTS = `query { __schema { queryType { fields { name args { name } } } mutationType { fields { name } } } }`;
const INTROSPECT_ORDER = `query { __type(name: "Order") { name fields { name type { name kind ofType { name kind ofType { name kind } } } } } }`;
const INTROSPECT_TYPES = `query { __schema { types { name kind fields { name } } } }`;
const MONEY_TYPE = /total|payment|adjust|credit|refund|transaction|charge|tip|balance|edit|revision|history/i;
const TOTALS_QUERY = `query ProbeTotals($order_uuid: ID!) { order(id: $order_uuid) { uuid state createdAt totals { delivery discount hidden includedTax service subtotal tax tip total } } }`;

function typeName(t: any): string {
  if (!t) return "?";
  if (t.kind === "NON_NULL") return `${typeName(t.ofType)}!`;
  if (t.kind === "LIST") return `[${typeName(t.ofType)}]`;
  return t.name ?? "?";
}

export async function runZs0Probe(deps: ProbeDeps) {
  const out: Record<string, any> = { ran_at: new Date().toISOString(), orders: deps.orders.map((o) => ({ order: o.short, why: o.why, revision: o.revision })) };

  // 1. payments, GET only, bridge token.
  const payments: any[] = [];
  for (const o of deps.orders) {
    const qs = `billable_id=${encodeURIComponent(o.uuid)}&billable_type=order`;
    const tx = await call(deps, `${PAYMENTS_API}/v5/transactions?${qs}&page=1&per_page=100`, { method: "GET" }, true);
    const bal = await call(deps, `${PAYMENTS_API}/v5/transactions/balance?${qs}`, { method: "GET" }, true);
    payments.push({
      order: o.short,
      transactions: { status: tx.status, note: tx.note, shape: tx.status && tx.status < 300 ? sanitize(tx.shape) : tx.shape },
      balance: { status: bal.status, note: bal.note, shape: bal.status && bal.status < 300 ? sanitize(bal.shape) : bal.shape },
    });
  }
  const gql = await call(deps, `${PAYMENTS_API}/graphql?query=${encodeURIComponent(INTROSPECT_ROOTS)}`, { method: "GET" }, true);
  const gqlRoots = (gql.shape as any)?.data?.__schema;
  out.payments = {
    reads: payments,
    graphql_get_introspection: {
      status: gql.status,
      note: gql.note,
      queries: gqlRoots ? (gqlRoots.queryType?.fields ?? []).map((f: any) => `${f.name}(${(f.args ?? []).map((a: any) => a.name).join(",")})`) : undefined,
      mutation_names: gqlRoots ? (gqlRoots.mutationType?.fields ?? []).map((f: any) => f.name) : undefined,
      error: gqlRoots ? undefined : errorShape(gql.shape),
    },
  };

  // 2. v4 actions, no token (ZA0: 200 without one).
  const v4: any[] = [];
  for (const o of deps.orders) {
    const r = await call(deps, `${ORDERS_V4}/${encodeURIComponent(o.uuid)}`, { method: "GET" }, false);
    v4.push({ order: o.short, status: r.status, note: r.note, ...(r.status && r.status < 300 ? summarizeV4(r.shape) : { error: r.shape }) });
  }
  out.v4 = v4;

  // 3. LoadOrder introspection + totals re-read (unauthenticated, like the existing LoadOrder call).
  const post = (query: string, variables?: Record<string, unknown>) =>
    call(deps, ORDERS_GRAPHQL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(variables ? { query, variables } : { query }) }, false);
  const roots = await post(INTROSPECT_ROOTS);
  const orderType = await post(INTROSPECT_ORDER);
  const types = await post(INTROSPECT_TYPES);
  const allTypes: any[] = (types.shape as any)?.data?.__schema?.types ?? [];
  out.loadorder = {
    queries: ((roots.shape as any)?.data?.__schema?.queryType?.fields ?? []).map((f: any) => `${f.name}(${(f.args ?? []).map((a: any) => a.name).join(",")})`),
    mutation_names: ((roots.shape as any)?.data?.__schema?.mutationType?.fields ?? []).map((f: any) => f.name),
    order_fields: ((orderType.shape as any)?.data?.__type?.fields ?? []).map((f: any) => `${f.name}: ${typeName(f.type)}`),
    money_types: allTypes
      .filter((t) => !String(t.name).startsWith("__") && MONEY_TYPE.test(String(t.name)))
      .slice(0, 30)
      .map((t) => ({ name: t.name, kind: t.kind, fields: (t.fields ?? []).map((f: any) => f.name) })),
    status: { roots: roots.status, order: orderType.status, types: types.status },
  };
  const totals: any[] = [];
  for (const o of deps.orders) {
    const r = await post(TOTALS_QUERY, { order_uuid: o.uuid });
    const ord = (r.shape as any)?.data?.order;
    totals.push({
      order: o.short,
      status: r.status,
      state: typeof ord?.state === "string" ? ord.state : null,
      zuppler_totals: ord?.totals ? sanitize(ord.totals) : null,
      bridge_customer_total: o.bridgeTotal,
      bridge_revision: o.revision,
      errors: ord ? undefined : errorShape(r.shape),
    });
  }
  out.totals = totals;
  return out;
}

/** Picks the orders: #3c437f87 first, then an edited one, then a recent one. Bridge DB, read only. */
export async function pickProbeOrders(admin: any): Promise<ProbeOrder[]> {
  // `revision` arrived with migration 075; without it, fall back to the older columns.
  const probe = await admin.from("orders").select("revision").limit(1);
  const hasRevision = !probe?.error;
  const cols = hasRevision ? "external_id, customer_total, revision, created_at" : "external_id, customer_total, created_at";
  const picked: ProbeOrder[] = [];
  const add = (row: any, why: string) => {
    if (!row?.external_id || picked.some((p) => p.uuid === row.external_id)) return;
    picked.push({ uuid: row.external_id, short: short(row.external_id), bridgeTotal: row.customer_total == null ? null : Number(row.customer_total), revision: Number(row.revision ?? 0), why });
  };
  const { data: edited } = await admin.from("orders").select(cols).eq("source", "zuppler").like("external_id", `${EDITED_ORDER_PREFIX}%`).limit(1);
  add(edited?.[0], "named edited order (Sonic 11/14)");
  if (hasRevision) {
    const { data: revised } = await admin.from("orders").select(cols).eq("source", "zuppler").gt("revision", 0).order("created_at", { ascending: false }).limit(3);
    for (const r of revised ?? []) if (picked.length < 2) add(r, "bridge saw a revision");
  }
  const { data: recent } = await admin.from("orders").select(cols).eq("source", "zuppler").is("cancelled_at", null).order("created_at", { ascending: false }).limit(3);
  for (const r of recent ?? []) if (picked.length < 3) add(r, "recent, unedited");
  return picked;
}
