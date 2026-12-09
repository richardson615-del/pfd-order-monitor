/**
 * ZX1: the Supabase side of order status back to Zuppler (migration 079).
 * bridge_settings for the mode and pilot list, zuppler_status_writes for the
 * per-(order, action) row. Also the health collector for the two alarms.
 */
import { supabaseAdmin } from "../supabase-server";
import {
  PENDING_LEASE_MS,
  parsePilotList,
  parseStatusMode,
  summarizeStatusRows,
  type StatusStore,
  type StatusWriteRow,
  type ZupplerStatusHealth,
} from "./status";

const ROW_COLS = "id, order_id, action, state, mode, request, attempts, http_status, last_error, last_error_kind, response_message, sent_at, updated_at";

export function supabaseStatusStore(admin: any = supabaseAdmin()): StatusStore {
  const setting = async (key: string): Promise<string | null> => {
    const { data, error } = await admin.from("bridge_settings").select("value").eq("key", key).maybeSingle();
    if (error) throw new Error(`bridge_settings ${key}: ${error.message}`);
    return data?.value ?? null;
  };
  const get = async (orderId: string, action: string): Promise<StatusWriteRow | null> => {
    const { data, error } = await admin.from("zuppler_status_writes").select(ROW_COLS).eq("order_id", orderId).eq("action", action).maybeSingle();
    if (error) throw new Error(`zuppler_status_writes read failed: ${error.message}`);
    return (data as StatusWriteRow) ?? null;
  };
  return {
    // Unreadable (table missing, DB down) is off: the caller catches mode() throwing as off.
    mode: async () => parseStatusMode(await setting("zuppler_status_mode")),
    pilotRestaurants: async () => parsePilotList(await setting("zuppler_status_pilot_restaurants")),

    async loadOrder(orderId) {
      const { data, error } = await admin
        .from("orders")
        .select("id, restaurant_id, source, external_id, status, restaurants(crm_restaurant_id)")
        .eq("id", orderId)
        .maybeSingle();
      if (error) throw new Error(`orders read failed: ${error.message}`);
      if (!data) return null;
      const r = Array.isArray(data.restaurants) ? data.restaurants[0] : data.restaurants;
      return {
        id: data.id,
        restaurant_id: data.restaurant_id,
        crm_restaurant_id: r?.crm_restaurant_id ?? null,
        source: data.source ?? null,
        external_id: data.external_id ?? null,
        status: data.status ?? null,
      };
    },

    get,

    async recordWouldSend(row) {
      const { data, error } = await admin
        .from("zuppler_status_writes")
        .insert({ ...row, state: "would_send" })
        .select(ROW_COLS)
        .maybeSingle();
      if (!error && data) return data as StatusWriteRow;
      // 23505 = (order_id, action) already has a row: answer from it.
      if (error && error.code !== "23505") throw new Error(`zuppler_status_writes insert failed: ${error.message}`);
      const ex = await get(row.order_id, row.action);
      if (!ex) throw new Error("zuppler_status_writes conflict but row unreadable");
      return ex;
    },

    async claim(row, existing, nowMs) {
      const at = new Date(nowMs).toISOString();
      if (!existing) {
        const { data, error } = await admin
          .from("zuppler_status_writes")
          .insert({ ...row, state: "pending", first_attempt_at: at, last_attempt_at: at, updated_at: at })
          .select("id, attempts")
          .maybeSingle();
        if (!error && data) return { claimed: true as const, id: Number(data.id), attempts: Number(data.attempts ?? 0) };
        if (error && error.code !== "23505") throw new Error(`zuppler_status_writes claim failed: ${error.message}`);
        return { claimed: false as const }; // someone else inserted it a moment ago
      }
      if (existing.state === "sent") return { claimed: false as const };
      if (existing.state === "pending" && nowMs - Date.parse(existing.updated_at) < PENDING_LEASE_MS) return { claimed: false as const };
      // Optimistic: only if the row is still exactly what we read.
      const { data, error } = await admin
        .from("zuppler_status_writes")
        .update({
          state: "pending",
          mode: row.mode,
          request: row.request,
          actor: row.actor,
          last_attempt_at: at,
          updated_at: at,
          ...(existing.state === "would_send" ? { first_attempt_at: at } : {}),
        })
        .eq("id", existing.id)
        .eq("state", existing.state)
        .eq("updated_at", existing.updated_at)
        .select("id, attempts");
      if (error) throw new Error(`zuppler_status_writes claim failed: ${error.message}`);
      if (!Array.isArray(data) || data.length === 0) return { claimed: false as const };
      return { claimed: true as const, id: Number(data[0].id), attempts: Number(data[0].attempts ?? 0) };
    },

    async finish(id, patch) {
      const at = new Date().toISOString();
      const { sent, ...cols } = patch;
      const { error } = await admin
        .from("zuppler_status_writes")
        .update({ ...cols, last_attempt_at: at, updated_at: at, ...(sent ? { sent_at: at } : {}) })
        .eq("id", id);
      if (error) console.error("zuppler_status_writes finish failed", id, error.message);
    },
  };
}

/** Everything zupplerStatusIssues needs. Never throws; null when 079 can't be read. */
export async function collectZupplerStatusHealth(admin: any = supabaseAdmin(), now: Date = new Date()): Promise<ZupplerStatusHealth | null> {
  try {
    const { data: m, error: mErr } = await admin.from("bridge_settings").select("value").eq("key", "zuppler_status_mode").maybeSingle();
    if (mErr) return null;
    const mode = parseStatusMode(m?.value);
    if (mode === "off") return { mode, failing: [], lastSentAt: null, outage: null };
    const since = new Date(now.getTime() - 24 * 3600_000).toISOString();
    const { data, error } = await admin
      .from("zuppler_status_writes")
      .select("order_id, action, state, attempts, last_error, last_error_kind, first_attempt_at, last_attempt_at, sent_at, orders(external_id, restaurant_id)")
      .in("state", ["failed", "sent"])
      .gte("updated_at", since)
      .order("updated_at", { ascending: false })
      .limit(1000);
    if (error) return null;
    const rows = (data ?? []).map((r: any) => {
      const o = Array.isArray(r.orders) ? r.orders[0] : r.orders;
      return { ...r, uuid: o?.external_id ?? null, restaurant_id: o?.restaurant_id ?? null };
    });
    return summarizeStatusRows(mode, rows);
  } catch {
    return null;
  }
}
