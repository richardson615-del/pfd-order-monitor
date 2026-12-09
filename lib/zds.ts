/**
 * ZX6a: the capture side of the ZDS receiver (brief
 * docs/briefs/2026-12-09-zx6-zds-receiver.md §ZX6a, migration 080).
 *
 * A Zuppler delivery market of type DataDreamers sends its calls to
 * `<Base URL>/...` with a Location Key. We do not know the paths, methods,
 * bodies, where the key sits, or what Zuppler expects back. This records every
 * request (redacted) so ZX6b can be built from real captures, and answers a
 * neutral reply. It NEVER creates an order.
 *
 * Pure parts here (key search, redaction, reply); the Supabase store is
 * lib/zds-store.ts; the route is app/api/zds/[[...path]]/route.ts.
 */
import { constantTimeEquals } from "./crm-auth";

export const ZDS_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
export const REDACTED = "[redacted]";
/** Bodies larger than this are cut before parsing; Zuppler orders are a few KB. */
export const MAX_BODY_BYTES = 256 * 1024;
/** A non-JSON body is stored up to this many characters. */
export const MAX_TEXT_CHARS = 64 * 1024;
export const RETENTION_DAYS = 14;

export type KeyLocation = "header" | "query" | "body" | "none";
export type BodyFormat = "json" | "form" | "text" | "empty";
export type CaptureReply = "ok" | "unavailable";

/** bridge_settings.zds_capture_reply: only "unavailable" changes anything. */
export function parseCaptureReply(v: unknown): CaptureReply {
  return typeof v === "string" && v.trim().toLowerCase() === "unavailable" ? "unavailable" : "ok";
}

// ------------------------------------------------------------------ key search

const matches = (candidate: string, key: string) => candidate.length > 0 && constantTimeEquals(candidate.trim(), key);

/** One header value: the whole value, `Bearer|Token|ApiKey <k>`, `token="<k>"`, or Basic user/password. */
function headerValueHasKey(value: string, key: string): boolean {
  if (matches(value, key)) return true;
  const parts = value.split(/[\s,;]+/).filter(Boolean);
  for (const p of parts) {
    if (matches(p, key)) return true;
    const eq = p.indexOf("=");
    if (eq > 0 && matches(p.slice(eq + 1).replace(/^"|"$/g, ""), key)) return true;
  }
  const basic = /^basic\s+(\S+)$/i.exec(value.trim());
  if (basic) {
    let decoded = "";
    try {
      decoded = Buffer.from(basic[1], "base64").toString("utf8");
    } catch {
      decoded = "";
    }
    const i = decoded.indexOf(":");
    if (i >= 0 && (matches(decoded.slice(0, i), key) || matches(decoded.slice(i + 1), key))) return true;
  }
  return false;
}

function deepHasKey(v: unknown, key: string, depth = 0): boolean {
  if (depth > 20 || v == null) return false;
  if (typeof v === "string") return matches(v, key);
  if (typeof v === "number") return matches(String(v), key);
  if (Array.isArray(v)) return v.some((x) => deepHasKey(x, key, depth + 1));
  if (typeof v === "object") return Object.values(v as Record<string, unknown>).some((x) => deepHasKey(x, key, depth + 1));
  return false;
}

export interface ParsedBody {
  format: BodyFormat;
  /** json / form: the parsed value (NOT yet redacted). */
  value: unknown;
  /** text: the raw text (NOT yet redacted, already capped). */
  text: string | null;
}

/**
 * Where the Location Key was found: header, then query, then body. "none" when
 * the key is unset or absent. Every comparison is constant-time.
 */
export function findLocationKey(
  input: { headers: Headers; query: URLSearchParams; body: ParsedBody },
  key: string | null | undefined,
): KeyLocation {
  if (!key) return "none";
  let inHeader = false;
  input.headers.forEach((value) => {
    if (!inHeader && headerValueHasKey(value, key)) inHeader = true;
  });
  if (inHeader) return "header";
  let inQuery = false;
  input.query.forEach((value) => {
    if (!inQuery && matches(value, key)) inQuery = true;
  });
  if (inQuery) return "query";
  const b = input.body;
  if ((b.format === "json" || b.format === "form") && deepHasKey(b.value, key)) return "body";
  if (b.format === "text" && b.text && b.text.includes(key)) return "body";
  return "none";
}

