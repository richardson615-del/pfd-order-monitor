/**
 * ZX6a: the Supabase side of the ZDS capture (migration 080).
 */
import { supabaseAdmin } from "./supabase-server";
import { parseCaptureReply, type ZdsHealth, type ZdsStore } from "./zds";

export const ZDS_ROW_COLS =
  "id, received_at, method, path, query_keys, header_names, content_type, body_format, body_json, body_text, size_bytes, truncated, key_location, auth_ok, reply_mode, response_status";

export function supabaseZdsStore(admin: any = supabaseAdmin()): ZdsStore {
  return {
    async captureReply() {
      const { data, error } = await admin.from("bridge_settings").select("value").eq("key", "zds_capture_reply").maybeSingle();
      if (error) throw new Error(`bridge_settings zds_capture_reply: ${error.message}`);
      return parseCaptureReply(data?.value);
    },
    async insert(row) {
      const { error } = await admin.from("zds_inbound_requests").insert(row);
      if (error) throw new Error(`zds_inbound_requests insert failed: ${error.message}`);
    },
    async prune(olderThan) {
      await admin.from("zds_inbound_requests").delete().lt("received_at", olderThan.toISOString());
    },
  };
}

export const ZDS_LIST_MAX = 200;

export function parseListLimit(v: string | null): number {
  const n = Number.parseInt(v ?? "", 10);
  if (!Number.isFinite(n) || n < 1) return 50;
  return Math.min(n, ZDS_LIST_MAX);
}

/** Newest first, already redacted at write time. */
export async function listZdsRequests(limit: number, admin: any = supabaseAdmin()) {
  const { data, error } = await admin
    .from("zds_inbound_requests")
    .select(ZDS_ROW_COLS)
    .order("received_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`zds_inbound_requests read failed: ${error.message}`);
  return data ?? [];
}

/** /api/health `zds`: numbers and one timestamp. Null when unreadable (migration not applied yet). */
export async function collectZdsHealth(now: Date = new Date(), admin: any = supabaseAdmin()): Promise<ZdsHealth | null> {
  try {
    const since = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const [all, bad, last] = await Promise.all([
      admin.from("zds_inbound_requests").select("id", { count: "exact", head: true }).gte("received_at", since),
      admin.from("zds_inbound_requests").select("id", { count: "exact", head: true }).gte("received_at", since).eq("auth_ok", false),
      admin.from("zds_inbound_requests").select("received_at").order("received_at", { ascending: false }).limit(1).maybeSingle(),
    ]);
    if (all.error || bad.error || last.error) return null;
    return {
      requests_24h: all.count ?? 0,
      last_at: last.data?.received_at ?? null,
      auth_failures_24h: bad.count ?? 0,
    };
  } catch {
    return null;
  }
}
