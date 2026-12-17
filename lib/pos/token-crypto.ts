/**
 * POS tokens at rest (W1, migration 082). Same scheme as the Zuppler token
 * cache (lib/zuppler-api/crypto.ts): AES-256-GCM, key = HKDF-SHA256 over a
 * server-only secret, format "v1.<iv>.<tag>.<ct>" (base64url).
 *
 * The secret is POS_TOKEN_KEY and nothing else. It is deliberately not the
 * Zuppler password: rotating that must not log every restaurant out of its POS.
 * Without it the POS routes answer 503 and the worker sends nothing.
 *
 * The OAuth `state` is signed with an HMAC under the same key (signState /
 * verifyState): restaurant id + kind + nonce + expiry, ten minutes.
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

const SALT = "pos_connections";

export class PosKeyMissingError extends Error {
  constructor() {
    super("POS_TOKEN_KEY is not set: POS connections are off");
    this.name = "PosKeyMissingError";
  }
}

export function posKeyMaterial(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env.POS_TOKEN_KEY;
  return v && v.length >= 32 ? v : null;
}

function key(material: string, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", Buffer.from(material, "utf8"), Buffer.from(SALT), Buffer.from(info), 32));
}

export function encryptPosToken(plain: string, material: string | null = posKeyMaterial()): string {
  if (!material) throw new PosKeyMissingError();
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(material, "pfd-bridge/pos-token/v1"), iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

/** null when missing, malformed, or encrypted under another key. Never throws. */
export function decryptPosToken(enc: string | null | undefined, material: string | null = posKeyMaterial()): string | null {
  if (!enc || !material) return null;
  const parts = enc.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  try {
    const d = createDecipheriv("aes-256-gcm", key(material, "pfd-bridge/pos-token/v1"), Buffer.from(parts[1], "base64url"));
    d.setAuthTag(Buffer.from(parts[2], "base64url"));
    return Buffer.concat([d.update(Buffer.from(parts[3], "base64url")), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export interface PosState {
  restaurantId: string;
  kind: "square" | "clover";
  actor: string | null;
  exp: number; // ms epoch
  nonce: string;
}

const STATE_TTL_MS = 10 * 60 * 1000;

function mac(body: string, material: string): string {
  return createHmac("sha256", key(material, "pfd-bridge/pos-state/v1")).update(body).digest("base64url");
}

export function signState(s: Omit<PosState, "exp" | "nonce">, now = Date.now(), material: string | null = posKeyMaterial()): string {
  if (!material) throw new PosKeyMissingError();
  const full: PosState = { ...s, exp: now + STATE_TTL_MS, nonce: randomBytes(9).toString("base64url") };
  const body = Buffer.from(JSON.stringify(full)).toString("base64url");
  return `${body}.${mac(body, material)}`;
}

/** The state, or null when forged, malformed or older than ten minutes. */
export function verifyState(token: string | null | undefined, now = Date.now(), material: string | null = posKeyMaterial()): PosState | null {
  if (!token || !material) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const want = Buffer.from(mac(body, material));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const s = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as PosState;
    if (typeof s.exp !== "number" || s.exp < now) return null;
    if (s.kind !== "square" && s.kind !== "clover") return null;
    if (typeof s.restaurantId !== "string" || !s.restaurantId) return null;
    return s;
  } catch {
    return null;
  }
}
