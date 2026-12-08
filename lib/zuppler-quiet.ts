/**
 * ZQ1: Zuppler jobs slow down overnight (brief
 * docs/briefs/2026-12-08-zuppler-quiet-hours.md). The Vercel crons stay
 * every minute; each run decides at the top whether it is a quiet run.
 *
 *   bridge_settings.zuppler_quiet_hours           "23:00-06:00" (default) | "off"
 *   bridge_settings.zuppler_quiet_poll_every_min  "5" (default)
 *
 * Quiet hours are read in America/Chicago (DST-safe: the local clock, not a
 * fixed UTC offset). A malformed setting is treated as "off" and logged once;
 * this module never throws.
 *
 * Busy override: while any open Zuppler order (not completed, not cancelled)
 * is due from 1 h ago to 3 h ahead - the set the hot re-read reads - the
 * decision is "full", quiet hours or not.
 */
import { HOT_AHEAD_MS, HOT_OVERDUE_MS } from "./zuppler-poll";

export const QUIET_TZ = "America/Chicago";
export const DEFAULT_QUIET_HOURS = "23:00-06:00";
export const DEFAULT_QUIET_EVERY_MIN = 5;
/** zuppler_poll_stale during quiet hours: everyMin x this many minutes. */
export const QUIET_STALE_FACTOR = 3;

export type QuietDecision = "full" | "slow_run" | "slow_skip";

export interface QuietWindow {
  /** Minutes after local midnight. */
  start: number;
  end: number;
}

const logged = new Set<string>();
function logOnce(key: string, msg: string) {
  if (logged.has(key)) return;
  logged.add(key);
  console.warn(msg);
}

/** "HH:MM-HH:MM" -> window; "off" / empty-means-default handled by the caller. null = malformed. */
export function parseQuietHours(v: string): QuietWindow | null {
  const m = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(v);
  if (!m) return null;
  const [h1, m1, h2, m2] = m.slice(1).map(Number);
  if (h1 > 23 || h2 > 23 || m1 > 59 || m2 > 59) return null;
  const start = h1 * 60 + m1;
  const end = h2 * 60 + m2;
  return start === end ? null : { start, end };
}

/**
 * The setting as stored (null / missing row = the default). "off" -> null.
 * Malformed -> null (off), logged once per distinct value.
 */
export function resolveQuietHours(setting: string | null | undefined): QuietWindow | null {
  if (setting == null || String(setting).trim() === "") return parseQuietHours(DEFAULT_QUIET_HOURS);
  const s = String(setting).trim();
  if (s.toLowerCase() === "off") return null;
  const w = parseQuietHours(s);
  if (!w) logOnce(`hours:${s}`, `zuppler quiet: bridge_settings.zuppler_quiet_hours = ${JSON.stringify(s.slice(0, 40))} is not HH:MM-HH:MM or off; treating it as off`);
  return w;
}

/** zuppler_quiet_poll_every_min: a whole number 1..60, else the default (logged once). */
export function resolveEveryMin(v: string | number | null | undefined): number {
  if (v == null || String(v).trim() === "") return DEFAULT_QUIET_EVERY_MIN;
  const n = Number(String(v).trim());
  if (Number.isInteger(n) && n >= 1 && n <= 60) return n;
  logOnce(`every:${v}`, `zuppler quiet: bridge_settings.zuppler_quiet_poll_every_min = ${JSON.stringify(String(v).slice(0, 20))} is not a whole number 1-60; using ${DEFAULT_QUIET_EVERY_MIN}`);
  return DEFAULT_QUIET_EVERY_MIN;
}

const fmt = new Intl.DateTimeFormat("en-US", { timeZone: QUIET_TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** Minutes after local midnight in America/Chicago. */
export function chicagoMinuteOfDay(nowMs: number): number {
  const parts = fmt.formatToParts(new Date(nowMs));
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0) % 24;
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

/** Is `now` inside the quiet window (start inclusive, end exclusive)? Pure. */
export function isQuietNow(nowMs: number, setting: string | null | undefined): boolean {
  const w = resolveQuietHours(setting);
  if (!w) return false;
  const t = chicagoMinuteOfDay(nowMs);
  return w.start < w.end ? t >= w.start && t < w.end : t >= w.start || t < w.end;
}

/**
 * full      outside quiet hours, quiet hours off, or the busy override.
 * slow_run  quiet, and this minute is divisible by everyMin: one sweep.
 * slow_skip quiet, any other minute: no Zuppler call.
 */
export function quietDecision(input: { now: number; setting: string | null | undefined; everyMin?: string | number | null; hasHotOrders: boolean }): QuietDecision {
  if (input.hasHotOrders || !isQuietNow(input.now, input.setting)) return "full";
  const every = resolveEveryMin(input.everyMin);
  return Math.floor(input.now / 60_000) % every === 0 ? "slow_run" : "slow_skip";
}

/**
 * zuppler_poll_stale's limit in minutes. Quiet when the clock is in quiet
 * hours now, or was everyMin minutes ago (so the first full run after 06:00
 * has time to land before a 5-minute limit applies again).
 */
export function pollStaleLimitMinutes(nowMs: number, setting: string | null | undefined, everyMin: string | number | null | undefined, daytimeLimit: number): number {
  const every = resolveEveryMin(everyMin);
  const quiet = isQuietNow(nowMs, setting) || isQuietNow(nowMs - every * 60_000, setting);
  return quiet ? Math.max(daytimeLimit, every * QUIET_STALE_FACTOR) : daytimeLimit;
}

// ------------------------------------------------------------------ reads

export interface QuietSettings {
  hours: string | null;
  everyMin: string | null;
}

/** Both settings in one read. A failed read -> nulls (= the defaults). */
export async function readQuietSettings(admin: any): Promise<QuietSettings> {
  try {
    const { data, error } = await admin.from("bridge_settings").select("key, value").in("key", ["zuppler_quiet_hours", "zuppler_quiet_poll_every_min"]);
    if (error) return { hours: null, everyMin: null };
    const get = (k: string) => (data ?? []).find((r: any) => r.key === k)?.value ?? null;
    return { hours: get("zuppler_quiet_hours"), everyMin: get("zuppler_quiet_poll_every_min") };
  } catch {
    return { hours: null, everyMin: null };
  }
}

/**
 * The busy override: any open Zuppler order due from 1 h ago to 3 h ahead
 * (the hot re-read's set, lib/zuppler-poll-store.ts hotOrders). A failed read
 * counts as busy - full speed is always safe.
 */
export async function hasHotZupplerOrders(admin: any, nowMs: number): Promise<boolean> {
  try {
    const { count, error } = await admin
      .from("orders")
      .select("id", { count: "exact", head: true })
      .eq("source", "zuppler")
      .is("cancelled_at", null)
      .not("status", "in", "(completed,cancelled)")
      .gte("due_time", new Date(nowMs - HOT_OVERDUE_MS).toISOString())
      .lte("due_time", new Date(nowMs + HOT_AHEAD_MS).toISOString());
    if (error) return true;
    return (count ?? 0) > 0;
  } catch {
    return true;
  }
}

/** The decision for this run. Only reads orders when the clock is in quiet hours. */
export async function readQuietDecision(admin: any, nowMs: number = Date.now()): Promise<QuietDecision> {
  const s = await readQuietSettings(admin);
  if (!isQuietNow(nowMs, s.hours)) return "full";
  const hot = await hasHotZupplerOrders(admin, nowMs);
  return quietDecision({ now: nowMs, setting: s.hours, everyMin: s.everyMin, hasHotOrders: hot });
}
