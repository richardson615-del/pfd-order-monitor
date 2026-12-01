/**
 * Encrypt / decrypt the bridge's Zuppler tokens at rest (ZA1).
 *
 * AES-256-GCM. The key is HKDF-SHA256 over a server-only secret, so the
 * database row is useless without the deployment's environment:
 *
 *   ZUPPLER_TOKEN_KEY     if set (any long random string), else
 *   ZUPPLER_API_PASSWORD  the bridge user's password, which the server needs
 *                         anyway to sign in. Rotating it makes the cached
 *                         token undecryptable, which simply means one fresh
 *                         sign-in - the right outcome after a rotation.
 *
 * No new required env var: the token cache can only exist once the password
 * does. Format: "v1.<iv b64url>.<tag b64url>.<ciphertext b64url>".
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

const INFO = "pfd-bridge/zuppler-api-token/v1";
const SALT = "zuppler_api_tokens";

export class TokenKeyMissingError extends Error {
  constructor() {
    super("Zuppler token key unavailable: set ZUPPLER_API_PASSWORD (or ZUPPLER_TOKEN_KEY)");
    this.name = "TokenKeyMissingError";
  }
}

export function tokenKeyMaterial(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env.ZUPPLER_TOKEN_KEY || env.ZUPPLER_API_PASSWORD;
  return v && v.length > 0 ? v : null;
}

function key(material: string): Buffer {
  return Buffer.from(hkdfSync("sha256", Buffer.from(material, "utf8"), Buffer.from(SALT), Buffer.from(INFO), 32));
}

export function encryptToken(plain: string, material: string | null = tokenKeyMaterial()): string {
  if (!material) throw new TokenKeyMissingError();
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(material), iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

/** null when the value is missing, malformed, or was encrypted under another key. Never throws on bad input. */
export function decryptToken(enc: string | null | undefined, material: string | null = tokenKeyMaterial()): string | null {
  if (!enc || !material) return null;
  const parts = enc.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  try {
    const d = createDecipheriv("aes-256-gcm", key(material), Buffer.from(parts[1], "base64url"));
    d.setAuthTag(Buffer.from(parts[2], "base64url"));
    return Buffer.concat([d.update(Buffer.from(parts[3], "base64url")), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}
