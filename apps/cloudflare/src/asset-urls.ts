import type { Env } from "./env.ts";
import { sealJson, unsealJson } from "./sealed.ts";

/**
 * Worker-signed R2 asset URLs used when direct R2 S3 presigning credentials
 * (`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`) are not configured.
 * Tokens are AES-256-GCM sealed under `SESSION_SECRET` with strict purpose isolation
 * and short expiration, and served directly from the Worker's `ASSETS_BUCKET` binding.
 */

export const ASSET_DOWNLOAD_PATH_PREFIX = "/v1/assets/get/";
export const ASSET_UPLOAD_PATH_PREFIX = "/v1/assets/put/";

export interface AssetDownloadTokenPayload {
  v: 1;
  key: string;
  ct: string;
  exp: number;
}

export interface AssetUploadTokenPayload {
  v: 1;
  key: string;
  ct: string;
  size: number;
  exp: number;
}

function normalizedOrigin(origin?: string): string {
  return origin ? origin.replace(/\/+$/, "") : "";
}

export async function mintAssetDownloadUrl(
  env: Env,
  origin: string | undefined,
  input: { objectKey: string; mimeType: string; expiresInSeconds?: number },
): Promise<{ url: string; expiresAt: string }> {
  const exp = Date.now() + (input.expiresInSeconds ?? 900) * 1000;
  const token = await sealJson(env, "asset-download", {
    v: 1,
    key: input.objectKey,
    ct: input.mimeType,
    exp,
  } satisfies AssetDownloadTokenPayload);
  return {
    url: `${normalizedOrigin(origin)}${ASSET_DOWNLOAD_PATH_PREFIX}${token}`,
    expiresAt: new Date(exp).toISOString(),
  };
}

export async function readAssetDownloadToken(
  env: Env,
  token: string,
): Promise<AssetDownloadTokenPayload | null> {
  const payload = await unsealJson<AssetDownloadTokenPayload>(env, "asset-download", token);
  if (!payload || payload.v !== 1 || typeof payload.key !== "string" || payload.exp <= Date.now()) {
    return null;
  }
  return payload;
}

export async function mintAssetUploadUrl(
  env: Env,
  origin: string | undefined,
  input: { objectKey: string; mimeType: string; sizeBytes: number; expiresInSeconds?: number },
): Promise<{ url: string; headers: Record<string, string>; expiresAt: string }> {
  const exp = Date.now() + (input.expiresInSeconds ?? 900) * 1000;
  const token = await sealJson(env, "asset-upload", {
    v: 1,
    key: input.objectKey,
    ct: input.mimeType,
    size: input.sizeBytes,
    exp,
  } satisfies AssetUploadTokenPayload);
  return {
    url: `${normalizedOrigin(origin)}${ASSET_UPLOAD_PATH_PREFIX}${token}`,
    headers: {
      "Content-Type": input.mimeType,
      "Content-Length": String(input.sizeBytes),
    },
    expiresAt: new Date(exp).toISOString(),
  };
}

export async function readAssetUploadToken(
  env: Env,
  token: string,
): Promise<AssetUploadTokenPayload | null> {
  const payload = await unsealJson<AssetUploadTokenPayload>(env, "asset-upload", token);
  if (
    !payload ||
    payload.v !== 1 ||
    typeof payload.key !== "string" ||
    typeof payload.size !== "number" ||
    payload.exp <= Date.now()
  ) {
    return null;
  }
  return payload;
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