// ------------------------------------------------------------------ body parse

export function parseBody(raw: string, contentType: string | null): ParsedBody {
  if (!raw) return { format: "empty", value: null, text: null };
  const ct = (contentType ?? "").toLowerCase();
  const trimmed = raw.trim();
  if (ct.includes("json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return { format: "json", value: JSON.parse(raw), text: null };
    } catch {
      /* fall through to text */
    }
  }
  if (ct.includes("application/x-www-form-urlencoded")) {
    const obj: Record<string, string | string[]> = {};
    new URLSearchParams(raw).forEach((v, k) => {
      const prev = obj[k];
      obj[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
    });
    return { format: "form", value: obj, text: null };
  }
  return { format: "text", value: null, text: raw.length > MAX_TEXT_CHARS ? raw.slice(0, MAX_TEXT_CHARS) : raw };
}

// ------------------------------------------------------------------- redaction

/** A key named like a credential: its value is never stored. */
export const SECRET_KEY_RE = /key|token|secret|authori[sz]ation|password|passwd|pwd/i;
/** A key naming a phone number or email: its value is never stored. */
// "cell" / "tel" / "sms" only as a whole segment: "cancellation" contains "cell".
export const CONTACT_KEY_RE = /phone|mobile|e[-_]?mail|(?:^|[_\-.])(?:cell|tel|sms)(?:$|[_\-.])/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// A formatted phone number: optional +, digits with spaces / dots / dashes /
// parentheses, 10-15 digits. A bare run of digits is left alone - order
// numbers and timestamps look like that; under a phone-named key it goes anyway.
const PHONE_RE = /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}\b|\+\d{10,15}\b/g;

function redactString(s: string, key: string | null | undefined): string {
  if (key && s.trim() === key) return REDACTED;
  let out = key && key.length >= 4 ? s.split(key).join(REDACTED) : s;
  out = out.replace(EMAIL_RE, REDACTED).replace(PHONE_RE, REDACTED);
  return out;
}

/** Deep copy with credentials, the Location Key, phones and emails replaced by "[redacted]". Names and addresses stay. */
export function redact(v: unknown, key: string | null | undefined, depth = 0): unknown {
  if (depth > 20) return REDACTED;
  if (v == null || typeof v === "boolean") return v;
  if (typeof v === "number") return key && String(v) === key ? REDACTED : v;
  if (typeof v === "string") return redactString(v, key);
  if (Array.isArray(v)) return v.map((x) => redact(x, key, depth + 1));
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (x != null && x !== "" && (SECRET_KEY_RE.test(k) || CONTACT_KEY_RE.test(k))) out[k] = REDACTED;
      else out[k] = redact(x, key, depth + 1);
    }
    return out;
  }
  return REDACTED;
}

export function redactText(s: string | null, key: string | null | undefined): string | null {
  return s == null ? null : redactString(s, key);
}

// ------------------------------------------------------------------- the reply

export interface ZdsReply {
  status: number;
  body: Record<string, unknown> | null;
}

/**
 * Until ZX6b knows Zuppler's format:
 *  - no key configured: 503 (stored; "nobody can get in" is not "you can't")
 *  - wrong / missing key: 401
 *  - ok: 200 { success: true }
 *  - unavailable: 422 { success: false, available: false } - a non-2xx AND an
 *    explicit false, so either reading of it means "don't send us this order".
 * HEAD gets the status with no body.
 */
export function zdsReply(opts: { method: string; configured: boolean; authOk: boolean; mode: CaptureReply }): ZdsReply {
  const head = opts.method === "HEAD";
  let r: ZdsReply;
  if (!opts.configured) r = { status: 503, body: { success: false, error: "zds_not_configured" } };
  else if (!opts.authOk) r = { status: 401, body: { success: false, error: "unauthorized" } };
  else if (opts.mode === "unavailable") r = { status: 422, body: { success: false, available: false, error: "delivery_unavailable" } };
  else r = { status: 200, body: { success: true } };
  return head ? { status: r.status, body: null } : r;
}

// ------------------------------------------------------------- capture a call

