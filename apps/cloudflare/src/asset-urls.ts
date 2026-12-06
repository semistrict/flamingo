import type { AssetStore } from "@flamingo/core";
import type { StoredObjectRef } from "@flamingo/protocol";
import type { Env } from "./env.ts";
import { sealJson, unsealJson } from "./sealed.ts";

/**
 * Upload and download URLs for a database's files.
 *
 * A file is uploaded and downloaded directly from R2 through a presigned URL when R2 S3
 * credentials (`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`) are configured and the
 * file is stored without a customer key. Otherwise (no credentials, or a database that encrypts
 * its data) the URL is **Worker-signed**: a token AES-256-GCM sealed under `SESSION_SECRET`, with
 * strict purpose isolation and a short expiry, naming the database and the object (never a key).
 * The Worker serves it by asking the owning `DatabaseDO` for the object's key at request time
 * (`assetObject`), so revoking the database's key stops it at once.
 */

export const ASSET_DOWNLOAD_PATH_PREFIX = "/v1/assets/get/";
export const ASSET_UPLOAD_PATH_PREFIX = "/v1/assets/put/";

/** How long a minted upload or download URL stays valid. */
const ASSET_URL_TTL_SECONDS = 900;

/** The object a Worker-signed URL is for, and the database that owns it. */
export interface AssetTokenPayload {
  v: 2;
  org: string;
  db: string;
  key: string;
  exp: number;
}

export interface AssetUploadTokenPayload extends AssetTokenPayload {
  size: number;
}

export interface AssetUrlContext {
  env: Env;
  store: AssetStore;
  orgId: string;
  databaseId: string;
  /** The origin Worker-signed URLs are relative to (absent: a relative URL, absolutized later). */
  origin: string | undefined;
}

/** A URL to download `ref` (direct when the store can sign one, else Worker-signed). */
export async function assetDownloadUrl(ctx: AssetUrlContext, ref: StoredObjectRef): Promise<{ url: string; expiresAt: string }> {
  const direct = await ctx.store.presignGet(ref, { expiresInSeconds: ASSET_URL_TTL_SECONDS });
  if (direct) return direct;
  const exp = Date.now() + ASSET_URL_TTL_SECONDS * 1000;
  if (!ctx.env.SESSION_SECRET) return placeholderUrl(ref, exp);
  const token = await sealJson(ctx.env, "asset-download", tokenPayload(ctx, ref, exp));
  return { url: `${normalizedOrigin(ctx.origin)}${ASSET_DOWNLOAD_PATH_PREFIX}${token}`, expiresAt: new Date(exp).toISOString() };
}

/** A URL to upload `ref` (`sizeBytes` exactly), direct when the store can sign one, else Worker-signed. */
export async function assetUploadUrl(
  ctx: AssetUrlContext,
  ref: StoredObjectRef,
  input: { mimeType: string; sizeBytes: number },
): Promise<{ url: string; headers: Record<string, string>; expiresAt: string }> {
  const direct = await ctx.store.presignPut(ref, {
    contentType: input.mimeType,
    contentLength: input.sizeBytes,
    expiresInSeconds: ASSET_URL_TTL_SECONDS,
  });
  if (direct) return direct;
  const exp = Date.now() + ASSET_URL_TTL_SECONDS * 1000;
  const headers = { "Content-Type": input.mimeType, "Content-Length": String(input.sizeBytes) };
  if (!ctx.env.SESSION_SECRET) return { ...placeholderUrl(ref, exp), headers };
  const token = await sealJson(ctx.env, "asset-upload", {
    ...tokenPayload(ctx, ref, exp),
    size: input.sizeBytes,
  } satisfies AssetUploadTokenPayload);
  return {
    url: `${normalizedOrigin(ctx.origin)}${ASSET_UPLOAD_PATH_PREFIX}${token}`,
    headers,
    expiresAt: new Date(exp).toISOString(),
  };
}

export async function readAssetDownloadToken(env: Env, token: string): Promise<AssetTokenPayload | null> {
  const payload = await unsealJson<AssetTokenPayload>(env, "asset-download", token);
  return payload && validToken(payload) ? payload : null;
}

export async function readAssetUploadToken(env: Env, token: string): Promise<AssetUploadTokenPayload | null> {
  const payload = await unsealJson<AssetUploadTokenPayload>(env, "asset-upload", token);
  return payload && validToken(payload) && typeof payload.size === "number" ? payload : null;
}

function tokenPayload(ctx: AssetUrlContext, ref: StoredObjectRef, exp: number): AssetTokenPayload {
  return { v: 2, org: ctx.orgId, db: ctx.databaseId, key: ref.objectKey, exp };
}

function validToken(payload: AssetTokenPayload): boolean {
  return (
    payload.v === 2 &&
    typeof payload.org === "string" &&
    typeof payload.db === "string" &&
    typeof payload.key === "string" &&
    payload.exp > Date.now()
  );
}

/** Neither presigning credentials nor `SESSION_SECRET`: a URL that names the object (local development only). */
function placeholderUrl(ref: StoredObjectRef, exp: number): { url: string; expiresAt: string } {
  return { url: `https://r2.local/${ref.objectKey}`, expiresAt: new Date(exp).toISOString() };
}

function normalizedOrigin(origin?: string): string {
  return origin ? origin.replace(/\/+$/, "") : "";
}

function absolutizeWorkerAssetUrl(url: unknown, base: string): string | null {
  if (
    typeof url === "string" &&
    (url.startsWith(ASSET_DOWNLOAD_PATH_PREFIX) || url.startsWith(ASSET_UPLOAD_PATH_PREFIX))
  ) {
    return `${base}${url}`;
  }
  return null;
}

/**
 * Prefix any relative Worker-signed asset URL (`/v1/assets/get/...` or `/v1/assets/put/...`)
 * in a returned record, query/watch/batch payload, or asset intent with the request's origin.
 * No-op when `origin` is absent or URLs are already absolute (e.g. `PUBLIC_ORIGIN` or R2 SigV4).
 */
export function absolutizeAssetUrls<T>(value: T, origin: string | undefined): T {
  const base = normalizedOrigin(origin);
  if (!base || value === null || value === undefined || typeof value !== "object") return value;
  return walkValue(value, base) as T;
}

function walkValue(value: unknown, base: string): unknown {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = walkValue(item, base);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  const obj = value as Record<string, unknown>;
  let changed = false;
  const copy: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (key === "url" && typeof obj.$asset === "string") {
      const abs = absolutizeWorkerAssetUrl(val, base);
      if (abs) {
        copy[key] = abs;
        changed = true;
        continue;
      }
    }
    if (key === "uploadUrl" && typeof obj.assetId === "string") {
      const abs = absolutizeWorkerAssetUrl(val, base);
      if (abs) {
        copy[key] = abs;
        changed = true;
        continue;
      }
    }
    const next = walkValue(val, base);
    if (next !== val) changed = true;
    copy[key] = next;
  }
  return changed ? copy : value;
}
