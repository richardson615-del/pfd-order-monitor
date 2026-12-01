/**
 * The Supabase-backed TokenStore (ZA1): row id = 1 of zuppler_api_tokens
 * (migration 071). Tokens are encrypted here, before the write, and decrypted
 * here, after the read - nothing above this file sees ciphertext and nothing
 * below it sees plaintext.
 */
import { supabaseAdmin } from "../supabase-server";
import type { NewTokens, StoredTokens, TokenStore } from "./auth";
import { decryptToken, encryptToken, tokenKeyMaterial } from "./crypto";

const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());
const ms = (v: string | null | undefined) => (v ? Date.parse(v) : null);

export function supabaseTokenStore(admin: any = supabaseAdmin(), material: string | null = tokenKeyMaterial()): TokenStore {
  const table = () => admin.from("zuppler_api_tokens");
  return {
    async read(): Promise<StoredTokens> {
      const { data, error } = await table()
        .select("access_token_enc, refresh_token_enc, expires_at, refresh_expires_at, refreshed_at, consecutive_failures")
        .eq("id", 1)
        .maybeSingle();
      if (error) throw new Error(`zuppler_api_tokens read failed: ${error.message}`);
      return {
        accessToken: decryptToken(data?.access_token_enc, material),
        refreshToken: decryptToken(data?.refresh_token_enc, material),
        expiresAt: ms(data?.expires_at),
        refreshExpiresAt: ms(data?.refresh_expires_at),
        refreshedAt: ms(data?.refreshed_at),
        consecutiveFailures: Number(data?.consecutive_failures ?? 0),
      };
    },

    async save(t: NewTokens) {
      const row = {
        id: 1,
        access_token_enc: encryptToken(t.accessToken, material),
        refresh_token_enc: t.refreshToken ? encryptToken(t.refreshToken, material) : null,
        expires_at: iso(t.expiresAt),
        refresh_expires_at: iso(t.refreshExpiresAt),
        refreshed_at: iso(t.refreshedAt),
        obtained_by: t.obtainedBy,
        last_error: null,
        last_error_at: null,
        consecutive_failures: 0,
        lock_until: null,
        lock_owner: null,
        updated_at: new Date().toISOString(),
      };
      const { error } = await table().upsert(row, { onConflict: "id" });
      if (error) throw new Error(`zuppler_api_tokens write failed: ${error.message}`);
    },

    async recordFailure(reason: string, nowMs: number) {
      const { data } = await table().select("consecutive_failures").eq("id", 1).maybeSingle();
      const streak = Number(data?.consecutive_failures ?? 0) + 1;
      await table()
        .update({
          last_error: reason.slice(0, 300),
          last_error_at: iso(nowMs),
          consecutive_failures: streak,
          lock_until: null,
          lock_owner: null,
          updated_at: iso(nowMs),
        })
        .eq("id", 1);
      return streak;
    },

    async tryLock(owner: string, nowMs: number, untilMs: number) {
      // Conditional update: only one caller can move a free / expired lease.
      const { data, error } = await table()
        .update({ lock_owner: owner, lock_until: iso(untilMs) })
        .eq("id", 1)
        .or(`lock_until.is.null,lock_until.lt.${iso(nowMs)}`)
        .select("id");
      if (error) return false;
      return Array.isArray(data) && data.length === 1;
    },

    async unlock(owner: string) {
      await table().update({ lock_owner: null, lock_until: null }).eq("id", 1).eq("lock_owner", owner);
    },
  };
}
