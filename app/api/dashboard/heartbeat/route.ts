import { NextRequest, NextResponse } from "next/server";
import { supabaseServer, supabaseAdmin } from "@/lib/supabase-server";
import { getCurrentUserRestaurantIds } from "@/lib/authz";
import { minShellVersion } from "@/lib/app-update";
import { HEARTBEAT_MIN_INTERVAL_MS } from "@/lib/kiosk";
import { ALERT_REASONS } from "@/lib/alert-gate";
import { bindingMismatch, isDeviceRef } from "@/lib/device-binding";

export const dynamic = "force-dynamic";

/** The gate states the dashboard can report (lib/alert-gate.ts AlertGateState); the column's CHECK matches. */
const ALERT_STATES: ReadonlySet<unknown> = new Set(["hidden", "ask", "blocked", "unsupported"]);
/** lib/alert-gate.ts AlertReason; migration 047's CHECK matches. */
const REASONS: ReadonlySet<unknown> = new Set(ALERT_REASONS);
/** A raise time the tablet reports is believed only inside this window - a tablet clock can be wrong, not a week wrong. */
const RAISED_AT_PAST_MS = 7 * 24 * 60 * 60_000;
const RAISED_AT_FUTURE_MS = 5 * 60_000;

/**
 * POST /api/dashboard/heartbeat
 *
 * "A signed-in dashboard is open for this restaurant right now."
 *
 * It exists because a push subscription survives being signed out - it belongs
 * to the browser's service worker, not the session. So a tablet whose session
 * ended sat on a login screen while push kept reporting delivered and every
 * health check stayed green. This is the only signal that distinguishes a
 * screen somebody is looking at from a dead one.
 *
 * Authenticated by the caller's own session, and the restaurant is taken from
 * that session rather than from the request body. A heartbeat the client could
 * address to any restaurant would let one signed-in device vouch for a tablet
 * on the other side of the state, which is precisely the lie this is meant to
 * detect.
 */
