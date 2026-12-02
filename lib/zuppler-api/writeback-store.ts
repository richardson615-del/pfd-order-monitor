/**
 * ZS4: the Supabase side of the Zuppler write-back (migration 076).
 * bridge_settings for the mode, zuppler_writebacks for the idempotency claim.
 */
import { supabaseAdmin } from "../supabase-server";
import { parseMode, type WritebackRow, type WritebackStore } from "./edit";

const ROW_COLS = "id, edit_id, kind, request, status, http_status, error, applied, revision";

export function supabaseWritebackStore(admin: any = supabaseAdmin()): WritebackStore {
  const setting = async (key: string): Promise<string | null> => {
    const { data, error } = await admin.from("bridge_settings").select("value").eq("key", key).maybeSingle();
    if (error) throw new Error(`bridge_settings ${key}: ${error.message}`);
    return data?.value ?? null;
  };
  return {
    // Unreadable (table missing, DB down) is off: mode() throwing is caught by the caller as off.
    mode: async () => parseMode(await setting("zuppler_writeback_mode")),
    pilotRestaurant: () => setting("zuppler_writeback_pilot_restaurant"),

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

    async claim(row) {
      const { data, error } = await admin.from("zuppler_writebacks").insert(row).select("id").maybeSingle();
      if (!error && data) return { claimed: true as const, id: Number(data.id) };
      // 23505 = the (order_id, edit_id) claim already exists.
      if (error && error.code !== "23505") throw new Error(`zuppler_writebacks claim failed: ${error.message}`);
      const { data: ex, error: readError } = await admin
        .from("zuppler_writebacks")
        .select(ROW_COLS)
        .eq("order_id", row.order_id)
        .eq("edit_id", row.edit_id)
        .maybeSingle();
      if (readError || !ex) throw new Error(`zuppler_writebacks claim conflict but row unreadable: ${readError?.message ?? "missing"}`);
      return { claimed: false as const, existing: ex as WritebackRow };
    },

    async finish(id, patch) {
      const done = patch.status && patch.status !== "pending" ? { finished_at: new Date().toISOString() } : {};
      const { error } = await admin.from("zuppler_writebacks").update({ ...patch, ...done }).eq("id", id);
      if (error) console.error("zuppler_writebacks finish failed", id, error.message);
    },
  };
}
