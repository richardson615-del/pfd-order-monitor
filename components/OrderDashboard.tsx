"use client";

import { heldFromKitchen } from "@/lib/advance-order";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { supabaseBrowser } from "@/lib/supabase-browser";
import { Order } from "@/lib/types";
import OrderCard from "./OrderCard";
import CompletedRow from "./CompletedRow";
import SalesTab from "./SalesTab";
import Scoreboard from "./Scoreboard";
import MenuEditor from "./MenuEditor";
import MoneyTab from "./MoneyTab";
import StoreTab from "./StoreTab";
import type { KitchenAlert } from "@/lib/kitchen-alerts";
import { clockLabel as storeClock } from "@/lib/store";
import { acceptMinutes, busyLine, liveBusy, type LiveBusy } from "@/lib/cook-time";
import DispatchMessages from "./DispatchMessages";
import { AGE_LATE_MS, bucketOf, isScheduled, type DisplayMode } from "@/lib/order-display";
import { countsForHistory, money } from "@/lib/history";
import { restaurantSaleCents } from "@/lib/sales";
import { Brand } from "./Brand";
import { clockLabel } from "@/lib/clock";
import AlertGate from "./AlertGate";
import type { AlertGateState, AlertReason } from "@/lib/alert-gate";
import ReadyScreen from "./ReadyScreen";
import { KIOSK_WIFI_HINT, OFFLINE_FOOTER, offlineNotice } from "@/lib/first-run";
import { isSetupDone, markSetupDone, readDeviceRefCache, rememberDeviceRef, writeRestaurantCache } from "@/lib/kiosk-cache";
import {
  SHELL_VERSION_KEY,
  readShellVersion,
  shellNeedsUpdate,
  shouldReloadNow,
  updateAvailable,
} from "@/lib/app-update";
import AppNav, { type TabKey, type NavTab } from "@/components/AppNav";
import { SCREEN_ROLE_KEY, screenRole, type ScreenRole } from "@/lib/screen-role";
import { unseenChanges } from "@/lib/order-change-banner";
import { armAudio, isAudioArmed, onAudioStateChange, playChime, playNewOrderAlert, playOvertimeTone } from "@/lib/sound";
import { heroSummary, kitchenSort, newlyOver } from "@/lib/countdown";
import {
  POLL_ONLY_MS,
  SW_ORDER_MESSAGE,
  SYNC_TIMEOUT_MS,
  advanceCursor,
  mergeOrders,
  ordersListView,
  pollConnection,
  pollOverdue,
  realtimeOrdersEnabled,
  sessionProbeResult,
  sessionVerdict,
  shouldResync,
  signInPath,
  syncFailureKind,
  syncFailureText,
  syncPlan,
  syncRetryDelayMs,
  withTimeout,
  type SessionProbe,
  type SessionRead,
  type SyncFailure,
} from "@/lib/order-sync";
import {
  Connection,
  isStale,
  kioskWarning,
  pollDelayMs,
  reloadHoldMs,
  realtimeConnection,
  unaccepted,
  liveState,
  HEARTBEAT_EVERY_MS,
} from "@/lib/kiosk";

/**
 * What the lists are called.
 *
 * Two lists and a history (Nick, 2026-09-16). "Orders" is everything in
 * the kitchen today; "Completed" is what was finished today; "Past week"
 * is read-only. Inside Orders (I3, Nick 2026-09-17): a new order chimes
 * until somebody taps ACCEPT, which starts a countdown from the
 * restaurant's prep target; COMPLETE ends it. An order nobody accepted
 * stops chiming six hours after it arrived but stays on the list.
 */

