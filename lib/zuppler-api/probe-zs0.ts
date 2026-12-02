/**
 * ZS0 second probe (Nick approved 2026-12-02, after the first run's report
 * docs/reports/2026-12-zuppler-zs0-probe-result.md), server-side with the
 * bridge's own Zuppler user (ZUPPLER_API_USER):
 *
 *   1. payments read, POST form (the portal's own read): payments-api
 *      POST /v5/transactions {billable_id, billable_type, page, per_page} and
 *      POST /v5/transactions/balance {billable_id, billable_type};
 *   2. LoadOrder `adjustments` values (no user* / comments fields) and the
 *      `Adjustment` field types, next to the totals and the bridge's copy.
 *
 * Rules:
 *  - No writes of any kind. Every call goes through guardedFetch(), which
 *    allows GET; POST only to the orders-api5 GraphQL with a `query` (never a
 *    mutation), or to exactly the two payments read paths with a body of only
 *    billable_id / billable_type / page / per_page. Any path that looks like a
 *    write (/edit, adjustments, refund, cancel, ...) is refused before the
 *    network.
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
/** The only two payments paths a POST may go to: the portal's own reads. */
export const PAYMENTS_READ_PATHS = [`${PAYMENTS_API}/v5/transactions`, `${PAYMENTS_API}/v5/transactions/balance`];
const PAYMENTS_READ_KEYS = ["billable_id", "billable_type", "page", "per_page"];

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
  if (m === "POST" && PAYMENTS_READ_PATHS.includes(u.origin + u.pathname)) {
    let parsed: any;
    try {
      parsed = JSON.parse(body ?? "");
    } catch {
      throw new ProbeRefused("payments read body is not JSON");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ProbeRefused("payments read body is not an object");
    const extra = Object.keys(parsed).filter((k) => !PAYMENTS_READ_KEYS.includes(k));
    if (extra.length) throw new ProbeRefused(`payments read body has ${extra.join(",")}`);
    if (parsed.billable_type !== "order" || typeof parsed.billable_id !== "string") throw new ProbeRefused("payments read must name one order");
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
  "insertedAt", "inserted_at", "created_at", "updated_at", "failReason", "fail_reason", "billing_rule_name",
]);
const KEEP_NUMBER_KEY = /^(amount|amount_cents|total|subtotal|tip|tax|delivery|balance|fee|fees|discount|service|value|count|total_count|total_entries|page|per_page|pages|total_pages|included_tax|hidden|refunded|captured|authorized|debit|credit|deliveryCharge|serviceCharge|delivery_charge|service_charge)$/i;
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

const ADJUSTMENT_TYPE = `query { __type(name: "Adjustment") { fields { name type { name kind ofType { name kind ofType { name kind } } } } } }`;
/** No userEmail / userId / userName / comments: staff or customer data. */
const ADJUSTMENTS_QUERY = `query ProbeAdjustments($order_uuid: ID!) { order(id: $order_uuid) { uuid state totals { subtotal delivery service tax tip discount total } adjustments { id state insertedAt failReason subtotal deliveryCharge serviceCharge tax discount tip total } } }`;

function typeName(t: any): string {
  if (!t) return "?";
  if (t.kind === "NON_NULL") return `${typeName(t.ofType)}!`;
  if (t.kind === "LIST") return `[${typeName(t.ofType)}]`;
  return t.name ?? "?";
}

export async function runZs0Probe(deps: ProbeDeps) {
  const out: Record<string, any> = { ran_at: new Date().toISOString(), orders: deps.orders.map((o) => ({ order: o.short, why: o.why, revision: o.revision })) };

  // 1. payments, the portal's POST reads, bridge token.
  const json = (body: Record<string, unknown>): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const payments: any[] = [];
  for (const o of deps.orders) {
    const tx = await call(deps, `${PAYMENTS_API}/v5/transactions`, json({ billable_id: o.uuid, billable_type: "order", page: 1, per_page: 100 }), true);
    const bal = await call(deps, `${PAYMENTS_API}/v5/transactions/balance`, json({ billable_id: o.uuid, billable_type: "order" }), true);
    payments.push({
      order: o.short,
      transactions: { status: tx.status, note: tx.note, shape: tx.status && tx.status < 300 ? sanitize(tx.shape) : tx.shape },
      balance: { status: bal.status, note: bal.note, shape: bal.status && bal.status < 300 ? sanitize(bal.shape) : bal.shape },
    });
  }
  out.payments = payments;

  // 2. LoadOrder adjustments (unauthenticated, like the existing LoadOrder call).
  const post = (query: string, variables?: Record<string, unknown>) =>
    call(deps, ORDERS_GRAPHQL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(variables ? { query, variables } : { query }) }, false);
  const adjType = await post(ADJUSTMENT_TYPE);
  out.adjustment_type = {
    status: adjType.status,
    fields: ((adjType.shape as any)?.data?.__type?.fields ?? []).map((f: any) => `${f.name}: ${typeName(f.type)}`),
  };
  const adjustments: any[] = [];
  for (const o of deps.orders) {
    const r = await post(ADJUSTMENTS_QUERY, { order_uuid: o.uuid });
    const ord = (r.shape as any)?.data?.order;
    adjustments.push({
      order: o.short,
      status: r.status,
      state: typeof ord?.state === "string" ? ord.state : null,
      zuppler_totals: ord?.totals ? sanitize(ord.totals) : null,
      adjustments: Array.isArray(ord?.adjustments) ? ord.adjustments.map((a: any) => sanitize(a)) : ord ? ord.adjustments ?? null : undefined,
      bridge_customer_total: o.bridgeTotal,
      bridge_revision: o.revision,
      errors: ord ? undefined : errorShape(r.shape),
    });
  }
  out.adjustments = adjustments;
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
