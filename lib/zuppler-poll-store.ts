/**
 * Supabase implementation of the ZA2 PollStore (migrations 071 + 072).
 * Reads only what the poller needs; never selects customer columns.
 */
import { supabaseAdmin } from "./supabase-server";
import { HOT_AHEAD_MS, HOT_CANDIDATES_MAX, HOT_OVERDUE_MS, parseMode, type ExistingOrder, type HotOrder, type PollMode, type PollRunRecord, type PollStore, type SeenRow } from "./zuppler-poll";

const CHUNK = 200;
const chunks = <T,>(xs: T[], n = CHUNK) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const iso = (ms: number) => new Date(ms).toISOString();
const ms = (v: string | null | undefined) => (v ? Date.parse(v) : null);

/** zuppler_poll_mode from bridge_settings; unreadable or unknown -> shadow (which writes nothing to orders). */
export async function readPollMode(admin: any = supabaseAdmin()): Promise<PollMode> {
  const { data, error } = await admin.from("bridge_settings").select("value").eq("key", "zuppler_poll_mode").maybeSingle();
  if (error) return "shadow";
  return parseMode(data?.value);
}

export function supabasePollStore(admin: any = supabaseAdmin()): PollStore {
  const state = () => admin.from("zuppler_poller_state");
  return {
    getMode: () => readPollMode(admin),

    async tryLease(owner, nowMs, untilMs) {
      const { data, error } = await state()
        .update({ lock_owner: owner, lock_until: iso(untilMs), updated_at: iso(nowMs) })
        .eq("id", 1)
        .or(`lock_until.is.null,lock_until.lt.${iso(nowMs)}`)
        .select("id");
      if (error) return false;
      return Array.isArray(data) && data.length === 1;
    },

    async releaseLease(owner) {
      await state().update({ lock_owner: null, lock_until: null }).eq("id", 1).eq("lock_owner", owner);
    },

    async getState() {
      const { data } = await state().select("live_high_water, last_reconcile_at").eq("id", 1).maybeSingle();
      return { liveHighWater: ms(data?.live_high_water), lastReconcileAt: ms(data?.last_reconcile_at) };
    },

    async setHighWater(t) {
      await state().update({ live_high_water: iso(t), updated_at: new Date().toISOString() }).eq("id", 1);
    },

    async setReconciled(t) {
      await state().update({ last_reconcile_at: iso(t), updated_at: new Date().toISOString() }).eq("id", 1);
    },

    async mappedZupplerIds() {
      const [links, legacy] = await Promise.all([
        admin.from("restaurant_zuppler_ids").select("zuppler_restaurant_id"),
        admin.from("restaurants").select("zuppler_restaurant_id").not("zuppler_restaurant_id", "is", null),
      ]);
      if (links.error) throw new Error(`restaurant_zuppler_ids read failed: ${links.error.message}`);
      if (legacy.error) throw new Error(`restaurants read failed: ${legacy.error.message}`);
      const ids = [...(links.data ?? []), ...(legacy.data ?? [])]
        .map((r: { zuppler_restaurant_id: unknown }) => Number(String(r.zuppler_restaurant_id ?? "").trim()))
        .filter((n: number) => Number.isInteger(n) && n > 0);
      return [...new Set<number>(ids)].sort((a, b) => a - b);
    },

    async existingOrders(uuids) {
      const out = new Map<string, ExistingOrder>();
      for (const part of chunks(uuids)) {
        if (!part.length) continue;
        const { data, error } = await admin.from("orders").select("id, external_id, cancelled_at").eq("source", "zuppler").in("external_id", part);
        if (error) throw new Error(`orders read failed: ${error.message}`);
        for (const r of data ?? []) out.set(String(r.external_id).toLowerCase(), { id: r.id, cancelled: Boolean(r.cancelled_at) });
      }
      return out;
    },

    async getSeen(uuids) {
      const out = new Map<string, SeenRow>();
      for (const part of chunks(uuids)) {
        if (!part.length) continue;
        const { data, error } = await admin.from("zuppler_poll_seen").select("*").in("order_uuid", part);
        if (error) throw new Error(`zuppler_poll_seen read failed: ${error.message}`);
        for (const r of data ?? []) out.set(r.order_uuid, { ...r, last_total: r.last_total == null ? null : Number(r.last_total) });
      }
      return out;
    },

    async upsertSeen(rows) {
      for (const part of chunks(rows)) {
        const { error } = await admin.from("zuppler_poll_seen").upsert(part, { onConflict: "order_uuid" });
        if (error) throw new Error(`zuppler_poll_seen write failed: ${error.message}`);
      }
    },

    async recordRun(run: PollRunRecord) {
      const { error } = await admin.from("zuppler_poll_runs").insert(run);
      if (error) console.error("zuppler poll: run record failed -", error.message);
    },

    // ZS1 (075): the hot re-read's candidates - open Zuppler orders by due time
    // (no customer columns), with when each was last loaded (zuppler_hot_reads).
    async hotOrders(nowMs: number): Promise<HotOrder[]> {
      const { data, error } = await admin
        .from("orders")
        .select("external_id, due_time, status, driver_status, cancelled_at")
        .eq("source", "zuppler")
        .is("cancelled_at", null)
        .not("status", "in", "(completed,cancelled)")
        .gte("due_time", iso(nowMs - HOT_OVERDUE_MS))
        .lte("due_time", iso(nowMs + HOT_AHEAD_MS))
        .order("due_time", { ascending: true })
        .limit(HOT_CANDIDATES_MAX);
      if (error) throw new Error(`hot orders read failed: ${error.message}`);
      const rows = (data ?? []) as any[];
      const uuids = rows.map((r) => String(r.external_id).toLowerCase());
      const readAt = new Map<string, string>();
      for (const part of chunks(uuids)) {
        if (!part.length) continue;
        const { data: reads, error: readErr } = await admin.from("zuppler_hot_reads").select("order_uuid, read_at").in("order_uuid", part);
        if (readErr) throw new Error(`zuppler_hot_reads read failed: ${readErr.message}`);
        for (const r of reads ?? []) readAt.set(r.order_uuid, r.read_at);
      }
      return rows.map((r, i) => ({
        uuid: uuids[i]!,
        dueAt: r.due_time ?? null,
        rereadAt: readAt.get(uuids[i]!) ?? null,
        status: r.status ?? null,
        driverStatus: r.driver_status ?? null,
        cancelled: Boolean(r.cancelled_at),
      }));
    },

    async markReread(uuids: string[], atMs: number) {
      const rows = [...new Set(uuids.map((u) => u.toLowerCase()))].map((order_uuid) => ({ order_uuid, read_at: iso(atMs) }));
      for (const part of chunks(rows)) {
        const { error } = await admin.from("zuppler_hot_reads").upsert(part, { onConflict: "order_uuid" });
        if (error) console.error("zuppler poll: reread stamp failed -", error.message);
      }
    },
  };
}