export default function OrderDashboard({
  initialOrders,
  restaurantId,
  mode,
  restaurantName,
  timezone,
  prepMinutes: initialPrepMinutes,
  initialOrdersOk = true,
}: {
  initialOrders: Order[];
  /** HP1: false when the server's own first read of the orders failed - an empty list is then "not known", not "no orders". */
  initialOrdersOk?: boolean;
  restaurantId: string;
  /** kitchen or standard, from the restaurant's own setting. */
  mode: DisplayMode;
  restaurantName: string;
  /**
   * IANA zone for the header clock, from restaurants.timezone (migration
   * 032). Null means nobody has told us, and the clock shows device time -
   * the CRM pushes the account's real zone, because tablets are provisioned
   * in Nashville and a screen in eastern Kentucky would otherwise read an
   * hour slow all day.
   */
  timezone: string | null;
  /** The restaurant's prep target, minutes (restaurants.prep_minutes, default 25) - what Accept counts down from. */
  prepMinutes: number;
}) {
  const [orders, setOrders] = useState<Order[]>(initialOrders);
  const [tab, setTab] = useState<TabKey>("orders");
  // Store tab (migration 052): the live pause, for the strip over the tabs. Polled once a minute.
  const [storePause, setStorePause] = useState<{ until: string; reason: string | null } | null>(null);
  // BT1: the busy boost, read with the pause. The clock ends it on screen; this poll hears about one the CRM ended.
  const [kitchenBusy, setKitchenBusy] = useState<LiveBusy | null>(null);
  const [endingBusy, setEndingBusy] = useState(false);
  const [busyError, setBusyError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const read = async () => {
      try {
        const res = await fetch("/api/dashboard/store", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (cancelled) return;
        setStorePause(data?.pause ?? null);
        setKitchenBusy(data?.busy ?? null);
      } catch {
        /* keep what we have */
      }
    };
    void read();
    const t = window.setInterval(read, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(t);
    };
  }, []);
  // KT1 (Ticket #779): the default cook time, changeable on the Store tab without a reload.
  const [prepMinutes, setPrepMinutes] = useState(initialPrepMinutes);
  // KT1: this restaurant's printer/tablet alerts, for the Store tab list and the banner over the orders. Every two minutes.
  const [kitchenAlerts, setKitchenAlerts] = useState<KitchenAlert[] | null | undefined>(undefined);
  const [alertBanner, setAlertBanner] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const read = async () => {
      try {
        const res = await fetch("/api/dashboard/alerts", { cache: "no-store" });
        const data = await res.json().catch(() => null);
        if (cancelled) return;
        if (!res.ok || !data) return setKitchenAlerts((a) => a ?? null);
        setKitchenAlerts(Array.isArray(data.alerts) ? data.alerts : []);
        setAlertBanner(typeof data.banner === "string" ? data.banner : null);
      } catch {
        /* keep what we have */
      }
    };
    void read();
    const t = window.setInterval(read, 120_000);
    return () => {
      cancelled = true;
      window.clearInterval(t);
    };
  }, []);
  const [connection, setConnection] = useState<Connection>("connecting");
  const [soundArmed, setSoundArmed] = useState(true); // assume ok until checked
  // HP1: whether the sound check has answered yet, so the heartbeat reports what was seen and never the assumption above.
  const [soundChecked, setSoundChecked] = useState(false);
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);
  /**
   * HP1 (Tickets #1909, #1078). What the last failed sync was, for the strip;
   * whether the list on screen is a real answer (an empty list is only "no
   * orders" when it is); and whether the server has said this screen is
   * signed out, which sends it to sign-in. See lib/order-sync.ts.
   */
  const [syncFailure, setSyncFailure] = useState<SyncFailure | null>(null);
  const [listConfirmed, setListConfirmed] = useState(initialOrdersOk);
  const [signedOut, setSignedOut] = useState(false);
  /**
   * When the office last heard from this screen, and whether this browser has
   * a push subscription. Both feed the status pill. null means NOT YET KNOWN,
   * which is not the same as missing - see liveState().
   */
  const [heartbeatOkAt, setHeartbeatOkAt] = useState<number | null>(null);
  const [pushSubscribed, setPushSubscribed] = useState<boolean | null>(null);
  /**
   * Which gate state the alert hook landed on, for the heartbeat. "blocked"
   * on a managed kiosk means the Hexnode notification policy is missing or
   * changed - nothing at the store can fix that, so the office has to see
   * it (migration 037). null until the hook has read anything.
   */
  const [alertState, setAlertState] = useState<AlertGateState | null>(null);
  /**
   * Why (lib/alert-gate.ts AlertReason), and when the gate last went up and
   * why it did - so the office can tell a tablet whose gate keeps coming
   * back from one that never had alerts on (Workstream AG, migration 047).
   */
  const [alertReason, setAlertReason] = useState<AlertReason | null>(null);
  const [alertRaise, setAlertRaise] = useState<{ at: string; reason: AlertReason | null } | null>(null);
  const lastAlertState = useRef<AlertGateState | null>(null);
  const onAlertStateChange = useCallback((subscribed: boolean, state: AlertGateState, reason: AlertReason | null) => {
    setPushSubscribed(subscribed);
    setAlertState(state);
    setAlertReason(reason);
    // A raise is any move onto a gate from the orders, or from nothing yet.
    if (state !== "hidden" && (lastAlertState.current === null || lastAlertState.current === "hidden")) {
      setAlertRaise({ at: new Date().toISOString(), reason });
    }
    lastAlertState.current = state;
  }, []);

  /**
   * First run on this device (Workstream I). null until read - localStorage
   * is not available during the server render, and a Ready screen that
   * flashes over a working tablet on every load would be worse than none.
   * The restaurant is remembered at the same time, so the offline page and
   * the Pairing screen can name it without a network.
   */
  const [firstRun, setFirstRun] = useState<boolean | null>(null);
  useEffect(() => {
    writeRestaurantCache({ id: restaurantId, name: restaurantName });
    setFirstRun(!isSetupDone());
    // The shell's ?device= reference, kept so a lost session still knows
    // which tablet this is (lib/device-binding.ts).
    rememberDeviceRef(window.location.href);
  }, [restaurantId, restaurantName]);
  const finishSetup = useCallback(() => {
    markSetupDone();
    setFirstRun(false);
  }, []);

  /**
   * Which Android shell this page runs inside, from the TWA's ?shell= param
   * (remembered, because the login redirect drops it), and the oldest shell
   * the office is happy with, from the heartbeat. Neither asks the
   * restaurant for anything: the MDM pushes shells.
   */
  const [shellVersion, setShellVersion] = useState<number | null>(null);
  const [minShell, setMinShell] = useState<number>(0);
  useEffect(() => {
    let remembered: string | null = null;
    try {
      remembered = window.localStorage.getItem(SHELL_VERSION_KEY);
    } catch {}
    const v = readShellVersion(window.location.href, remembered);
    setShellVersion(v);
    if (v !== null && String(v) !== remembered) {
      try {
        window.localStorage.setItem(SHELL_VERSION_KEY, String(v));
      } catch {}
    }
  }, []);
  /**
   * Kitchen tablet, or somebody checking in from a computer or phone with the
   * same login (lib/screen-role.ts). null until read: nothing that depends on
   * it - the alert gate, the heartbeat - runs before it is known.
   */
  const [role, setRole] = useState<ScreenRole | null>(null);
  useEffect(() => {
    let chosen: string | null = null;
    try {
      chosen = window.localStorage.getItem(SCREEN_ROLE_KEY);
    } catch {}
    let remembered: string | null = null;
    try {
      remembered = window.localStorage.getItem(SHELL_VERSION_KEY);
    } catch {}
    setRole(
      screenRole({
        shellVersion: readShellVersion(window.location.href, remembered),
        deviceRef: readDeviceRefCache(),
        pointerFine: window.matchMedia?.("(pointer: fine)").matches ?? false,
        shortSide: Math.min(window.screen?.width ?? 0, window.screen?.height ?? 0),
        chosen,
      })
    );
  }, []);
  const chooseRole = useCallback((next: ScreenRole) => {
    try {
      window.localStorage.setItem(SCREEN_ROLE_KEY, next);
    } catch {}
    setRole(next);
  }, []);

  const [now, setNow] = useState(() => Date.now());
  const soundIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  /**
   * What the chime is sounding for: orders nobody here has ACCEPTED (I3).
   * Bounded to the six-hour window so a tablet does not ring all day about
   * a backlog nobody is going to cook.
   */
  // 061: an advance order stays off this screen (no card, no chime) until it
  // goes to the kitchen. Read every second against `now`, so a hold whose time
  // has passed shows even if the release never reached this tablet.
  const kitchenOrders = useMemo(() => orders.filter((o) => !heldFromKitchen(o, now)), [orders, now]);
  const waiting = useMemo(() => unaccepted(kitchenOrders), [kitchenOrders]);
  // ZS1: an order whose items, options or due time changed in Zuppler rings
  // too, until somebody taps its "Order changed" bar.
  const changedUnseen = useMemo(() => unseenChanges(kitchenOrders), [kitchenOrders]);
  const hasNewOrders = waiting.length > 0 || changedUnseen.length > 0;

  /**
   * Accept, Ready and Running late, from a card. One PATCH each; the row the
   * server hands back replaces ours, so the countdown runs from the
   * server's ready_by and two screens at one restaurant agree to the
   * second. A second Accept or Ready is a no-op on the server (accepted_at
   * and ready_at are never rewritten) and harmless here.
   */
  const patchOrder = useCallback(async (order: Order, body: Record<string, unknown>) => {
    try {
      const res = await fetch(`/api/orders/${order.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.order) {
        const updated = data.order as Order;
        setOrders((prev) => prev.map((o) => (o.id === updated.id ? updated : o)));
      }
    } catch {
      // The card keeps ringing (or counting); the next tap or the next poll settles it.
    }
  }, []);
  // PA5: Accept carries the minutes the kitchen picked (the prep target when none).
  const accept = useCallback((order: Order, minutes?: number) => patchOrder(order, minutes ? { accepted: true, minutes } : { accepted: true }), [patchOrder]);
  const markReady = useCallback((order: Order) => patchOrder(order, { ready: true }), [patchOrder]);
  const retime = useCallback((order: Order, minutes: number) => patchOrder(order, { minutes }), [patchOrder]);
  // 2026-11-09 (Matt): the customer collected a pickup order - completed, off the list.
  const pickedUp = useCallback((order: Order) => patchOrder(order, { status: "completed" }), [patchOrder]);
  // ED3: the "Customer details changed" bar was read - clears it on every screen.
  const customerSeen = useCallback((order: Order) => patchOrder(order, { customer_seen: true }), [patchOrder]);
  // ZS1: the "Order changed" bar was read - clears it on every screen and stops the ring.
  const changeSeen = useCallback((order: Order) => patchOrder(order, { change_seen: true }), [patchOrder]);

  /**
   * One short chime the moment a countdown crosses zero - once per order,
   * not repeating (Nick, 2026-09-17). Seeded with whatever is already over
   * when the screen loads, so a reload does not re-announce an order that
   * went over an hour ago.
   */
  const overRef = useRef<Set<string> | null>(null);

  /**
   * Reconcile against the database directly.
   *
   * This is the feed, not a backstop: Realtime is opt-in since 2026-09-16
   * (lib/order-sync.ts says why) and off by default, so the list is kept
   * current by this poll plus the service worker's nudge when a push
   * lands. Incremental - "changed since the last row I saw", by
   * orders.updated_at - with a full pull on load, on return to the
   * foreground, after a failure, and once an hour regardless. A websocket
   * that has been open for three weeks on a kitchen wall and quietly died
   * was the failure the poll always existed to survive; now it is simply
   * how orders arrive.
   */
  const cursorRef = useRef<string | null>(advanceCursor(null, initialOrders));
  const lastFullAtRef = useRef<number | null>(Date.now());
  const pollFailuresRef = useRef(0);
  const pollEverOkRef = useRef(false);
  // HP1: when a sync last STARTED (for the focus/online triggers and the
  // watchdog), the backoff retry's timer, one-sync-at-a-time, and whether
  // this screen is already on its way to sign-in.
  const lastAttemptRef = useRef<number | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncBusyRef = useRef(false);
  const syncQueuedRef = useRef<"full" | "any" | null>(null);
  const leavingRef = useRef(false);
  const roleRef = useRef<ScreenRole | null>(null);
  roleRef.current = role;

  const failSync = useCallback((failure: SyncFailure) => {
    // One blip is not an outage; two in a row and the screen must stop
    // claiming it can receive orders. The next successful poll is a
    // full one, so nothing that changed during the gap is skipped.
    pollFailuresRef.current += 1;
    lastFullAtRef.current = null;
    setSyncFailure(failure);
    if (!realtimeOrdersEnabled()) setConnection(pollConnection({ everSucceeded: pollEverOkRef.current, failures: pollFailuresRef.current }));
  }, []);

  /**
   * The server says nobody is signed in on this browser. Say so and go
   * where the middleware would send a reload: /link, which signs a Hexnode
   * kiosk back in by itself (bootstrap by device reference) and shows a
   * link code on any other tablet. Never an empty order list.
   */
  const goSignIn = useCallback(() => {
    // A rebind (the office moved this tablet) signs out on purpose and is
    // already on its way to /link - leave it to that.
    if (leavingRef.current || rebindingRef.current) return;
    leavingRef.current = true;
    setSignedOut(true);
    window.setTimeout(() => window.location.assign(signInPath(roleRef.current)), 1_500);
  }, []);

  const syncOnce = useCallback(
    async (force: "full" | null) => {
      const supabase = supabaseBrowser();
      const now = Date.now();
      lastAttemptRef.current = now;
      const online = typeof navigator === "undefined" || navigator.onLine !== false;

      // Whose answer would this be? Without a session the database answers
      // anybody with "no rows" and no error, which is how a signed-out
      // screen came to show an empty list under "Live".
      const browser = await readBrowserSession();
      let verdict = sessionVerdict(browser);
      if (verdict === "probe") verdict = sessionVerdict(browser, await probeSession());
      if (verdict === "sign_in") return goSignIn();
      if (verdict === "retry") return failSync({ kind: "network" });

      const mode = force ?? syncPlan({ cursor: cursorRef.current, lastFullAt: lastFullAtRef.current, now });
      const read = async () => {
        let query = supabase.from("orders").select("*").eq("restaurant_id", restaurantId);
        if (mode === "incremental") query = query.gt("updated_at", cursorRef.current as string).order("updated_at", { ascending: true });
        else query = query.order("received_at", { ascending: false });
        // A read that never comes back is a failed read, not a wait.
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), SYNC_TIMEOUT_MS);
        try {
          return await query.limit(200).abortSignal(abort.signal);
        } finally {
          clearTimeout(timer);
        }
      };
      let res = await read();
      if (res.error && syncFailureKind({ ...res.error, status: res.status }, online) === "auth") {
        // The token was refused (401): refresh it and ask once more. If it
        // cannot be refreshed and the server agrees nobody is signed in,
        // that is a signed-out screen, not a broken connection.
        const refreshed = await withTimeout(supabase.auth.refreshSession(), SYNC_TIMEOUT_MS, null);
        if (refreshed && !refreshed.error && refreshed.data.session) res = await read();
        else if ((await probeSession()) === "signed_out") return goSignIn();
      }
      const { data, error } = res;
      if (error || !data) {
        failSync({ kind: syncFailureKind({ ...error, status: res.status }, online), status: res.status || null });
        return;
      }
      pollFailuresRef.current = 0;
      pollEverOkRef.current = true;
      setSyncFailure(null);
      setListConfirmed(true);
      const rows = data as Order[];
      if (mode === "full") {
        setOrders(rows);
        lastFullAtRef.current = now;
      } else if (rows.length) {
        setOrders((prev) => mergeOrders(prev, rows));
      }
      cursorRef.current = advanceCursor(cursorRef.current, rows);
      setLastSyncAt(Date.now());
      if (!realtimeOrdersEnabled()) setConnection(pollConnection({ everSucceeded: true, failures: 0 }));
    },
    [restaurantId, failSync, goSignIn]
  );

  /**
   * The one way a sync is started. One at a time - a second ask while one
   * is running is remembered and run straight after, so a slow full pull
   * can never land on top of a newer answer. A failure is retried on a
   * backoff (about 3 s, 6 s, 12 s); after that the ordinary poll below,
   * which runs every 15 s while the feed is down, is the retry.
   */
  const syncRef = useRef<(force?: "full" | null) => Promise<void>>();
  const sync = useCallback(
    async (force: "full" | null = null) => {
      if (leavingRef.current) return;
      if (syncBusyRef.current) {
        syncQueuedRef.current = force === "full" || syncQueuedRef.current === "full" ? "full" : "any";
        return;
      }
      syncBusyRef.current = true;
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
      let next: "full" | null = force;
      for (;;) {
        try {
          await syncOnce(next);
        } catch {
          // Anything thrown on the way is a failed sync like any other.
          failSync({ kind: "network" });
        }
        const queued = syncQueuedRef.current;
        syncQueuedRef.current = null;
        if (!queued || leavingRef.current) break;
        next = queued === "full" ? "full" : null;
      }
      syncBusyRef.current = false;
      const wait = syncRetryDelayMs(pollFailuresRef.current);
      if (wait !== null && !leavingRef.current) retryTimerRef.current = setTimeout(() => void syncRef.current?.(), wait);
    },
    [syncOnce, failSync]
  );
  syncRef.current = sync;
  useEffect(
    () => () => {
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    },
    []
  );

  // One sync straight away. With Realtime off the poll is what says
  // "connected", and a screen that read "Connecting…" for the first half
  // minute after every load was the poll-first change's one visible cost
  // (seen in the I3 screenshots). Incremental, so it is a tiny read.
  useEffect(() => {
    void sync();
  }, [sync]);

  // --- The service worker's nudge: a push landed, sync now ---------------
  // With no channel open, this is what makes a new order appear within a
  // second of the chime rather than at the next poll. The worker posts
  // SW_ORDER_MESSAGE to every open page from its push handler.
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === SW_ORDER_MESSAGE) void sync();
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [sync]);

  // Back in the foreground, the list is by definition behind: a full pull,
  // not a cursor read, because a tablet that slept through an hour may have
  // slept through a full-sync deadline too.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void sync("full");
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [sync]);

  // HP1 (Ticket #1078): the other moments the list is behind and nothing
  // used to say so. The network came back; the window got the focus again;
  // the page was restored from the browser's back/forward cache. And a
  // watchdog: if no sync has even started for three polls - a timer chain
  // the browser froze or dropped - start one.
  useEffect(() => {
    const onOnline = () => void sync("full");
    const onFocus = () => {
      if (shouldResync(lastAttemptRef.current, Date.now())) void sync("full");
    };
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) void sync("full");
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("focus", onFocus);
    window.addEventListener("pageshow", onPageShow);
    const watchdog = setInterval(() => {
      if (document.visibilityState === "visible" && pollOverdue(lastAttemptRef.current, Date.now())) void sync();
    }, 5_000);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("pageshow", onPageShow);
      clearInterval(watchdog);
    };
  }, [sync]);

  // --- Realtime, opt-in, with its status actually observed -----------------
  // Off unless the build says NEXT_PUBLIC_REALTIME_ORDERS: Supabase Pro caps
  // it at 500 connections and the fleet is heading for 500 tablets. When
  // it is on, .subscribe() is called WITH a callback - it used to be called
  // with none, so a dropped channel was invisible: the list simply stopped
  // updating and the screen kept saying what it said an hour ago.
  useEffect(() => {
    if (!realtimeOrdersEnabled()) return;
    const supabase = supabaseBrowser();
    const channel = supabase
      .channel(`orders-${restaurantId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "orders",
          filter: `restaurant_id=eq.${restaurantId}`,
        },
        (payload) => {
          setLastSyncAt(Date.now());
          if (payload.eventType !== "INSERT" && payload.eventType !== "UPDATE") return;
          const row = payload.new as Order;
          // Same merge as the poll, and the cursor moves with it, so a
          // change that arrived on the socket is not read again next poll.
          setOrders((prev) => mergeOrders(prev, [row]));
          cursorRef.current = advanceCursor(cursorRef.current, [row]);
        }
      )
      .subscribe((status) => {
        const next = realtimeConnection(status);
        setConnection(next);
        // Coming back from a drop, the list is by definition behind - whatever
        // arrived while the socket was down was never delivered to this tab.
        if (next === "live") void sync("full");
      });

    return () => {
      supabase.removeChannel(channel);
    };
  }, [restaurantId, sync]);

  // --- Poll, always; faster when the feed is known to be down --------------
  // A timeout chain rather than an interval, so each wait is jittered on
  // its own: five hundred tablets on a fixed interval all poll in the same
  // second forever (see pollDelayMs). With Realtime off the poll IS the
  // feed and runs every thirty seconds (POLL_ONLY_MS); with it on, the
  // sixty-second backstop of old.
  useEffect(() => {
    let id: ReturnType<typeof setTimeout>;
    const tick = () => {
      id = setTimeout(() => {
        void sync();
        tick();
      }, pollDelayMs(connection, Math.random, realtimeOrdersEnabled() ? undefined : POLL_ONLY_MS));
    };
    tick();
    return () => clearTimeout(id);
  }, [connection, sync]);

  // Drives the staleness check AND the age timers on every card.
  //
  // Every second, not the 10 it used to be: the cards count up in m:ss, and a
  // clock that jumps ten seconds at a time reads as broken rather than live.
  // It is one setState of a number - the work is the re-render, and this
  // screen is a list of at most a couple of hundred rows.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, []);

  // --- Sound has to be armed by a real gesture ------------------------------
  // Any touch anywhere counts, so the first person to walk past and prod the
  // screen fixes it - which is the only thing that will happen on a tablet
  // that rebooted overnight with nobody watching.
  // What the screen currently believes about sound, for the five-second look below.
  const soundSeenRef = useRef(true);
  soundSeenRef.current = soundArmed;
  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      const ok = await armAudio();
      if (cancelled) return;
      setSoundArmed(ok);
      setSoundChecked(true);
    };
    void check();

    const onGesture = () => void check();
    window.addEventListener("pointerdown", onGesture);
    window.addEventListener("keydown", onGesture);
    // Android suspends the context when the kiosk is backgrounded; coming back
    // to the foreground needs it resumed or the next order arrives in silence.
    document.addEventListener("visibilitychange", onGesture);

    // HP1 (Ticket #1078): sound that was on can be switched off later by the
    // browser - the tab was in the background, another app took the audio -
    // and nothing here used to look again until the next touch, so the chime
    // played into nothing with no warning on screen. The context says when
    // its state changes; a five-second look covers a browser that does not.
    // One quiet try to resume (allowed once the page has been touched); if
    // that does not take, the bar goes up.
    let lastQuietTry = 0;
    const seen = (armed: boolean) => {
      if (cancelled) return;
      setSoundArmed(armed);
      if (!armed && document.visibilityState === "visible" && Date.now() - lastQuietTry > 10_000) {
        lastQuietTry = Date.now();
        void check();
      }
    };
    const unsubscribe = onAudioStateChange(seen);
    const watch = setInterval(() => {
      if (isAudioArmed() !== soundSeenRef.current) seen(isAudioArmed());
    }, 5_000);
    return () => {
      cancelled = true;
      window.removeEventListener("pointerdown", onGesture);
      window.removeEventListener("keydown", onGesture);
      document.removeEventListener("visibilitychange", onGesture);
      unsubscribe();
      clearInterval(watch);
    };
  }, []);
  /** The bar's own tap: arm the sound and play the chime once, so the room hears that it worked. */
  const turnSoundOn = useCallback(async () => {
    const ok = await armAudio();
    setSoundArmed(ok);
    setSoundChecked(true);
    if (ok) playChime();
  }, []);

  // --- Say that a signed-in screen is actually open --------------------------
  //
  // A push subscription belongs to the browser's service worker, not to the
  // session, so it outlives being signed out: a tablet sitting on a login
  // screen kept reporting delivered pushes while nobody saw a single order.
  // This is the one signal that tells a watched screen from a dead one.
  //
  // Fire-and-forget. A heartbeat that failed to record must never disturb the
  // thing it is reporting on.
  const rebindingRef = useRef(false);
  useEffect(() => {
    if (role === null) return;
    // HP1: whether this screen's order sound can play right now. null until
    // the check has answered - never the "assume ok" default.
    const soundOk = soundChecked ? soundArmed : null;
    const beat = () => {
      // Still fire-and-forget for the REQUEST, but the outcome is recorded:
      // the pill claimed the office could see this tablet with nothing behind
      // the claim, and "the office cannot see you" is a thing a restaurant can
      // act on.
      void fetch("/api/dashboard/heartbeat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // So the office can tell an open screen that will ring from an open
        // screen that will not, and WHY not (alertState) - null until
        // AlertGate has answered. And which shell this is, so the office
        // can see who needs one pushed.
        body: JSON.stringify({
          pushSubscribed,
          shellVersion,
          alertState,
          alertReason,
          alertRaisedAt: alertRaise?.at ?? null,
          alertRaisedReason: alertRaise?.reason ?? null,
          soundOk,
          // Which tablet this is, so the bridge can say the office moved it.
          deviceRef: readDeviceRefCache(),
          remote: role === "remote", // lib/screen-role.ts: answered, never recorded
        }),
      })
        .then(async (res) => {
          // 429 is the server saying "you beat less than a minute ago and I
          // still have it" - which is exactly a live heartbeat, not a failed one.
          if (res.ok || res.status === 429) setHeartbeatOkAt(Date.now());
          // The beat answers with what deployment is serving. This is the
          // version check: one request on a cadence that already exists,
          // rather than a second one on the same cadence.
          const data = await res.json().catch(() => null);
          if (updateAvailable(process.env.NEXT_PUBLIC_BUILD_ID ?? "dev", data?.buildId)) {
            if (reloadNotBeforeRef.current === null) reloadNotBeforeRef.current = Date.now() + reloadHoldMs();
            setNewBuild(true);
          }
          if (typeof data?.minShellVersion === "number") setMinShell(data.minShellVersion);
          // The office moved this tablet to another restaurant in the CRM:
          // sign out and re-boot as the new one (signOutAndRebind, below).
          if (data?.rebind === true && !rebindingRef.current) {
            rebindingRef.current = true;
            void signOutAndRebind();
          }
          // HP1: the server does not see a signed-in user. Refresh the
          // session and sync - the sync asks the server again and goes to
          // sign-in only if both agree the session is gone.
          if (res.status === 401) {
            void withTimeout(supabaseBrowser().auth.refreshSession(), SYNC_TIMEOUT_MS, null).then(() => syncRef.current?.());
          }
        })
        .catch(() => {
          // A beat that cannot reach the server tells us nothing, and must
          // never be the reason a working screen does anything at all.
        });
    };
    beat();
    const id = setInterval(beat, HEARTBEAT_EVERY_MS);
    // Coming back to the foreground, say so immediately rather than waiting
    // out the interval - a tablet that was backgrounded is exactly when the
    // monitor is closest to deciding nobody is there.
    const onVisible = () => {
      if (document.visibilityState === "visible") beat();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // Re-run when the subscription answer changes: with [] this closure would
    // capture the first value (null, before AlertGate has looked) and report
    // it for the life of the tab.
  }, [pushSubscribed, shellVersion, alertState, alertReason, alertRaise, role, soundArmed, soundChecked]);

  // The push subscription is read and repaired by AlertGate, which owns that
  // question - it reports the answer here through onSubscribedChange so the
  // status pill and the gate cannot disagree about whether this tablet will
  // ring. Two separate probes is how they start to.

  // --- Take new code without anybody relaunching the app --------------------
  //
  // A TWA loads the live site, so a deploy reaches the tablet immediately -
  // except that this page has been open for weeks and is still running the
  // JavaScript it downloaded then. Nothing reloads a kiosk.
  //
  // It waits for a quiet moment. A reload destroys the AudioContext and
  // browsers only let one be resumed from a gesture, so reloading while an
  // order is waiting would silence the chime on a screen somebody needs right
  // now. Nothing waiting means nothing to interrupt. The push notification -
  // the real alarm - is an Android notification and survives either way.
  const [newBuild, setNewBuild] = useState(false);
  // When this tablet is allowed to take the new build, at the earliest:
  // spread over ten minutes from first hearing of it, so a deploy does not
  // reload every idle tablet in the same heartbeat window.
  const reloadNotBeforeRef = useRef<number | null>(null);

  // When the glass was last touched. "Nothing waiting" says nobody needs the
  // screen; this says nobody is using it. Starts at mount so a fresh page is
  // "untouched since it opened", which is true.
  const lastTouchRef = useRef<number>(Date.now());
  useEffect(() => {
    const touched = () => {
      lastTouchRef.current = Date.now();
    };
    window.addEventListener("pointerdown", touched, { passive: true });
    window.addEventListener("keydown", touched, { passive: true });
    return () => {
      window.removeEventListener("pointerdown", touched);
      window.removeEventListener("keydown", touched);
    };
  }, []);

  // Re-evaluated on every heartbeat (heartbeatOkAt changes each beat), so a
  // reload that was not safe this time is simply tried again next time -
  // the busy restaurant updates at its next quiet moment, not never.
  useEffect(() => {
    if (
      !shouldReloadNow({
        updateAvailable: newBuild,
        waitingCount: waiting.length,
        visible: typeof document !== "undefined" && document.visibilityState === "visible",
        idleMs: Date.now() - lastTouchRef.current,
      })
    ) {
      return;
    }
    // Quiet, but not yet this tablet's turn: the spread is re-checked on the
    // next beat like every other gate.
    if (reloadNotBeforeRef.current !== null && Date.now() < reloadNotBeforeRef.current) return;
    // A short delay so this cannot fire in the same tick as an order being
    // accepted - the list settles first, and a reload that races a write is
    // the one way this could lose something.
    const id = setTimeout(() => window.location.reload(), 3_000);
    return () => clearTimeout(id);
  }, [newBuild, waiting.length, heartbeatOkAt]);

  // --- Keep the screen on ---------------------------------------------------
  // A kiosk whose screen has gone to sleep is a kiosk nobody can see an order
  // on. The lock is dropped whenever the page is hidden, so it is re-taken on
  // every return to the foreground.
  useEffect(() => {
    let lock: any = null;
    const request = async () => {
      try {
        if (document.visibilityState !== "visible") return;
        lock = await (navigator as any).wakeLock?.request("screen");
      } catch {
        // Unsupported, or refused on battery. The kiosk launcher's own
        // keep-awake setting is the real guarantee; this is belt and braces.
      }
    };
    void request();
    document.addEventListener("visibilitychange", request);
    return () => {
      document.removeEventListener("visibilitychange", request);
      try {
        lock?.release();
      } catch {
        /* already gone */
      }
    };
  }, []);

  // --- Chime while anything is unopened -------------------------------------
  useEffect(() => {
    if (hasNewOrders && soundArmed) {
      if (!soundIntervalRef.current) {
        playNewOrderAlert();
        soundIntervalRef.current = setInterval(playNewOrderAlert, 8000);
      }
    } else if (soundIntervalRef.current) {
      clearInterval(soundIntervalRef.current);
      soundIntervalRef.current = null;
    }
    return () => {
      if (soundIntervalRef.current) {
        clearInterval(soundIntervalRef.current);
        soundIntervalRef.current = null;
      }
    };
  }, [hasNewOrders, soundArmed]);

  const activeBusy = kitchenBusy && liveBusy({ busy_boost_minutes: kitchenBusy.minutes, busy_until: kitchenBusy.until }, now);
  const preselected = acceptMinutes(prepMinutes, activeBusy);
  const endBusyNow = async () => {
    setEndingBusy(true);
    setBusyError(null);
    try {
      const res = await fetch("/api/dashboard/store/busy", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ end: true }) });
      if (res.ok) setKitchenBusy(null);
      else setBusyError("Could not end Busy. Try again.");
    } catch {
      setBusyError("Could not reach the server. Busy is still on.");
    } finally {
      setEndingBusy(false);
    }
  };

  const stale = isStale(lastSyncAt, now);
  const warning = kioskWarning({ connection, soundArmed, stale });
  const live = liveState({
    connection,
    stale,
    soundArmed,
    pushSubscribed,
    heartbeatOkAt,
    now,
  });

  /**
   * The two lists, from one rule (bucketOf) so the tab counts, the hero
   * line and the rows cannot disagree. Orders oldest first - the top of the
   * list is the ticket that has waited longest, which is the one the
   * kitchen picks up next. Completed newest first - the last thing you did
   * is the one you want to check.
   *
   * `now` moves every second and the six-hour window is read from it,
   * which is how an order ages off the list without a reload.
   */
  const kitchen = useMemo(
    () => kitchenSort(kitchenOrders.filter((o) => bucketOf(o, now, timezone) === "orders"), prepMinutes, now),
    [kitchenOrders, now, timezone, prepMinutes]
  );
  const completed = useMemo(
    () =>
      kitchenOrders
        .filter((o) => bucketOf(o, now, timezone) === "completed")
        .sort((a, b) => {
          const ta = a.completed_at ?? a.cancelled_at ?? a.received_at;
          const tb = b.completed_at ?? b.cancelled_at ?? b.received_at;
          return ta < tb ? 1 : ta > tb ? -1 : 0;
        }),
    [kitchenOrders, now, timezone]
  );
  const completedCounted = completed.filter(countsForHistory);
  // RS2: the restaurant's own sales today, the same figure as the Sales tab.
  const completedTotal = completedCounted.reduce((sum, o) => sum + (restaurantSaleCents(o) ?? 0), 0) / 100;

  /**
   * The hero line: how many, how many still need Accept, and the soonest
   * countdown. Red the moment an unaccepted order is late or a countdown
   * is over - the two things somebody in a kitchen acts on.
   */
  const hero = useMemo(() => heroSummary(kitchen, prepMinutes, now, AGE_LATE_MS), [kitchen, prepMinutes, now]);

  useEffect(() => {
    if (overRef.current === null) {
      // First look: remember what is already over without announcing it.
      overRef.current = new Set();
      newlyOver(kitchen, prepMinutes, now, overRef.current);
      return;
    }
    const crossed = newlyOver(kitchen, prepMinutes, now, overRef.current);
    if (crossed.length && soundArmed) playOvertimeTone();
  }, [kitchen, prepMinutes, now, soundArmed]);

  /**
   * When this stretch of being offline began, for the strip's "reconnecting
   * since 6:39 PM". Set on the way into offline, cleared on the way out; a
   * clock that restarted on every render would say "since just now" forever.
   */
  const [offlineSince, setOfflineSince] = useState<number | null>(null);
  useEffect(() => {
    if (live.level === "offline") setOfflineSince((s) => s ?? Date.now());
    else setOfflineSince(null);
  }, [live.level]);
  const offline = live.level === "offline";
  const listView = ordersListView({ count: kitchen.length, confirmed: listConfirmed, offline });

  // The tab a restaurant sees on the wall all day. Naming the restaurant
  // means a tablet showing the wrong one is obvious at a glance rather than
  // after somebody wonders why the orders look unfamiliar.
  useEffect(() => {
    document.title = `${restaurantName} — Premium Orders`;
  }, [restaurantName]);

  const navTabs: NavTab[] = [
    { key: "orders", label: "Orders", short: "Orders", count: kitchen.length },
    { key: "completed", label: "Completed", short: "Done", count: completedCounted.length },
    { key: "past", label: "Sales", short: "Sales" },
    { key: "stats", label: "Stats", short: "Stats" },
    { key: "menu", label: "Menu", short: "Menu" },
    { key: "money", label: "Money", short: "Money" },
    { key: "store", label: "Store", short: "Store", flag: Boolean(storePause) },
  ];

  return (
    <div className="app" data-display={mode}>
      {/* Above everything. Nothing below this renders while alerts are off -
          a tablet that cannot ring is not a tablet, it is a screen. */}
      {/* First run on this device: the Ready screen carries the same gate as
          one of its three checks, and the one tap happens there. Every run
          after that: the gate on its own, only if alerts are ever off. */}
      {role !== "kitchen" ? null : firstRun === true ? (
        <ReadyScreen
          restaurantName={restaurantName}
          online={connection !== "down" && !stale}
          onSubscribedChange={onAlertStateChange}
          onDone={finishSetup}
          onRemote={() => chooseRole("remote")}
        />
      ) : firstRun === false ? (
        <AlertGate restaurantName={restaurantName} onSubscribedChange={onAlertStateChange} onRemote={() => chooseRole("remote")} />
      ) : null}

      {/* Offline has its own strip below, with the button that fixes it; the
          generic banner keeps only the sound case, which outranks it. */}
      {/* HP1: sound is its own bar, full width, and a button - the tap on it
          is the touch the browser needs before it will play anything. */}
      {!soundArmed && (
        <button type="button" className="kiosk-banner kiosk-critical sound-bar" role="alert" onClick={() => void turnSoundOn()}>
          Tap to turn on order sound
        </button>
      )}
      {warning && soundArmed && !offline && (
        <div className={`kiosk-banner kiosk-${warning.level}`} role="status">
          {warning.text}
        </div>
      )}

      {/* HP1: the server says nobody is signed in here. Never an empty order
          list - say so, and go to sign-in (goSignIn, above). */}
      {signedOut && (
        <div className="alert-gate" role="alert">
          <div className="alert-gate-inner">
            <Brand size="md" onLight />
            <p className="alert-gate-restaurant">{restaurantName}</p>
            <h1>This screen was signed out</h1>
            <p>Orders are not showing here until it is signed in again. Taking you to sign-in…</p>
          </div>
        </div>
      )}

      {/* KT1: a critical printer/tablet alert for this restaurant ("Printer offline - orders are not printing"); tap for the Store tab's list. */}
      {alertBanner && !offline && (
        <button type="button" className="kiosk-banner kiosk-critical kitchen-alert-banner" role="alert" onClick={() => setTab("store")}>
          {alertBanner}
        </button>
      )}

      {offline && (
        <div className="offline-strip" role="alert">
          <span className="offline-text">{offlineNotice(offlineSince ? clockLabel(offlineSince, timezone) : null)}</span>
          {/* HP1: what actually failed, and a way to try now instead of
              refreshing the page (a refresh with no network lands on the
              browser's "Not connected" page and loses the list). */}
          <span className="offline-why">{syncFailureText(syncFailure)} Trying again by itself.</span>
          <button type="button" className="btn small offline-retry" onClick={() => void sync("full")}>
            Try again now
          </button>
          {/* The kiosk's control, not ours. Hexnode draws the Wi-Fi button;
              this app never does. */}
          <span className="offline-hint">{KIOSK_WIFI_HINT}</span>
        </div>
      )}

      <div className="app-head">
        <div className="app-head-id">
          <Brand size="sm" onLight />
          {/* The restaurant's own name, large. A tablet signed into the
              wrong restaurant is obvious at a glance rather than after
              somebody wonders why the orders look unfamiliar. */}
          <span className="app-head-restaurant">{restaurantName}</span>
        </div>

        <div className="app-head-right">
          {/* Messages with Premium dispatch (Matt, 2026-10-06). Today's
              orders go in so "Where's my driver?" and "Problem with an
              order" can attach the right one. */}
          <DispatchMessages orders={[...kitchen, ...completed]} timezone={timezone} soundArmed={soundArmed} onOpenMenu={() => setTab("menu")} />
          {/* Says the worst true thing, not the one that happens to be
              working. See liveState(). */}
          <span className={`app-live ${live.level}`} title={live.detail ?? undefined}>
            {live.label}
          </span>
          <span className="app-clock num">{clockLabel(now, timezone)}</span>
        </div>
      </div>

      {/* What is wrong and what to do about it, under the name where it is
          read. The pill is one word; this is the sentence. */}
      {live.detail && live.level !== "offline" && (
        <p className="app-head-detail" role="status">
          {live.detail}
        </p>
      )}

      {/* The one thing the web app cannot fix by reloading: the Android shell
          around it. Amber, not blocking, and it asks for nothing - the office
          sees the same fact on the heartbeat and the MDM pushes the update. */}
      {shellNeedsUpdate(shellVersion, minShell) && (
        <p className="app-head-detail shell-old" role="status">
          This tablet needs an update from Premium — we&apos;ll handle it.
        </p>
      )}

      {storePause && (
        <p className="app-paused" role="status">
          <span>
            Online orders paused until {storeClock(new Date(storePause.until), timezone ?? "America/Chicago")}
            {storePause.reason ? ` - ${storePause.reason}` : ""}
          </span>
          {tab !== "store" && (
            <button className="btn small" onClick={() => setTab("store")}>
              Turn back on
            </button>
          )}
        </p>
      )}

      {activeBusy && (
        <p className="app-paused" role="status">
          <span>
            {busyLine(activeBusy, timezone ?? "America/Chicago")}
            {busyError ? ` - ${busyError}` : ""}
          </span>
          <button className="btn small" disabled={endingBusy} onClick={() => void endBusyNow()}>
            End now
          </button>
        </p>
      )}

      <div className="app-body">
      <AppNav tabs={navTabs} active={tab} onSelect={setTab} />
      <main className="app-main">
      {role === "remote" && tab === "orders" && (
        <p className="app-remote-note" role="status">
          <span>You&apos;re checking in from another screen. New orders ring on the kitchen tablet, not here.</span>
          <button className="btn small" onClick={() => chooseRole("kitchen")}>
            This is the kitchen tablet
          </button>
        </p>
      )}

      {tab === "orders" && (
        <>
          {/* The hero. The count IS the headline; the age beside it is how
              bad. Red the moment anything is late, so a glance from across
              the room is enough. */}
          <div className={`app-hero ${hero.tone}`} role="status">
            {kitchen.length ? (
              <>
                <b className="num">{hero.count}</b> {hero.count === 1 ? "order" : "orders"}
                {hero.unaccepted > 0 && (
                  <>
                    {" "}· <span className="hero-late"><span className="num">{hero.unaccepted}</span> not accepted</span>
                  </>
                )}
                {hero.next && (
                  <>
                    {" "}· {hero.next.phase === "over" ? <span className={`num hero-count over`}>{hero.next.label}</span> : <>next up in <span className={`num hero-count ${hero.next.phase}`}>{hero.next.label}</span></>}
                  </>
                )}
              </>
            ) : listView === "empty" ? (
              <>
                <span className="app-hero-check" aria-hidden="true">✓</span> All clear
              </>
            ) : (
              <>Orders are not showing right now</>
            )}
          </div>

          <div className={`app-list${offline ? " offline" : ""}`}>
            {/* HP1: "Nothing in the kitchen" only when the server really
                answered with no orders. Otherwise this screen does not know. */}
            {listView === "empty" && (
              <div className="app-empty">Nothing in the kitchen. New orders show here and ring until they&apos;re accepted.</div>
            )}
            {listView === "unconfirmed" && (
              <div className="app-empty unconfirmed" role="alert">
                This screen cannot show orders right now. {syncFailureText(syncFailure)} It keeps trying by itself.
              </div>
            )}
            {kitchen.map((order, i) => (
              <Fragment key={order.id}>
                {/* SC1: kitchenSort puts scheduled orders last; one quiet divider above the first. */}
                {isScheduled(order, now) && (i === 0 || !isScheduled(kitchen[i - 1], now)) && (
                  <div className="app-divider scheduled">Scheduled</div>
                )}
                <OrderCard order={order} now={now} timezone={timezone} prepMinutes={prepMinutes} acceptMinutes={preselected} onAccept={accept} onReady={markReady} onRetime={retime} onPickedUp={pickedUp} onCustomerSeen={customerSeen} onChangeSeen={changeSeen} />
              </Fragment>
            ))}
          </div>
        </>
      )}

      {tab === "completed" && (
        <>
          <div className="app-hero done" role="status">
            <b className="num">{completedCounted.length}</b> completed today
            {completedCounted.length > 0 && (
              <>
                {" "}· <span className="num">{money(completedTotal)}</span>
              </>
            )}
          </div>
          <div className={`app-list completed${offline ? " offline" : ""}`}>
            {completed.length === 0 && <div className="app-empty">Nothing completed yet today.</div>}
            {completed.map((order) => (
              <CompletedRow key={order.id} order={order} timezone={timezone} />
            ))}
          </div>
        </>
      )}

      {tab === "past" && <SalesTab timezone={timezone} />}

      {tab === "stats" && <Scoreboard />}

      {tab === "menu" && <MenuEditor timezone={timezone} />}

      {tab === "money" && <MoneyTab />}

      {tab === "store" && <StoreTab onPauseChange={setStorePause} onCookTimeChange={setPrepMinutes} onBusyChange={setKitchenBusy} alerts={kitchenAlerts} />}

      {/* The orders above stay so the kitchen can finish them; this says who
          else already knows. True because the health check raises
          tablet_not_watching once the heartbeat has been silent long enough
          while orders arrive - "if this lasts", not "right now". */}
      {offline && <p className="offline-foot">{OFFLINE_FOOTER}</p>}
      </main>
      </div>
    </div>
  );
}

