/**
 * ZS1 (brief docs/briefs/2026-12-01-zuppler-order-change-sync.md §ZS1): the
 * record of an order change. Pure - no database, no imports beyond the
 * change-summary helper - so the rules are tested on their own.
 *
 * One revision = one real change an upstream source made to an order we
 * already have. What it stores:
 *   before / after  money fields, line_items and due_time ONLY
 *   diff            which fields changed, the item lines added/removed, the
 *                   due time and total from -> to, and short summary lines.
 *                   Customer name / phone / email / address and the free-text
 *                   notes are named as changed, never copied.
 *   money_delta     cents per changed money field, after - before
 *   kitchen         an item, modifier or due-time change on an order the
 *                   kitchen still has: UPDATED slip + tablet bar and ring.
 *                   Money-only changes are silent.
 * No customer PII in any of it (scrubPii is the second line of defence for
 * item comments, which are the customer's own words).
 */
import { orderChangeSummary } from "./crm-orders";

export type RevisionSource = "zuppler" | "crm" | "phone";
export type DetectedVia = "poll" | "reconcile" | "email" | "webhook" | "crm_edit" | "unknown";
export const DETECTED_VIA: readonly DetectedVia[] = ["poll", "reconcile", "email", "webhook", "crm_edit", "unknown"];

/** Money columns, in the order a reader expects them. All dollars on the order row. */
export const MONEY_FIELDS = [
  "items_total", "tax", "service_fee", "delivery_fee", "tip", "discount",
  "surcharge", "included_tax", "hidden_fee", "customer_total",
] as const;
export type MoneyField = (typeof MONEY_FIELDS)[number];

/** Columns whose values never go into a revision row - their names may. */
export const PII_FIELDS = ["customer_name", "customer_phone", "customer_email", "customer_address", "notes"] as const;

/** Changes the kitchen must hear about (while it still has the order). */
export const KITCHEN_FIELDS = ["items", "due_time"] as const;

/** Dollars (number | numeric string | null) -> integer cents, or null. */
export function cents(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/** Cents to cents: two money values are the same when they round to the same cent. */
export function sameCents(a: unknown, b: unknown): boolean {
  return cents(a) === cents(b);
}

/**
 * Takes anything that looks like contact data out of free text: email
 * addresses, and any run of 7+ digits (spaces, dots, dashes and brackets
 * allowed between them) - a phone number, or worse. Keeps short numbers
 * ("2x", "$4.50", "#12").
 */
export function scrubPii(s: string): string {
  return s
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[removed]")
    .replace(/\(?(?:\+?\d[\s().-]*){7,}/g, (m) => (m.replace(/\D/g, "").length >= 7 ? "[removed] " : m))
    .replace(/\s+/g, " ")
    .trim();
}

type ItemLike = { name?: unknown; modifiers?: unknown };
const itemLine = (it: ItemLike) => {
  const mods = Array.isArray(it.modifiers) ? it.modifiers.filter((m) => typeof m === "string" && m) : [];
  return `${String(it.name ?? "?")}${mods.length ? ` (${mods.join(", ")})` : ""}`;
};

/** Item lines removed and added, compared by the printed line (name + options). */
export function itemLineDiff(before: unknown, after: unknown): { added: string[]; removed: string[] } {
  const left = (Array.isArray(before) ? before : []).map(itemLine);
  const remaining = (Array.isArray(after) ? after : []).map(itemLine);
  const removed: string[] = [];
  for (const l of left) {
    const i = remaining.indexOf(l);
    if (i >= 0) remaining.splice(i, 1);
    else removed.push(l);
  }
  return { added: remaining, removed };
}

const dueMs = (v: unknown) => (v ? Date.parse(String(v)) : NaN);
export function dueTimeMoved(before: unknown, after: unknown): boolean {
  const a = dueMs(before);
  const b = dueMs(after);
  if (Number.isNaN(a) && Number.isNaN(b)) return false;
  return a !== b;
}

/** "6:30 PM" in the restaurant's zone (all PFD restaurants are Central today). */
export function clockLabel(iso: unknown, tz = "America/Chicago"): string {
  const ms = dueMs(iso);
  if (Number.isNaN(ms)) return "?";
  return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz }).format(new Date(ms));
}