/**
 * ZA5: true when the poller is live and has already re-read (or ingested,
 * updated, cancelled) this order at or after `sinceIso` - so an "Order
 * Updated" email that arrived before that re-read has nothing left to add and
 * must not trigger a second one. Any doubt -> false (the email re-reads).
 */
export function pollerActedSince(seen: { last_action: string | null; last_action_at: string | null } | null, mode: PollMode, sinceIso: string | null): boolean {
  if (mode !== "live" || !seen?.last_action || !seen.last_action_at || !sinceIso) return false;
  if (!/^(reread|update|ingest|cancel):/.test(seen.last_action) || /:error$/.test(seen.last_action)) return false;
  const acted = Date.parse(seen.last_action_at);
  const since = Date.parse(sinceIso);
  return Number.isFinite(acted) && Number.isFinite(since) && acted >= since;
}

export async function pollerAlreadyReread(orderUuid: string, sinceIso: string | null, admin: any = supabaseAdmin()): Promise<boolean> {
  try {
    const mode = await readPollMode(admin);
    if (mode !== "live") return false;
    const { data } = await admin.from("zuppler_poll_seen").select("last_action, last_action_at").eq("order_uuid", orderUuid.toLowerCase()).maybeSingle();
    return pollerActedSince(data ?? null, mode, sinceIso);
  } catch {
    return false;
  }
}