/**
 * The office moved this tablet to another restaurant (heartbeat `rebind`).
 * Sign out, then go to the boot screen: it asks the bridge whose tablet
 * this is and signs in as the new restaurant. Leaves for /link even when
 * the sign-out call fails - the boot screen is where the tablet must be.
 */
/** HP1: what the browser's own session store says, inside a time limit. An error or a timeout is "unknown", never "absent". */
async function readBrowserSession(): Promise<SessionRead> {
  const res = await withTimeout(supabaseBrowser().auth.getSession(), SYNC_TIMEOUT_MS, null);
  if (!res || res.error) return "unknown";
  return res.data.session ? "present" : "absent";
}

/** HP1: ask the server whether it sees a signed-in user on this browser (GET /api/dashboard/session). Only a 401 is "signed out". */
async function probeSession(): Promise<SessionProbe> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), SYNC_TIMEOUT_MS);
  try {
    const res = await fetch("/api/dashboard/session", { cache: "no-store", signal: abort.signal });
    return sessionProbeResult(res.status);
  } catch {
    return sessionProbeResult(null);
  } finally {
    clearTimeout(timer);
  }
}

async function signOutAndRebind(): Promise<void> {
  try {
    await supabaseBrowser().auth.signOut();
  } catch {}
  window.location.assign("/link");
}
