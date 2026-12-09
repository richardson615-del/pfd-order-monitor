import { NextRequest, NextResponse } from "next/server";
import { captureZdsRequest } from "@/lib/zds";
import { supabaseZdsStore } from "@/lib/zds-store";

export const dynamic = "force-dynamic";

/**
 * ANY /api/zds and /api/zds/<anything>   (ZDS_LOCATION_KEY)
 *
 * ZX6a capture (brief docs/briefs/2026-12-09-zx6-zds-receiver.md): the Base
 * URL of a DataDreamers-type Zuppler delivery market points here. Every call
 * is recorded, redacted, in zds_inbound_requests (lib/zds.ts) and answered:
 *   200 { success: true }                         key found (default)
 *   422 { success: false, available: false }      key found, zds_capture_reply = unavailable
 *   401 { success: false, error: "unauthorized" } no / wrong key (still recorded)
 *   503 zds_not_configured                        ZDS_LOCATION_KEY unset (still recorded)
 * The key is looked for in any header, the query and the body.
 *
 * NEVER creates an order: nothing here reaches ingest. ZX6b builds the
 * receiver from what this captures.
 */
async function handle(req: NextRequest, ctx: { params: { path?: string[] } }) {
  const reply = await captureZdsRequest(req, ctx.params?.path, {
    store: supabaseZdsStore(),
    locationKey: process.env.ZDS_LOCATION_KEY,
  });
  if (reply.body === null) return new NextResponse(null, { status: reply.status });
  return NextResponse.json(reply.body, { status: reply.status });
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
export const HEAD = handle;
export const OPTIONS = handle;