/**
 * Whether this change goes to the kitchen: an item / modifier line added or
 * removed, or the due time moved - and the order is still being worked on
 * (the caller passes `open`: updateReprints' not-completed-today rule).
 * A price-only change to the same lines, a tip, a fee, a discount, a credit:
 * silent.
 */
export function isKitchenChange(before: Record<string, any>, changes: Record<string, unknown>): boolean {
  if ("items" in changes) {
    const d = itemLineDiff(before.items, changes.items);
    if (d.added.length || d.removed.length) return true;
  }
  return "due_time" in changes && dueTimeMoved(before.due_time, changes.due_time);
}

/**
 * The short lines an UPDATED slip and the tablet bar lead with, for the
 * kitchen. These DO carry item comments verbatim - the cook needs them, and
 * the slip goes to the restaurant, not into a revision row.
 */
export function kitchenSummary(before: Record<string, any>, after: Record<string, any>, tz?: string): string[] {
  const lines = orderChangeSummary(before, after).filter((l) => !/^NOTE/.test(l));
  if (dueTimeMoved(before.due_time, after.due_time)) {
    lines.unshift(`NEW TIME: ${clockLabel(after.due_time, tz)} (was ${clockLabel(before.due_time, tz)})`);
  }
  return lines.slice(0, 12);
}

const pick = (o: Record<string, any>) => {
  const out: Record<string, unknown> = {};
  for (const k of MONEY_FIELDS) out[k] = o[k] == null ? null : Number(o[k]);
  out.line_items = o.line_items ?? null;
  out.due_time = o.due_time ?? null;
  return out;
};

export interface RevisionRow {
  source: RevisionSource;
  detected_via: DetectedVia;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  diff: {
    fields: string[];
    items?: { added: string[]; removed: string[] };
    due_time?: { from: string | null; to: string | null };
    total?: { from: number | null; to: number | null };
    summary: string[];
  };
  money_delta: Partial<Record<MoneyField, number>>;
  changed_by: string | null;
  reason: string | null;
  kitchen: boolean;
}

/**
 * Builds the revision row for one change. `existing` is the stored row,
 * `changes` the columns that actually changed (orderUpdateFields' answer).
 */
export function buildRevision(
  existing: Record<string, any>,
  changes: Record<string, unknown>,
  meta: { source: RevisionSource; detectedVia?: DetectedVia | null; changedBy?: string | null; reason?: string | null; kitchen: boolean }
): RevisionRow {
  const after = { ...existing, ...changes };
  const fields = Object.keys(changes);
  const money_delta: Partial<Record<MoneyField, number>> = {};
  for (const k of MONEY_FIELDS) {
    if (!(k in changes)) continue;
    const d = (cents(after[k]) ?? 0) - (cents(existing[k]) ?? 0);
    if (d !== 0) money_delta[k] = d;
  }

  const diff: RevisionRow["diff"] = { fields, summary: [] };
  if ("items" in changes) {
    const d = itemLineDiff(existing.items, changes.items);
    diff.items = { added: d.added.map(scrubPii), removed: d.removed.map(scrubPii) };
  }
  if ("due_time" in changes) diff.due_time = { from: existing.due_time ?? null, to: (changes.due_time as string) ?? null };
  if ("customer_total" in changes) diff.total = { from: existing.customer_total == null ? null : Number(existing.customer_total), to: after.customer_total == null ? null : Number(after.customer_total) };

  // Summary for the office: item lines, money moves, and named (never valued) detail changes.
  const summary = orderChangeSummary(existing, after, 20)
    .filter((l) => !/^NOTE/.test(l) && !/^PAYMENT/.test(l))
    .map(scrubPii);
  for (const k of MONEY_FIELDS) {
    if (k === "tip" || k === "customer_total" || !(k in money_delta)) continue;
    summary.push(`${k.replace(/_/g, " ").toUpperCase()} $${((cents(existing[k]) ?? 0) / 100).toFixed(2)} -> $${((cents(after[k]) ?? 0) / 100).toFixed(2)}`);
  }
  if ("due_time" in changes && dueTimeMoved(existing.due_time, changes.due_time)) summary.unshift(`DUE ${clockLabel(existing.due_time)} -> ${clockLabel(changes.due_time)}`);
  for (const k of PII_FIELDS) if (k in changes) summary.push(`${k.replace(/^customer_/, "customer ").replace(/_/g, " ")} changed`);
  if ("payment_type" in changes) summary.push("payment type changed");
  diff.summary = summary.slice(0, 20);

  return {
    source: meta.source,
    detected_via: meta.detectedVia && DETECTED_VIA.includes(meta.detectedVia) ? meta.detectedVia : "unknown",
    before: pick(existing),
    after: pick(after),
    diff,
    money_delta,
    changed_by: meta.changedBy ? scrubPii(String(meta.changedBy)).slice(0, 120) : null,
    reason: meta.reason ? scrubPii(String(meta.reason)).slice(0, 500) : null,
    kitchen: meta.kitchen,
  };
}

