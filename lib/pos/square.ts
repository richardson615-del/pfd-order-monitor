/**
 * Square adapter (W2). Thin client behind SquareApi so tests never reach Square.
 *
 * Env (bridge Vercel project):
 *   SQUARE_APPLICATION_ID      the Square app's application id
 *   SQUARE_APPLICATION_SECRET  its OAuth secret (production or sandbox, to match)
 *   SQUARE_ENVIRONMENT         "sandbox" | "production" (default production)
 *   POS_TOKEN_KEY              see lib/pos/token-crypto.ts
 *
 * Square facts (developer.squareup.com, read 2026-12-17; docs/reference/square-orders.md):
 *  - Authorize: {base}/oauth2/authorize; token: POST {base}/oauth2/token.
 *  - Access tokens expire after 30 days; code-flow refresh tokens do not
 *    expire. We refresh when fewer than 7 days remain, and on a 401.
 *  - Scopes: ORDERS_WRITE + ORDERS_READ (orders), PAYMENTS_WRITE (the external
 *    payment), MERCHANT_PROFILE_READ (locations).
 *  - Fulfillment orders appear in POS / Order Manager only once fully paid.
 *  - Square-Version is not sent: the app's own pinned version applies.
 */
import type { PosOrder } from "./order";
import { redact, squareOutsideFeeCents } from "./order";

export const SQUARE_SCOPES = ["ORDERS_WRITE", "ORDERS_READ", "PAYMENTS_WRITE", "MERCHANT_PROFILE_READ"] as const;

export class PosHttpError extends Error {
  constructor(public status: number | null, message: string) {
    super(redact(message));
    this.name = "PosHttpError";
  }
}

export class SquareNotConfiguredError extends Error {
  constructor() {
    super("Square is not set up on the bridge (SQUARE_APPLICATION_ID / SQUARE_APPLICATION_SECRET)");
    this.name = "SquareNotConfiguredError";
  }
}

export interface SquareConfig {
  appId: string;
  secret: string;
  base: string; // https://connect.squareup.com or the sandbox
  environment: "production" | "sandbox";
}

export function squareConfig(env: NodeJS.ProcessEnv = process.env): SquareConfig | null {
  const appId = env.SQUARE_APPLICATION_ID?.trim();
  const secret = env.SQUARE_APPLICATION_SECRET?.trim();
  if (!appId || !secret) return null;
  const sandbox = (env.SQUARE_ENVIRONMENT ?? "").toLowerCase() === "sandbox" || appId.startsWith("sandbox-");
  return { appId, secret, base: sandbox ? "https://connect.squareupsandbox.com" : "https://connect.squareup.com", environment: sandbox ? "sandbox" : "production" };
}

export function squareAuthorizeUrl(cfg: SquareConfig, state: string, redirectUri: string): string {
  const q = new URLSearchParams({ client_id: cfg.appId, scope: SQUARE_SCOPES.join(" "), session: "false", state, redirect_uri: redirectUri });
  return `${cfg.base}/oauth2/authorize?${q.toString()}`;
}

export interface SquareTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: string | null;
  merchantId: string | null;
}

export interface SquareLocation {
  id: string;
  name: string;
  status: string;
  address: string | null;
}

export interface SquarePushResult {
  posOrderId: string;
  posPaymentId: string | null;
  totalCents: number;
  feeCents: number;
  warnings: string[];
}