export interface ZdsRequestRow {
  method: string;
  path: string;
  query_keys: string[];
  header_names: string[];
  content_type: string | null;
  body_format: BodyFormat;
  body_json: unknown;
  body_text: string | null;
  size_bytes: number;
  truncated: boolean;
  key_location: KeyLocation;
  auth_ok: boolean;
  reply_mode: CaptureReply;
  response_status: number;
}

export interface ZdsStore {
  captureReply(): Promise<CaptureReply>;
  insert(row: ZdsRequestRow): Promise<void>;
  prune(olderThan: Date): Promise<void>;
}

export interface ZdsDeps {
  store: ZdsStore;
  locationKey: string | null | undefined;
  now?: () => Date;
}

/** Top-level key names of a JSON/form body (never values), capped. */
export function bodyKeyNames(body: ParsedBody): string[] {
  if ((body.format !== "json" && body.format !== "form") || body.value == null || typeof body.value !== "object" || Array.isArray(body.value)) return [];
  return Object.keys(body.value as Record<string, unknown>).slice(0, 50).sort();
}

/** ZP: the log line for one captured request - names and outcome only. */
export function zdsLogLine(row: ZdsRequestRow, body: ParsedBody) {
  return {
    method: row.method,
    path: row.path,
    header_names: row.header_names,
    query_keys: row.query_keys,
    content_type: row.content_type,
    body_format: row.body_format,
    body_keys: bodyKeyNames(body),
    size_bytes: row.size_bytes,
    key_location: row.key_location,
    status: row.response_status,
  };
}

/** The path Zuppler appended after /api/zds, always starting with "/". */
export function zdsPath(segments: string[] | undefined): string {
  return "/" + (segments ?? []).map((s) => String(s)).join("/");
}

/**
 * Record one request and work out the reply. Storing can fail (DB down): the
 * reply still goes out, so Zuppler's checkout is never held up by our capture.
 */
export async function captureZdsRequest(req: Request, segments: string[] | undefined, deps: ZdsDeps): Promise<ZdsReply> {
  const method = req.method.toUpperCase();
  const url = new URL(req.url);
  const contentType = req.headers.get("content-type");

  let raw = "";
  let size = 0;
  let truncated = false;
  if (method !== "GET" && method !== "HEAD") {
    try {
      const buf = Buffer.from(await req.arrayBuffer());
      size = buf.length;
      truncated = size > MAX_BODY_BYTES;
      raw = (truncated ? buf.subarray(0, MAX_BODY_BYTES) : buf).toString("utf8");
    } catch {
      raw = "";
    }
  }
  const body = parseBody(raw, contentType);
  const key = deps.locationKey ? deps.locationKey : null;
  const keyLocation = findLocationKey({ headers: req.headers, query: url.searchParams, body }, key);
  const authOk = keyLocation !== "none";

  let mode: CaptureReply = "ok";
  try {
    mode = await deps.store.captureReply();
  } catch {
    mode = "ok";
  }
  const reply = zdsReply({ method, configured: Boolean(key), authOk, mode });

  const headerNames: string[] = [];
  req.headers.forEach((_v, k) => headerNames.push(k.toLowerCase()));
  const row: ZdsRequestRow = {
    method,
    path: zdsPath(segments),
    query_keys: Array.from(new Set(Array.from(url.searchParams.keys()))).sort(),
    header_names: Array.from(new Set(headerNames)).sort(),
    content_type: contentType,
    body_format: body.format,
    body_json: body.format === "json" || body.format === "form" ? redact(body.value, key) : null,
    body_text: body.format === "text" ? redactText(body.text, key) : null,
    size_bytes: size,
    truncated,
    key_location: keyLocation,
    auth_ok: authOk,
    reply_mode: mode,
    response_status: reply.status,
  };

  // ZP: one line per request - names and outcome only, never a value - so the
  // DataDreamers format and why auth failed can be read from Vercel logs.
  console.log("zds request", JSON.stringify(zdsLogLine(row, body)));

  try {
    await deps.store.insert(row);
  } catch (err: any) {
    console.error("zds capture insert failed", err?.message ?? err);
  }
  try {
    const now = (deps.now ?? (() => new Date()))();
    await deps.store.prune(new Date(now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000));
  } catch {
    /* retention is best effort */
  }
  return reply;
}

// ---------------------------------------------------------------------- health

export interface ZdsHealth {
  requests_24h: number;
  last_at: string | null;
  auth_failures_24h: number;
}
