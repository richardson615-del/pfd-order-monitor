/**
 * ZA2 acceptance: the shadow numbers. READ-ONLY.
 *
 *   npx tsx scripts/zuppler-shadow-report.ts [--hours 48] [--production]
 *
 * Compares every Zuppler order the webhook / email / sweep created in the
 * window (mapped restaurants only, by construction) with what the API poller
 * saw (zuppler_poll_seen):
 *   - missed by API: orders with no poller sighting at all (acceptance: 0);
 *   - earlier by: row created_at minus the poller's first "would ingest"
 *     sighting, in minutes (positive = the API would have been earlier);
 *   - poll runs: total, failed, failure reasons.
 * Prints counts, uuids of misses and minutes - never customer data.
 */
import { config } from "dotenv";
import { createClient } from "@supabase/supabase-js";
import { shadowComparison, type ShadowOrder } from "../lib/zuppler-poll";

const argv = process.argv.slice(2);
config({ path: argv.includes("--production") ? ".env.production.local" : ".env.local" });
config();
const i = argv.indexOf("--hours");
const hours = i >= 0 ? Number(argv[i + 1]) : 48;

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set (names only)");
  const db = createClient(url, key, { auth: { persistSession: false } });
  const since = new Date(Date.now() - hours * 3600_000).toISOString();

  const { data: orders, error } = await db
    .from("orders")
    .select("external_id, created_at, first_seen_via")
    .eq("source", "zuppler")
    .gte("created_at", since)
    .is("ingested_via", null)
    .limit(5000);
  if (error) throw new Error(error.message);
  const uuids = (orders ?? []).map((o) => String(o.external_id).toLowerCase());
  const seen = new Map<string, { first_seen_at: string; would_ingest_at: string | null }>();
  for (let k = 0; k < uuids.length; k += 200) {
    const { data } = await db.from("zuppler_poll_seen").select("order_uuid, first_seen_at, would_ingest_at").in("order_uuid", uuids.slice(k, k + 200));
    for (const r of data ?? []) seen.set(r.order_uuid, r);
  }
  const rows: ShadowOrder[] = (orders ?? []).map((o) => ({ ...o, external_id: String(o.external_id).toLowerCase() }));
  const rep = shadowComparison(rows, seen);

  const { data: runs } = await db.from("zuppler_poll_runs").select("kind, mode, ok, error").gte("started_at", since).limit(20000);
  const failed = (runs ?? []).filter((r) => r.ok === false);
  const reasons: Record<string, number> = {};
  for (const r of failed) {
    const k = String(r.error ?? "unknown").split(":")[0];
    reasons[k] = (reasons[k] ?? 0) + 1;
  }
  const byPath: Record<string, number> = {};
  for (const o of rows) byPath[o.first_seen_via ?? "null"] = (byPath[o.first_seen_via ?? "null"] ?? 0) + 1;

  console.log(`Zuppler shadow report - last ${hours} h (since ${since})`);
  console.log(`orders (webhook/email/sweep/api): ${rep.orders}   by first path: ${JSON.stringify(byPath)}`);
  console.log(`missed by API: ${rep.missedByApi.length}${rep.missedByApi.length ? `  -> ${rep.missedByApi.slice(0, 20).join(", ")}` : ""}`);
  console.log(`median earlier by: ${rep.medianEarlierBy ?? "n/a"} min over ${rep.earlierByMinutes.length} order(s)`);
  console.log(`poll runs: ${(runs ?? []).length}, failed: ${failed.length} ${JSON.stringify(reasons)}`);
  // Brief acceptance: 0 orders the webhook/email had that the poller lacked. Failed runs are shown, not gating.
  console.log(rep.missedByApi.length === 0 && rep.orders > 0 ? "ACCEPTANCE: clean" : "ACCEPTANCE: not clean - do not flip live");
}

main().catch((e) => {
  console.error(e?.message ?? e);
  process.exit(1);
});