type Fetch = typeof fetch;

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
      const j = JSON.parse(text) as { errors?: { code?: string; detail?: string }[] };
      if (j.errors?.length) detail = j.errors.map((e) => [e.code, e.detail].filter(Boolean).join(": ")).join("; ");
    } catch {
      /* keep raw */
    }
    throw new PosHttpError(res.status, `Square ${res.status}: ${detail}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

export function squareApi(cfg: SquareConfig, f: Fetch = fetch) {
  const json = (token: string | null, extra: Record<string, string> = {}) => ({
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  });

  async function token(body: Record<string, string>): Promise<SquareTokens> {
    const j = await call<{ access_token: string; refresh_token?: string; expires_at?: string; merchant_id?: string }>(f, `${cfg.base}/oauth2/token`, {
      method: "POST",
      headers: json(null),
      body: JSON.stringify({ client_id: cfg.appId, client_secret: cfg.secret, ...body }),
    });
    return { accessToken: j.access_token, refreshToken: j.refresh_token ?? null, expiresAt: j.expires_at ?? null, merchantId: j.merchant_id ?? null };
  }

  return {
    exchangeCode(code: string, redirectUri: string) {
      return token({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
    },
    refresh(refreshToken: string) {
      return token({ grant_type: "refresh_token", refresh_token: refreshToken });
    },
    async revoke(accessToken: string): Promise<void> {
      await call(f, `${cfg.base}/oauth2/revoke`, {
        method: "POST",
        headers: json(null, { Authorization: `Client ${cfg.secret}` }),
        body: JSON.stringify({ client_id: cfg.appId, access_token: accessToken }),
      });
    },
    async listLocations(accessToken: string): Promise<SquareLocation[]> {
      const j = await call<{ locations?: { id: string; name?: string; status?: string; address?: { address_line_1?: string; locality?: string } }[] }>(f, `${cfg.base}/v2/locations`, {
        method: "GET",
        headers: json(accessToken),
      });
      return (j.locations ?? []).map((l) => ({
        id: l.id,
        name: l.name ?? l.id,
        status: l.status ?? "ACTIVE",
        address: [l.address?.address_line_1, l.address?.locality].filter(Boolean).join(", ") || null,
      }));
    },
    /**
     * CreateOrder, then one EXTERNAL payment for Square's own total so the order
     * is fully paid and reaches Order Manager / the kitchen printer.
     * Idempotency: the PFD order id keys both calls, so a retry returns the
     * same Square order and never pays twice.
     */
    async pushOrder(accessToken: string, locationId: string, order: PosOrder, pfdOrderId: string): Promise<SquarePushResult> {
      const money = (amount: number) => ({ amount, currency: "USD" });
      const body = {
        idempotency_key: `pfd-order-${pfdOrderId}`,
        order: {
          location_id: locationId,
          reference_id: order.reference.slice(0, 40),
          source: { name: "Premium Food Delivery" },
          line_items: order.lines.map((l) => ({
            name: l.name.slice(0, 500),
            quantity: String(l.quantity),
            base_price_money: money(l.unitCents),
            ...(l.modifiers.length ? { modifiers: l.modifiers.map((m) => ({ name: m.slice(0, 255), base_price_money: money(0) })) } : {}),
          })),
          ...(order.taxCents > 0
            ? { service_charges: [{ name: "Tax (collected by PFD)", amount_money: money(order.taxCents), calculation_phase: "TOTAL_PHASE", taxable: false }] }
            : {}),
          fulfillments: [
            {
              type: "PICKUP",
              state: "PROPOSED",
              pickup_details: {
                recipient: { display_name: order.recipientName, ...(order.recipientPhone ? { phone_number: order.recipientPhone } : {}) },
                schedule_type: order.asap ? "ASAP" : "SCHEDULED",
                pickup_at: order.pickupAt,
                note: order.note,
              },
            },
          ],
        },
      };
      const created = await call<{ order: { id: string; total_money?: { amount: number } } }>(f, `${cfg.base}/v2/orders`, {
        method: "POST",
        headers: json(accessToken),
        body: JSON.stringify(body),
      });
      const posOrderId = created.order.id;
      const total = created.order.total_money?.amount ?? 0;
      const warnings = [...order.warnings];
      let posPaymentId: string | null = null;
      if (total > 0) {
        const paid = await call<{ payment: { id: string } }>(f, `${cfg.base}/v2/payments`, {
          method: "POST",
          headers: json(accessToken),
          body: JSON.stringify({
            idempotency_key: `pfdp-${pfdOrderId.replace(/-/g, "")}`.slice(0, 45),
            source_id: "EXTERNAL",
            amount_money: money(total),
            order_id: posOrderId,
            autocomplete: true,
            external_details: { type: "OTHER", source: "Premium Food Delivery" },
            note: `PFD order #${order.reference}`.slice(0, 500),
          }),
        });
        posPaymentId = paid.payment.id;
      } else {
        warnings.push("order total is $0.00 on Square, so it was not paid and will not show in Order Manager");
      }
      return { posOrderId, posPaymentId, totalCents: total, feeCents: squareOutsideFeeCents(total), warnings };
    },
  };
}

export type SquareApi = ReturnType<typeof squareApi>;

/** Refresh when the token is missing an expiry or has fewer than 7 days left. */
export function needsRefresh(expiresAt: string | null, now = Date.now()): boolean {
  if (!expiresAt) return true;
  const t = Date.parse(expiresAt);
  return !Number.isFinite(t) || t - now < 7 * 24 * 60 * 60 * 1000;
}
