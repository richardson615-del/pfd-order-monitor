/**
 * Clover adapter (W3). Thin client behind CloverApi so tests never reach Clover.
 *
 * Env (bridge Vercel project):
 *   CLOVER_APP_ID          the Clover app's App ID (client_id)
 *   CLOVER_APP_SECRET      its App Secret
 *   CLOVER_ENVIRONMENT     "sandbox" | "production" (default production)
 *   POS_TOKEN_KEY          see lib/pos/token-crypto.ts
 *
 * Clover facts (docs.clover.com, read 2026-12-17; docs/reference/clover-orders.md):
 *  - v2 OAuth (high-trust): authorize {web}/oauth/v2/authorize; POST {api}/oauth/v2/token
 *    with JSON { client_id, client_secret, code }; POST {api}/oauth/v2/refresh with
 *    { client_id, refresh_token }. Both answer { access_token, access_token_expiration,
 *    refresh_token, refresh_token_expiration } in Unix seconds. Lifetimes are dynamic
 *    (never hard-coded) and every refresh returns a NEW refresh token, so it is stored
 *    each time. The redirect carries code, merchant_id and client_id (and our state).
 *  - An order cannot be created as paid: it becomes paid when a payment record is
 *    added (POST /v3/merchants/{mId}/orders/{orderId}/payments) against an external
 *    tender. We use one "Premium Food Delivery" tender per merchant, created with
 *    labelKey com.clover.tender.external_payment when missing.
 *  - Orders: POST /v3/merchants/{mId}/atomic_order/orders (ad-hoc lines allowed).
 *  - Print: POST /v3/merchants/{mId}/print_event { orderRef: { id } } prints on the
 *    merchant's default order printer (best effort; a failure is a warning).
 *  - Clover has no idempotency key on order create, so a retry after a lost
 *    response can make a second order. The worker's pending->sending claim keeps
 *    ordinary overlap from doing so.
 */
import type { PosOrder } from "./order";
import { PosHttpError } from "./square";

export const CLOVER_TENDER_LABEL = "Premium Food Delivery";
export const CLOVER_TENDER_KEY = "com.clover.tender.external_payment";

export class CloverNotConfiguredError extends Error {
  constructor() {
    super("Clover is not set up on the bridge (CLOVER_APP_ID / CLOVER_APP_SECRET)");
    this.name = "CloverNotConfiguredError";
  }
}

export interface CloverConfig {
  appId: string;
  secret: string;
  web: string; // https://www.clover.com or https://sandbox.dev.clover.com
  api: string; // https://api.clover.com or https://apisandbox.dev.clover.com
  environment: "production" | "sandbox";
}

export function cloverConfig(env: NodeJS.ProcessEnv = process.env): CloverConfig | null {
  const appId = env.CLOVER_APP_ID?.trim();
  const secret = env.CLOVER_APP_SECRET?.trim();
  if (!appId || !secret) return null;
  const sandbox = (env.CLOVER_ENVIRONMENT ?? "").toLowerCase() === "sandbox";
  return sandbox
    ? { appId, secret, web: "https://sandbox.dev.clover.com", api: "https://apisandbox.dev.clover.com", environment: "sandbox" }
    : { appId, secret, web: "https://www.clover.com", api: "https://api.clover.com", environment: "production" };
}

export function cloverAuthorizeUrl(cfg: CloverConfig, state: string, redirectUri: string): string {
  const q = new URLSearchParams({ client_id: cfg.appId, redirect_uri: redirectUri, state, response_type: "code" });
  return `${cfg.web}/oauth/v2/authorize?${q.toString()}`;
}

export interface CloverTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: string | null;
}

export interface CloverPushResult {
  posOrderId: string;
  posPaymentId: string | null;
  totalCents: number;
  feeCents: number;
  warnings: string[];
}

type Fetch = typeof fetch;

const iso = (unixSeconds: unknown): string | null =>
  typeof unixSeconds === "number" && Number.isFinite(unixSeconds) ? new Date(unixSeconds * 1000).toISOString() : null;

