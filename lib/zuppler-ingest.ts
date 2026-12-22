import { markOrderCancelled } from "./cancel-mark";
import { supabaseAdmin } from "./supabase-server";
import { ingestOrder, sendCancellationEmail, type FirstSeenVia } from "./canonical";
import type { LateGuard } from "./late-order";
import type { DetectedVia } from "./order-revisions";
import {
  fetchZupplerOrder,
  implausibleTotalReason,
  mapZupplerGraphqlOrder,
} from "./zuppler-mapper";

export interface ZupplerIngestResult {
  status: "created" | "updated" | "duplicate" | "cancelled" | "unmapped" | "not_found" | "error";
  orderId?: string;
  /** Zuppler's numeric restaurant id - logged so an unmapped one is findable. */
  zupplerRestaurantId?: string | null;
  error?: string;
  /** ZP3: created, but kept from the kitchen until a person sends it (lib/late-order.ts). */
  heldForReview?: boolean;
}

/**
 * Fetch a Zuppler order by uuid, map it, and ingest it.
 *
 * Shared by the webhook and the receipt-email path so both produce byte
 * identical orders - the webhook and the email are only ever two ways of
 * learning the same order_uuid, never two different pipelines.
 */
export async function ingestZupplerOrderByUuid(
  orderUuid: string,
  /** AR2: the Gmail poll passes when Zuppler's order email reached the inbox. The webhook passes nothing. */
  opts: {
    emailReceivedAt?: string | null;
    /** ZA1: which path is asking. Recorded as orders.first_seen_via only if this call creates the row. */
    firstSeenVia?: FirstSeenVia | null;
    /** ZA2: an already-loaded LoadOrder response, so the poller doesn't fetch the same order twice. */
    preloaded?: any;
    /** ZS1: recorded on the revision if this read changes the order. Default: from firstSeenVia. */
    detectedVia?: DetectedVia | null;
    /** ZS4: the re-read right after a CRM write-back records the revision as the CRM's, with who and why. */
    revisionSource?: "zuppler" | "crm" | null;
    changedBy?: string | null;
    changeReason?: string | null;
    /** ZP3: the poller only - an order first found long after it was placed waits for a person. */
    lateGuard?: LateGuard | null;
  } = {}
): Promise<ZupplerIngestResult> {
  let mapped;
  try {
    mapped = mapZupplerGraphqlOrder(opts.preloaded ?? (await fetchZupplerOrder(orderUuid)));
  } catch (err: any) {
    return { status: "error", error: err?.message ?? "zuppler fetch failed" };
  }

  if (!mapped.externalId) return { status: "not_found" };
  if (!mapped.zupplerRestaurantId) {
    return { status: "unmapped", zupplerRestaurantId: null };
  }

  const admin = supabaseAdmin();

  // The webhook fires on cancel as well as create, so a payload may describe
  // an order that should NOT be made. Never let one become a fresh ticket.
  if (mapped.state && /cancel/.test(mapped.state)) {
    const { data: existing } = await admin
      .from("orders")
      .select("id, printed_at")
      .eq("source", "zuppler")
      .eq("external_id", mapped.externalId)
      .maybeSingle();

    if (existing) {
      const now = new Date().toISOString();
      // printed_at is NEVER cleared. A ticket that came out of a printer is a
      // fact about the world, and overwriting the record of it is how a
      // cancelled-after-printing order becomes indistinguishable from one
      // that never reached the kitchen.
      // Guarded: a cancel seen twice (webhook retry, or the CRM cancelled it first) changes nothing the second time.
      const { notice } = await markOrderCancelled(existing.id, now);

      if (existing.printed_at) {
        // The loud case. The food may already be made, and the money question
        // is open - this is not the same as a cancellation that arrived in
        // time to stop anything.
        console.error(
          "Zuppler order CANCELLED AFTER PRINTING - the kitchen may have made this:",
          JSON.stringify({
            orderId: existing.id, orderUuid,
            printed_at: existing.printed_at, cancelled_at: now,
          })
        );
      }
      // Pull any ticket that has not been picked up yet. One already printed
      // cannot be recalled - but nothing should print after a cancellation.
      await admin
        .from("print_jobs")
        .update({ status: "failed", error: "order cancelled", finished_at: new Date().toISOString() })
        .eq("order_id", existing.id)
        .in("status", ["queued", "claimed"]);
      // An email restaurant has no queued job to kill - the ticket is already
      // printed and sitting on their spike. They get a second email instead,
      // which is the only way to reach them at all.
      // Once, and only while the kitchen could still act on it (see cancel-mark.ts).
      if (notice === "send") await sendCancellationEmail(existing.id);
      else console.log("Zuppler cancel: no notice printed", { orderId: existing.id, why: notice });

      console.log("Zuppler order cancelled", { orderId: existing.id, orderUuid });
      return { status: "cancelled", orderId: existing.id };
    }

    // Cancelled before we ever saw it: nothing to make, nothing to record.
    console.log("Zuppler cancel for an order we never ingested", { orderUuid });
    return { status: "cancelled" };
  }

  const restaurant = await resolveRestaurantByZupplerId(
    admin, mapped.zupplerRestaurantId
  );

  if (!restaurant) {
    return { status: "unmapped", zupplerRestaurantId: mapped.zupplerRestaurantId };
  }

  // Never drop an order over suspect money - the kitchen still needs the
  // food - but do not present wrong figures as fact either.
  const moneyProblem = implausibleTotalReason(mapped.canonical);
  if (moneyProblem) {
    console.error("Zuppler order has implausible totals", {
      orderUuid,
      reason: moneyProblem,
      amountsMode: process.env.ZUPPLER_AMOUNTS || "cents",
      customerTotal: mapped.canonical.customerTotal,
    });
  }

  const result = await ingestOrder({
    source: "zuppler",
    externalId: mapped.externalId,
    restaurantId: restaurant.id,
    ...mapped.canonical,
    ticketRestaurantName: mapped.canonical.ticketRestaurantName ?? restaurant.name,
    emailReceivedAt: opts.emailReceivedAt ?? null,
    firstSeenVia: opts.firstSeenVia ?? null,
    detectedVia: opts.detectedVia ?? detectedViaOf(opts.firstSeenVia ?? null),
    revisionSource: opts.revisionSource ?? null,
    changedBy: opts.changedBy ?? null,
    changeReason: opts.changeReason ?? null,
    lateGuard: opts.lateGuard ?? null,
    notes: moneyProblem
      ? [`** CHECK TOTALS: ${moneyProblem} **`, mapped.canonical.notes]
          .filter(Boolean)
          .join(" | ")
      : mapped.canonical.notes,
  });

  if (result.status === "error") return { status: "error", error: result.error };
  return {
    status: result.status as "created" | "updated" | "duplicate",
    orderId: result.orderId,
    zupplerRestaurantId: mapped.zupplerRestaurantId,
    ...(result.heldForReview ? { heldForReview: true } : {}),
  };
}

