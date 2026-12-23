import { FlamingoError } from "@flamingo/protocol";
import { fromBase64Url, toBase64Url, utf8Bytes } from "@flamingo/core";
import type { Env } from "./env.ts";

/**
 * Small JSON values sealed with AES-256-GCM under `SESSION_SECRET`, for values the browser
 * carries but must not read or forge: sandbox URLs, outside-API OAuth state. (Bouncer's SDK
 * seals the sign-in session itself.)
 * Each purpose gets its own key, so a value sealed for one cannot be replayed as another.
 */
export type SealPurpose =
  | "sandbox-token"
  | "api-oauth-state"
  | "api-consent"
  | "connection-draft"
  | "site-preview"
  | "embed-grant"
  | "asset-download"
  | "asset-upload"
  | "asset-upload-part"
  | "asset-multipart"
  | "oidc-tx"
  | "oidc-session"
  | "oidc-grant"
  | "device-grant";

const keyCache = new Map<string, Promise<CryptoKey>>();

function sealingKey(env: Env, purpose: SealPurpose): Promise<CryptoKey> {
  const secret = env.SESSION_SECRET;
  if (!secret) {
    // Never fall back to a known key: sealed values (sessions, sandbox tokens) carry authority.
    throw new FlamingoError("INTERNAL_ERROR", "SESSION_SECRET is not configured.", {
      retryable: false,
      hint: "Set the SESSION_SECRET Worker secret (or --var SESSION_SECRET:... / .dev.vars locally).",
    });
  }
  const cacheKey = `${purpose}\u0000${secret}`;
  let key = keyCache.get(cacheKey);
  if (!key) {
    const material = `flamingo:${purpose}\u0000${secret}`;
    key = crypto.subtle
      .digest("SHA-256", utf8Bytes(material))
      .then((hash) => crypto.subtle.importKey("raw", hash, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]));
    keyCache.set(cacheKey, key);
  }
  return key;
}

export async function sealJson(env: Env, purpose: SealPurpose, payload: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await sealingKey(env, purpose),
    utf8Bytes(JSON.stringify(payload)),
  );
  return `${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ct))}`;
}

/** The sealed value, or `null` if it is tampered, truncated, or sealed for another purpose or secret. */
export async function unsealJson<T>(env: Env, purpose: SealPurpose, sealed: string): Promise<T | null> {
  const dot = sealed.indexOf(".");
  if (dot <= 0) return null;
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64Url(sealed.slice(0, dot)) },
      await sealingKey(env, purpose),
      fromBase64Url(sealed.slice(dot + 1)),
    );
    return JSON.parse(new TextDecoder().decode(pt)) as T;
  } catch {
    // Expected for stale or forged values (e.g. after rotating SESSION_SECRET): treat as absent.
    return null;
  }
}