async function call<T>(f: Fetch, url: string, init: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await f(url, init);
  } catch (err) {
    throw new PosHttpError(null, `network: ${err instanceof Error ? err.message : String(err)}`);
  }
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 400);
    try {
      const j = JSON.parse(text) as { message?: string; error?: string | { message?: string } };
      detail = j.message ?? (typeof j.error === "string" ? j.error : j.error?.message) ?? detail;
    } catch {
      /* keep raw */
    }
    throw new PosHttpError(res.status, `Clover ${res.status}: ${detail}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

/** Ad-hoc Clover lines. Quantities up to 20 repeat the line (exact money); bigger ones go as one "Nx" line. */
export function cloverLines(order: PosOrder): { name: string; price: number; note?: string }[] {
  const out: { name: string; price: number; note?: string }[] = [];
  for (const l of order.lines) {
    const note = l.modifiers.length ? l.modifiers.join(", ").slice(0, 255) : undefined;
    const base = { name: l.name.slice(0, 127), ...(note ? { note } : {}) };
    if (l.quantity <= 20) for (let i = 0; i < l.quantity; i++) out.push({ ...base, price: l.unitCents });
    else out.push({ ...base, name: `${l.quantity}x ${l.name}`.slice(0, 127), price: l.unitCents * l.quantity });
  }
  if (order.taxCents > 0) out.push({ name: "Tax (collected by PFD)", price: order.taxCents });
  return out;
}

export function cloverApi(cfg: CloverConfig, f: Fetch = fetch) {
  const headers = (token: string | null) => ({
    "Content-Type": "application/json",
    Accept: "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  });
  const m = (mId: string) => `${cfg.api}/v3/merchants/${encodeURIComponent(mId)}`;

  const toTokens = (j: { access_token: string; access_token_expiration?: number; refresh_token?: string }): CloverTokens => ({
    accessToken: j.access_token,
    refreshToken: j.refresh_token ?? null,
    expiresAt: iso(j.access_token_expiration),
  });

  async function ensureTender(token: string, mId: string): Promise<string> {
    const list = await call<{ elements?: { id: string; label?: string; labelKey?: string }[] }>(f, `${m(mId)}/tenders`, { method: "GET", headers: headers(token) });
    const found = (list.elements ?? []).find((t) => (t.label ?? "").trim().toLowerCase() === CLOVER_TENDER_LABEL.toLowerCase());
    if (found) return found.id;
    const made = await call<{ id: string }>(f, `${m(mId)}/tenders`, {
      method: "POST",
      headers: headers(token),
      body: JSON.stringify({ label: CLOVER_TENDER_LABEL, labelKey: CLOVER_TENDER_KEY, enabled: true, visible: false, opensCashDrawer: false, editable: false }),
    });
    return made.id;
  }

  return {
    async exchangeCode(code: string): Promise<CloverTokens> {
      const j = await call<{ access_token: string; access_token_expiration?: number; refresh_token?: string }>(f, `${cfg.api}/oauth/v2/token`, {
        method: "POST",
        headers: headers(null),
        body: JSON.stringify({ client_id: cfg.appId, client_secret: cfg.secret, code }),
      });
      return toTokens(j);
    },
    async refresh(refreshToken: string): Promise<CloverTokens> {
      const j = await call<{ access_token: string; access_token_expiration?: number; refresh_token?: string }>(f, `${cfg.api}/oauth/v2/refresh`, {
        method: "POST",
        headers: headers(null),
        body: JSON.stringify({ client_id: cfg.appId, refresh_token: refreshToken }),
      });
      return toTokens(j);
    },
    async merchantName(token: string, mId: string): Promise<string> {
      const j = await call<{ name?: string }>(f, m(mId), { method: "GET", headers: headers(token) });
      return j.name?.trim() || mId;
    },
    ensureTender,
    /** Order -> PFD tender payment for Clover's own total -> print. */
    async pushOrder(token: string, mId: string, order: PosOrder, pfdOrderId: string): Promise<CloverPushResult> {
      const warnings = [...order.warnings];
      const expected = order.lines.reduce((s, l) => s + l.unitCents * l.quantity, 0) + order.taxCents;
      const created = await call<{ id: string; total?: number }>(f, `${m(mId)}/atomic_order/orders`, {
        method: "POST",
        headers: headers(token),
        body: JSON.stringify({
          orderCart: {
            title: `PFD #${order.reference}`.slice(0, 127),
            note: `${order.note} | ${order.asap ? "ASAP" : `Due ${order.pickupAt}`} | ${order.recipientName}${order.recipientPhone ? ` ${order.recipientPhone}` : ""}`.slice(0, 255),
            groupLineItems: false,
            lineItems: cloverLines(order),
          },
        }),
      });
      const posOrderId = created.id;
      const total = typeof created.total === "number" ? created.total : expected;
      if (total !== expected) warnings.push(`Clover total ${total} differs from PFD's ${expected} (merchant tax or rounding); paid Clover's total`);
      let posPaymentId: string | null = null;
      if (total > 0) {
        const tenderId = await ensureTender(token, mId);
        const paid = await call<{ id: string }>(f, `${m(mId)}/orders/${encodeURIComponent(posOrderId)}/payments`, {
          method: "POST",
          headers: headers(token),
          body: JSON.stringify({
            tender: { id: tenderId },
            amount: total,
            taxAmount: 0,
            externalPaymentId: pfdOrderId.replace(/-/g, "").slice(0, 32),
            note: `PFD order #${order.reference} - paid by Premium Food Delivery`.slice(0, 255),
          }),
        });
        posPaymentId = paid.id ?? null;
      } else warnings.push("order total is $0.00 on Clover, so no payment was recorded");
      try {
        await call(f, `${m(mId)}/print_event`, { method: "POST", headers: headers(token), body: JSON.stringify({ orderRef: { id: posOrderId } }) });
      } catch (err) {
        warnings.push(`print request failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200));
      }
      return { posOrderId, posPaymentId, totalCents: total, feeCents: 0, warnings };
    },
  };
}

export type CloverApi = ReturnType<typeof cloverApi>;

/** Clover lifetimes are dynamic: refresh when unknown or under 10 minutes left. */
export function cloverNeedsRefresh(expiresAt: string | null, now = Date.now()): boolean {
  if (!expiresAt) return true;
  const t = Date.parse(expiresAt);
  return !Number.isFinite(t) || t - now < 10 * 60 * 1000;
}