/** ZS1: which path saw a change, from the path asking (when the caller doesn't say). */
export function detectedViaOf(firstSeenVia: FirstSeenVia | null): DetectedVia {
  switch (firstSeenVia) {
    case "api":
      return "poll";
    case "webhook":
      return "webhook";
    case "email":
      return "email";
    case "sweep":
      return "reconcile";
    default:
      return "unknown";
  }
}

/**
 * Finds the restaurant owning a Zuppler location id.
 *
 * Checks restaurant_zuppler_ids first, which allows one restaurant to own
 * several ids - Zuppler treats a pickup menu, a catering menu and a delivery
 * menu as separate locations, and all of them belong to one kitchen with one
 * printer. Falls back to the legacy single column so nothing regresses while
 * both are populated.
 */
export async function resolveRestaurantByZupplerId(admin: any, zupplerId: string | null) {
  if (!zupplerId) return null;
  const { data: link } = await admin
    .from("restaurant_zuppler_ids")
    .select("restaurant_id, restaurants(id, name)")
    .eq("zuppler_restaurant_id", zupplerId)
    .maybeSingle();
  if (link?.restaurants) return link.restaurants;

  const { data: legacy } = await admin
    .from("restaurants")
    .select("id, name")
    .eq("zuppler_restaurant_id", zupplerId)
    .maybeSingle();
  return legacy ?? null;
}
