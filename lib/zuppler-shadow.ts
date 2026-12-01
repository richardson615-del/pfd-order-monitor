/**
 * The shadow acceptance numbers, ONE path for the report script
 * (scripts/zuppler-shadow-report.ts) and the ZA9 auto-promote cron, so
 * they can never disagree. Reads only.
 */
import { shadowComparison, type ShadowOrder, type ShadowReport } from "./zuppler-poll";

export interface ShadowData {
  rows: ShadowOrder[];
  report: ShadowReport;
}

export async function collectShadowReport(db: any, sinceIso: string): Promise<ShadowData> {
  const { data: orders, error } = await db
    .from("orders")
    .select("external_id, created_at, first_seen_via")
    .eq("source", "zuppler")
    .gte("created_at", sinceIso)
    .is("ingested_via", null)
    .limit(5000);
  if (error) throw new Error(error.message);
  const rows: ShadowOrder[] = (orders ?? []).map((o: any) => ({ ...o, external_id: String(o.external_id).toLowerCase() }));
  const uuids = rows.map((o) => o.external_id);
  const seen = new Map<string, { first_seen_at: string; would_ingest_at: string | null }>();
  for (let k = 0; k < uuids.length; k += 200) {
    const { data, error: e } = await db.from("zuppler_poll_seen").select("order_uuid, first_seen_at, would_ingest_at").in("order_uuid", uuids.slice(k, k + 200));
    if (e) throw new Error(e.message);
    for (const r of data ?? []) seen.set(r.order_uuid, r);
  }
  return { rows, report: shadowComparison(rows, seen) };
}