export async function POST(req: NextRequest) {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const restaurantIds = await getCurrentUserRestaurantIds();
  const body = await req.json().catch(() => null);

  // Has the office moved this tablet? Answered before anything else -
  // including the rate limit - because it is the one thing in this reply
  // the tablet must act on. Only the yes/no leaves: never which restaurant.
  const rebind = await deviceMovedAway(body?.deviceRef, restaurantIds);

  if (!restaurantIds.length) {
    // Signed in but linked to nothing. Not an error worth shouting about -
    // the dashboard already tells this person to ask PFD to add them.
    return NextResponse.json({ ok: true, recorded: 0, rebind });
  }

  // A computer or phone checking in with the restaurant's login (partner
  // portal A2, lib/screen-role.ts). It still gets the build and rebind
  // answers, but it is never written down: this row is the office's proof
  // that the KITCHEN is watching, and an owner's laptop must not keep a dead
  // tablet looking alive.
  if (body?.remote === true) {
    return NextResponse.json({ ok: true, recorded: 0, remote: true, rebind, ...serving() });
  }

  // Trimmed: this is written on every beat and read by a human working out
  // what is on a wall, not parsed.
  const userAgent = (req.headers.get("user-agent") ?? "").slice(0, 300) || null;
  const now = new Date().toISOString();

  /**
   * Whether the screen that sent this beat can actually ring (migration 030).
   *
   * Taken from the body rather than inferred: only the browser knows whether
   * its service worker holds a subscription right now. Anything that is not
   * an explicit boolean is recorded as null - "has not told us" - because an
   * older client that never sends the field must not be written down as
   * having alerts off.
   */
  const pushSubscribed = typeof body?.pushSubscribed === "boolean" ? body.pushSubscribed : null;

  // Which Android shell this screen runs in (migration 033). Same rule as
  // push_subscribed: only an explicit, sane integer is recorded; anything
  // else is null, "has not said", never "zero".
  const shellVersion =
    Number.isInteger(body?.shellVersion) && body.shellVersion > 0 && body.shellVersion < 1_000_000_000
      ? (body.shellVersion as number)
      : null;

  // Why the screen cannot ring, when it cannot (migration 037). Only one of
  // the gate's own four words is recorded; anything else is null, "has not
  // said". "blocked" on a kiosk is the office's problem - the Hexnode
  // notification policy is missing - and this is how the office finds out.
  const alertState = ALERT_STATES.has(body?.alertState) ? (body.alertState as string) : null;

  // Why, and when the gate last went up (migration 047, Workstream AG). Same
  // rule: only the gate's own reason codes; anything else is null. The raise
  // is written only when the beat carries one, so a beat that does not say
  // never erases the last one the office could see.
  const alertReason = REASONS.has(body?.alertReason) ? (body.alertReason as string) : null;
  const raisedAtMs = typeof body?.alertRaisedAt === "string" ? Date.parse(body.alertRaisedAt) : NaN;
  const alertRaised =
    Number.isFinite(raisedAtMs) && raisedAtMs > Date.now() - RAISED_AT_PAST_MS && raisedAtMs < Date.now() + RAISED_AT_FUTURE_MS
      ? {
          alert_raised_at: new Date(raisedAtMs).toISOString(),
          alert_raised_reason: REASONS.has(body?.alertRaisedReason) ? (body.alertRaisedReason as string) : null,
        }
      : {};

  // Whether the screen's order SOUND can play (migration 068, HP1, Tickets
  // #1909/#1078). Separate from alert_state on purpose: that is the push
  // permission gate, and a tablet can be allowed to notify while its browser
  // refuses to play audio until somebody touches the screen. Same rule as
  // push_subscribed: only an explicit boolean; anything else is null.
  const soundOk = typeof body?.soundOk === "boolean" ? body.soundOk : null;

  // Once a minute per restaurant is plenty (the client beats every two).
  // Anything faster is a bug or abuse, and at five hundred tablets a
  // runaway beat loop is the difference between a quiet database and a
  // busy one. 429, and the client treats it as "the server already has a
  // fresh beat" - which is true.
  const { data: recent } = await supabaseAdmin()
    .from("dashboard_heartbeats")
    .select("restaurant_id, last_seen_at")
    .in("restaurant_id", restaurantIds);
  const cutoff = Date.now() - HEARTBEAT_MIN_INTERVAL_MS;
  const tooSoon = (recent ?? []).every((r: any) => new Date(r.last_seen_at).getTime() > cutoff) && (recent ?? []).length === restaurantIds.length;
  if (tooSoon) {
    return NextResponse.json({ ok: false, recorded: 0, rate_limited: true, rebind, ...serving() }, { status: 429 });
  }

  const rows = (withSound: boolean) =>
    restaurantIds.map((restaurant_id) => ({
      restaurant_id,
      last_seen_at: now,
      user_agent: userAgent,
      push_subscribed: pushSubscribed,
      shell_version: shellVersion,
      alert_state: alertState,
      alert_reason: alertReason,
      ...alertRaised,
      ...(withSound ? { sound_ok: soundOk } : {}),
    }));
  let { error } = await supabaseAdmin()
    .from("dashboard_heartbeats")
    .upsert(rows(true), { onConflict: "restaurant_id" });
  // The beat is the office's proof the kitchen is watching. If the sound_ok
  // column is somehow not there yet (migration 068), record the beat without
  // it rather than lose every tablet's heartbeat over one new field.
  if (error && /sound_ok/.test(error.message ?? "")) {
    ({ error } = await supabaseAdmin().from("dashboard_heartbeats").upsert(rows(false), { onConflict: "restaurant_id" }));
  }

  if (error) {
    // Never fails the caller. A tablet that cannot record a heartbeat is
    // still showing orders, and breaking the dashboard over a monitoring
    // write would turn a reporting gap into an outage.
    console.error("heartbeat not recorded:", error.message);
    return NextResponse.json({ ok: false, recorded: 0, rebind, ...serving() });
  }

  return NextResponse.json({ ok: true, recorded: restaurantIds.length, rebind, ...serving() });
}

/**
 * What deployment answered, on the beat the tablet already sends. The
 * dashboard used to ask /api/version separately on the same cadence; one
 * request that says both is one fewer thing to reason about, and a beat
 * that failed to record still tells the tablet whether it is stale.
 */
function serving() {
  return {
    buildId: process.env.VERCEL_GIT_COMMIT_SHA || "dev",
    minShellVersion: minShellVersion(),
  };
}

/**
 * True when the tablet's device reference is bound (kiosk_devices) to a
 * restaurant this session does not cover - the office reassigned it in the
 * CRM after it signed in. A malformed or unknown reference, or a lookup
 * that fails, is false: this must never sign out a working screen by
 * accident.
 */
async function deviceMovedAway(deviceRef: unknown, restaurantIds: string[]): Promise<boolean> {
  if (!isDeviceRef(deviceRef)) return false;
  try {
    const { data } = await supabaseAdmin()
      .from("kiosk_devices")
      .select("restaurant_id")
      .eq("device_ref", deviceRef)
      .maybeSingle();
    return bindingMismatch((data as { restaurant_id?: string | null } | null)?.restaurant_id ?? null, restaurantIds);
  } catch {
    return false;
  }
}