// ---------------------------------------------------------------------------
// The CRM change feed (GET /api/crm/order-changes)
// ---------------------------------------------------------------------------

export const FEED_DEFAULT_LIMIT = 200;
export const FEED_MAX_LIMIT = 500;
/**
 * A revision is served only once it is this old. ids come from an identity
 * column, so a transaction that took a lower id can commit just after one
 * with a higher id; reading a few seconds behind means a cursor never skips
 * past a row that wasn't visible yet. The write itself is one short function.
 */
export const FEED_SETTLE_MS = 5_000;

/** `since` cursor: a whole number >= 0 (the `next_since` of the last read); missing = 0. Null = invalid. */
export function parseCursor(v: string | null): number | null {
  if (v == null || v === "") return 0;
  if (!/^\d{1,18}$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

export function parseLimit(v: string | null): number {
  const n = Number(v);
  if (!v || !Number.isInteger(n) || n < 1) return FEED_DEFAULT_LIMIT;
  return Math.min(n, FEED_MAX_LIMIT);
}

export interface FeedRevisionRow {
  id: number | string;
  order_id: string;
  rev: number;
  source: string;
  detected_via: string;
  diff: RevisionRow["diff"] | null;
  money_delta: Record<string, number> | null;
  changed_by: string | null;
  reason: string | null;
  kitchen: boolean;
  detected_at: string;
}

export interface FeedOrderRef {
  id: string;
  external_id: string | null;
  source: string | null;
  order_number: string | null;
  ticket_no: number | null;
  restaurant_id: string;
}

/** One feed entry. Order ids and numbers, the change, who/why - never a customer. */
export function shapeChange(r: FeedRevisionRow, o: FeedOrderRef | null, crmRestaurantId: string | null) {
  const diff = r.diff ?? { fields: [], summary: [] };
  return {
    cursor: Number(r.id),
    order_id: r.order_id,
    external_id: o?.external_id ?? null,
    order_source: o?.source ?? null,
    order_number: o?.order_number ?? null,
    ticket_no: o?.ticket_no ?? null,
    restaurant: o ? { id: o.restaurant_id, crm_restaurant_id: crmRestaurantId } : null,
    rev: r.rev,
    source: r.source,
    detected_via: r.detected_via,
    detected_at: r.detected_at,
    money_delta: r.money_delta ?? {},
    changed: diff.fields ?? [],
    items: diff.items ?? { added: [], removed: [] },
    due_time: diff.due_time ?? null,
    total: diff.total ?? null,
    summary: diff.summary ?? [],
    changed_by: r.changed_by,
    reason: r.reason,
    kitchen_notified: r.kitchen,
  };
}
