/**
 * How and when an order reached the bridge (AR1, prs-crm QUEUE row 502, brief
 * prs-crm docs/briefs/2026-11-28-order-arrival-record.md; first cut 2026-11-10
 * for Matt's "we received order at 1130 but didn't send order in until 12").
 *
 * Pure: no Supabase, no clock. The CRM already draws all of this (order
 * drawer arrival line, the Orders list "+Nm" marker, the board's arrival
 * timeline); until now the bridge never sent it.
 *
 * The bridge sends an order to the kitchen at ingest, so `reached_us_at`
 * (the row's created_at) is also when the kitchen could first have it. A
 * large gap after `placed_at` means the order reached us late - Zuppler's
 * webhook or email was slow, or a webhook was refused - not that we sat on it.
 *
 * How "via" is decided. A Zuppler order is source "zuppler" whichever path
 * brought it: the webhook, or the Gmail poll recovering the order uuid from
 * Zuppler's order email and loading the same order from Zuppler's API
 * (app/api/gmail/poll, ingestZupplerOrderByUuid). So the source alone can't
 * say "webhook": it is "webhook" only when a webhook receipt that created the
 * order landed with the row (within a minute), and "email" otherwise.
 * source "email" is PFD's own HTML-parsed email path.
 */

/** 10+ minutes from placed to reached is late. Mirrors the CRM's LATE_ARRIVAL_MINUTES. */
export const LATE_ARRIVAL_MINUTES = 10;
/** A reached time this far before the placed time is clock skew, read as 0. Further than this is not believable. */
export const ARRIVAL_SKEW_MS = 2 * 60_000;
/** A gap over a day is not an arrival delay (a re-delivery, a replay, a bad clock). */
export const ARRIVAL_MAX_MS = 24 * 60 * 60_000;
/** A created receipt this close to the row's created_at is the webhook that made it. */
export const WEBHOOK_MATCH_MS = 60_000;

export interface ArrivalInput {
  source: string | null;
  /** Zuppler: when the customer placed it (createdAt). Email: when the poll read it (until AR2). */
  received_at: string;
  /** When the bridge wrote the row - when the order reached us and went to the kitchen. */
  created_at?: string | null;
  /** Non-null only for a backfilled / replayed order (migration 034). */
  ingested_via?: string | null;
  /** AR2 (070): the Gmail message's own arrival time (internalDate), for an order the email path created. */
  email_received_at?: string | null;
  /** AR2 (070): the placed time read from the email itself, when the email carries one. */
  placed_at_source?: string | null;
  /** ZA2 (071): the path that created the row. "api" = the Zuppler API poller won the race. */
  first_seen_via?: string | null;
}

export interface WebhookReceiptLite {
  received_at: string;
  status: string;
}

export interface OrderArrival {
  placed_at: string;
  reached_us_at: string | null;
  /** api | webhook | email | backfill | crm | ezcater | ubereats, or the source itself. */
  via: string;
  /** The first webhook receipt for this order, any status; null when none came. */
  webhook_at: string | null;
  /** That first receipt's status - "unmapped" / "not_found" / "ingest_error" means it came and was refused. */
  webhook_status: string | null;
  /** AR2: when the order email reached PFD's inbox; null when unknown. */
  email_at: string | null;
  minutes_late: number | null;
  late: boolean;
}

const ms = (v: string | null | undefined): number => (v ? Date.parse(v) : NaN);

/** Whole minutes from placed to reached, floored at 0; null when unknown or not believable. */
export function arrivalMinutes(placedAt: string | null | undefined, reachedAt: string | null | undefined): number | null {
  const placed = ms(placedAt);
  const reached = ms(reachedAt);
  if (!Number.isFinite(placed) || !Number.isFinite(reached)) return null;
  const gap = reached - placed;
  if (gap < -ARRIVAL_SKEW_MS || gap > ARRIVAL_MAX_MS) return null;
  return Math.max(0, Math.floor(gap / 60_000));
}

function viaOf(o: ArrivalInput, receipts: readonly WebhookReceiptLite[]): string {
  if (o.ingested_via) return "backfill";
  // ZA2: the poller records itself as it creates the row - no timing inference needed.
  if (o.source === "zuppler" && o.first_seen_via === "api") return "api";
  switch (o.source) {
    case "zuppler": {
      const reached = ms(o.created_at);
      const made = receipts.some((r) => r.status === "created" && Number.isFinite(reached) && Math.abs(ms(r.received_at) - reached) <= WEBHOOK_MATCH_MS);
      return made ? "webhook" : "email";
    }
    case "email":
      return "email";
    case "phone":
    case "test":
      return "crm";
    default:
      return o.source ?? "unknown";
  }
}

/**
 * The detail's `arrival`. `receipts` are this order's webhook_receipts (any
 * order, any status); pass [] for a list row, where only the minutes are used.
 */
export function orderArrival(o: ArrivalInput, receipts: readonly WebhookReceiptLite[] = []): OrderArrival {
  const via = viaOf(o, receipts);
  const first = [...receipts].filter((r) => Number.isFinite(ms(r.received_at))).sort((a, b) => ms(a.received_at) - ms(b.received_at))[0] ?? null;
  // An email-path order's received_at is our poll time, not when it was placed: use what the email says
  // (AR2), else when it reached the inbox, else nothing - never the poll time dressed up as a placed time.
  const emailPlaced = o.source === "email" ? (o.placed_at_source ?? o.email_received_at ?? null) : null;
  const placedAt = o.source === "email" ? (emailPlaced ?? o.received_at) : o.received_at;
  const minutes = via === "backfill" || (o.source === "email" && !emailPlaced) ? null : arrivalMinutes(placedAt, o.created_at);
  return {
    placed_at: placedAt,
    reached_us_at: o.created_at ?? null,
    via,
    webhook_at: first?.received_at ?? null,
    webhook_status: first?.status ?? null,
    email_at: o.email_received_at ?? null,
    minutes_late: minutes,
    late: minutes !== null && minutes >= LATE_ARRIVAL_MINUTES,
  };
}
