import { NextRequest, NextResponse } from "next/server";
import { authorizeCrmWrite } from "@/lib/crm-auth";
import { listZdsRequests, parseListLimit } from "@/lib/zds-store";

export const dynamic = "force-dynamic";

/**
 * GET /api/crm/zds/requests?limit=50   (CRM write key)
 *
 * ZX6a: the captured ZDS requests, newest first, so the DataDreamers format
 * can be read without database access. Rows were redacted when stored (no
 * Location Key, credentials, phones or emails). limit 1-200, default 50.
 * Contract: docs/crm-bridge-contract.md "ZDS receiver (capture)".
 */
export async function GET(req: NextRequest) {
  const denied = authorizeCrmWrite(req);
  if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status });
  const limit = parseListLimit(req.nextUrl.searchParams.get("limit"));
  try {
    const requests = await listZdsRequests(limit);
    return NextResponse.json({ generated_at: new Date().toISOString(), limit, requests });
  } catch (err: any) {
    console.error("zds requests read failed", err?.message ?? err);
    return NextResponse.json({ error: "bridge_error" }, { status: 500 });
  }
}
