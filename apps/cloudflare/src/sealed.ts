import { FlamingoError } from "@flamingo/protocol";
import { fromBase64Url, toBase64Url, utf8Bytes } from "@flamingo/core";
import type { Env } from "./env.ts";

/**
 * JSON values sealed with AES-256-GCM under `SESSION_SECRET`: those the browser carries but must
 * not read or forge (sandbox URLs, outside-API OAuth state), and those kept in a store that is to
 * learn nothing from them (site manifests). (Bouncer's SDK seals the sign-in session itself.)
 * Each purpose gets its own key, so a value sealed for one cannot be replayed as another.
 */
export type SealPurpose =
  | "sandbox-token"
  | "site-manifest"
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

type SealingEnv = Pick<Env, "SESSION_SECRET">;

const sealingKeys = new Map<string, CryptoKey>();

function keyMaterial(env: SealingEnv, use: string): string {
  const secret = env.SESSION_SECRET;
  if (!secret) {
    // Never fall back to a known key: sealed values (sessions, sandbox tokens) carry authority.
    throw new FlamingoError("INTERNAL_ERROR", "SESSION_SECRET is not configured.", {
      retryable: false,
      hint: "Set the SESSION_SECRET Worker secret (or --var SESSION_SECRET:... / .dev.vars locally).",
    });
  }
  return `flamingo:${use}\u0000${secret}`;
}

async function sealingKey(env: SealingEnv, purpose: SealPurpose): Promise<CryptoKey> {
  const material = keyMaterial(env, purpose);
  const known = sealingKeys.get(material);
  if (known) return known;
  const hash = await crypto.subtle.digest("SHA-256", utf8Bytes(material));
  const key = await crypto.subtle.importKey("raw", hash, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  sealingKeys.set(material, key);
  return key;
}

export function sealJson(env: SealingEnv, purpose: SealPurpose, payload: unknown): Promise<string> {
  return seal(env, purpose, utf8Bytes(JSON.stringify(payload)), crypto.getRandomValues(new Uint8Array(12)));
}

/**
 * Seal `payload` so that the same payload always gives the same text, for a value that is part of a
 * URL browsers cache by. Whoever sees two of them learns whether they hold the same, and nothing
 * else: the nonce is a keyed hash of the payload, so none is ever used for two payloads.
 */
export async function sealStableJson(env: SealingEnv, purpose: SealPurpose, payload: unknown): Promise<string> {
  const plaintext = utf8Bytes(JSON.stringify(payload));
  const nonceKey = await crypto.subtle.importKey(
    "raw",
    utf8Bytes(keyMaterial(env, `${purpose}:nonce`)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", nonceKey, plaintext));
  return seal(env, purpose, plaintext, mac.slice(0, 12));
}

async function seal(
  env: SealingEnv,
  purpose: SealPurpose,
  plaintext: Uint8Array<ArrayBuffer>,
  iv: Uint8Array<ArrayBuffer>,
): Promise<string> {
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await sealingKey(env, purpose), plaintext);
  return `${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ct))}`;
}

/** The sealed value, or `null` if it is tampered, truncated, or sealed for another purpose or secret. */
export async function unsealJson<T>(env: SealingEnv, purpose: SealPurpose, sealed: string): Promise<T | null> {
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
