/**
 * Supabase implementation of the ZA2 PollStore (migrations 071 + 072).
 * Reads only what the poller needs; never selects customer columns.
 */
import { supabaseAdmin } from "./supabase-server";
import { LATE_ORDER_SETTING, parseLateOrderMinutes } from "./late-order";
import { HOT_AHEAD_MS, HOT_CANDIDATES_MAX, HOT_OVERDUE_MS, LATE_BACK_MS, LATE_PLACED_FROM_MS, parseMode, type ExistingOrder, type HotOrder, type LateOrder, type PollMode, type PollRunRecord, type PollStore, type SeenRow } from "./zuppler-poll";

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
      const full = await state().select("live_high_water, last_reconcile_at, search_blocked_until, search_429_streak, search_recovered_at").eq("id", 1).maybeSingle();
      // ZP3: before migration 083 the cooldown columns aren't there. The windows must still be read.
      const { data } = full.error ? await state().select("live_high_water, last_reconcile_at").eq("id", 1).maybeSingle() : full;
      return {
        liveHighWater: ms(data?.live_high_water),
        lastReconcileAt: ms(data?.last_reconcile_at),
        cooldown: full.error || !full.data ? null : { blockedUntil: ms(full.data.search_blocked_until), streak: Number(full.data.search_429_streak ?? 0), recoveredAt: ms(full.data.search_recovered_at) },
      };
    },

    async setCooldown(c) {
      const at = (t: number | null) => (t == null ? null : iso(t));
      const { error } = await state()
        .update({ search_blocked_until: at(c.blockedUntil), search_429_streak: c.streak, search_recovered_at: at(c.recoveredAt), updated_at: new Date().toISOString() })
        .eq("id", 1);
      if (error) throw new Error(`cooldown write failed: ${error.message}`);
    },

    async lateOrderMinutes() {
      const { data } = await admin.from("bridge_settings").select("value").eq("key", LATE_ORDER_SETTING).maybeSingle();
      return parseLateOrderMinutes(data?.value);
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

    // ZE1: orders past the hot window, for the late re-read. Paged: ten days can pass PostgREST's 1000-row page.
    async lateOrders(nowMs: number): Promise<LateOrder[]> {
      const rows: { external_id: string; due_time: string }[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await admin
          .from("orders")
          .select("external_id, due_time")
          .eq("source", "zuppler")
          .is("cancelled_at", null)
          .gte("received_at", iso(LATE_PLACED_FROM_MS))
          .gte("due_time", iso(nowMs - LATE_BACK_MS))
          .lt("due_time", iso(nowMs - HOT_OVERDUE_MS))
          .order("due_time", { ascending: true })
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (error) throw new Error(`late orders read failed: ${error.message}`);
        rows.push(...(data ?? []));
        if ((data ?? []).length < 1000) break;
      }
      const uuids = rows.map((r) => String(r.external_id).toLowerCase());
      const readAt = new Map<string, string>();
      for (const part of chunks(uuids)) {
        const { data, error } = await admin.from("zuppler_hot_reads").select("order_uuid, read_at").in("order_uuid", part);
        if (error) throw new Error(`zuppler_hot_reads read failed: ${error.message}`);
        for (const r of data ?? []) readAt.set(r.order_uuid, r.read_at);
      }
      return rows.map((r, i) => ({ uuid: uuids[i]!, dueAt: r.due_time, rereadAt: readAt.get(uuids[i]!) ?? null }));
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
