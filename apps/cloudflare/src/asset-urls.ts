import type { AssetStore } from "@flamingo/core";
import { FlamingoError, type AssetMultipartUpload, type StoredObjectRef } from "@flamingo/protocol";
import type { Env } from "./env.ts";
import { sealJson, unsealJson } from "./sealed.ts";

/**
 * Upload and download URLs for a database's files.
 *
 * A file is uploaded and downloaded directly from R2 through a presigned URL when R2 S3
 * credentials (`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`) are configured and the
 * file is stored without a customer key. Otherwise (no credentials, or a database that encrypts
 * its data) the URL is **Worker-signed**: a token AES-256-GCM sealed under `SESSION_SECRET`, with
 * strict purpose isolation and a short expiry, naming the database and the **file** (its asset
 * id; never a key, nor the object's name). The Worker serves it by asking the owning `DatabaseDO`
 * for the file's current object and its key at request time (`assetObject`), so revoking the
 * database's key stops it at once, and a URL keeps working when the file's object is renamed (as
 * re-encryption does).
 *
 * A Worker-signed upload larger than one part ({@link UPLOAD_PART_BYTES}) is a **multipart**
 * upload: one URL per part (its token also names the upload, the part number and the part's exact
 * size), and one URL to complete (`POST`) or abort (`DELETE`) it. The owning `DatabaseDO` keeps the
 * upload's state (`dos/asset-uploads.ts`).
 */

export const ASSET_DOWNLOAD_PATH_PREFIX = "/v1/assets/get/";
export const ASSET_UPLOAD_PATH_PREFIX = "/v1/assets/put/";
export const ASSET_PART_PATH_PREFIX = "/v1/assets/part/";
export const ASSET_MULTIPART_PATH_PREFIX = "/v1/assets/multipart/";

const WORKER_ASSET_PATH_PREFIXES = [ASSET_DOWNLOAD_PATH_PREFIX, ASSET_UPLOAD_PATH_PREFIX, ASSET_PART_PATH_PREFIX, ASSET_MULTIPART_PATH_PREFIX];

/** How long a minted upload or download URL stays valid. */
export const ASSET_URL_TTL_SECONDS = 900;

/**
 * The size of every part of a multipart upload through the Worker but the last, and the largest
 * file uploaded through the Worker in one request: 32 MiB (33,554,432 bytes).
 *
 * Every part is one request to the Worker, so it must fit the smallest request body any zone plan
 * accepts: 100 MB on Free and Pro (Business 200 MB, Enterprise more). 32 MiB is a third of that,
 * leaving room for any overhead without coming near it. It is far above R2's 5 MiB minimum part
 * size, and puts the largest file (5 GiB) at 160 parts, far below R2's 10,000. A client reading the
 * file from a stream holds each part in flight in memory to retry it, so a smaller part also keeps
 * a client's memory modest (four parts in flight: 128 MiB).
 */
export const UPLOAD_PART_BYTES = 32 * 1024 * 1024;

/**
 * How much longer a multipart upload's URLs stay valid per part beyond the first: an upload must
 * finish within its URLs' lifetime, which for the largest file (160 parts) is then about three
 * hours (a sustained rate of at least about 0.5 MB/s), not the 15 minutes one request gets.
 */
const UPLOAD_PART_TTL_SECONDS = 60;

/** How long the URLs of an upload of `partCount` parts stay valid (one part: {@link ASSET_URL_TTL_SECONDS}). */
export function uploadTtlSeconds(partCount: number): number {
  return ASSET_URL_TTL_SECONDS + Math.max(0, partCount - 1) * UPLOAD_PART_TTL_SECONDS;
}

/** The number of parts of a file of `sizeBytes` uploaded in parts of `partBytes`. */
export function partCount(sizeBytes: number, partBytes: number): number {
  return Math.max(1, Math.ceil(sizeBytes / partBytes));
}

/** The exact size of part `partNumber` (1-based), or `null` when the file has no such part. */
export function partSize(sizeBytes: number, partBytes: number, partNumber: number): number | null {
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > partCount(sizeBytes, partBytes)) return null;
  return Math.min(partBytes, sizeBytes - (partNumber - 1) * partBytes);
}

/** The file a Worker-signed URL is for, and the database that owns it. */
export interface AssetTokenPayload {
  v: 3;
  org: string;
  db: string;
  /** The file's asset id. */
  asset: string;
  exp: number;
}

/**
 * A token minted before tokens named files (it names the object). Still honoured until such
 * tokens have expired everywhere (they live {@link ASSET_URL_TTL_SECONDS}); remove afterwards.
 */
interface LegacyAssetTokenPayload {
  v: 2;
  org: string;
  db: string;
  key: string;
  exp: number;
}

/** What a Worker-signed URL names: a file by its asset id, or (a legacy token) an object by its name. */
export type AssetTarget = { assetId: string } | { objectKey: string };

/** A Worker-signed URL, read: the database that owns it and the file it names. */
export interface AssetToken {
  org: string;
  db: string;
  target: AssetTarget;
}

export interface AssetUploadTokenPayload extends AssetTokenPayload {
  size: number;
}

/** A multipart upload's complete/abort URL: the file, and the upload (Flamingo's id for it). */
export interface AssetMultipartTokenPayload extends AssetTokenPayload {
  upload: string;
}

/** One part's URL: the upload, the part number and the part's exact size. */
export interface AssetPartTokenPayload extends AssetMultipartTokenPayload {
  part: number;
  size: number;
}

/** A multipart upload's URL, read. */
export interface AssetMultipartToken {
  org: string;
  db: string;
  assetId: string;
  uploadId: string;
}

/** A part's URL, read. */
export interface AssetPartToken extends AssetMultipartToken {
  partNumber: number;
  size: number;
}

/** A file to mint a URL for: its asset id, and how its object is read or written now. */
export interface AssetUrlTarget {
  assetId: string;
  ref: StoredObjectRef;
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
export async function assetDownloadUrl(ctx: AssetUrlContext, file: AssetUrlTarget): Promise<{ url: string; expiresAt: string }> {
  const direct = await ctx.store.presignGet(file.ref, { expiresInSeconds: ASSET_URL_TTL_SECONDS });
  if (direct) return direct;
  const exp = Date.now() + ASSET_URL_TTL_SECONDS * 1000;
  if (!ctx.env.SESSION_SECRET) return placeholderUrl(file.ref, exp);
  const token = await sealJson(ctx.env, "asset-download", tokenPayload(ctx, file, exp));
  return { url: `${normalizedOrigin(ctx.origin)}${ASSET_DOWNLOAD_PATH_PREFIX}${token}`, expiresAt: new Date(exp).toISOString() };
}

/**
 * A URL to upload `ref` (`sizeBytes` exactly) in one request, direct when the store can sign one,
 * else Worker-signed: `null` when a Worker-signed upload would be larger than `maxWorkerBytes`
 * (it is to be uploaded in parts, {@link assetMultipartUrls}).
 */
export async function assetUploadUrl(
  ctx: AssetUrlContext,
  file: AssetUrlTarget,
  input: { mimeType: string; sizeBytes: number; maxWorkerBytes: number },
): Promise<{ url: string; headers: Record<string, string>; expiresAt: string } | null> {
  const direct = await ctx.store.presignPut(file.ref, {
    contentType: input.mimeType,
    contentLength: input.sizeBytes,
    expiresInSeconds: ASSET_URL_TTL_SECONDS,
  });
  if (direct) return direct;
  const exp = Date.now() + ASSET_URL_TTL_SECONDS * 1000;
  const headers = { "Content-Type": input.mimeType, "Content-Length": String(input.sizeBytes) };
  if (!ctx.env.SESSION_SECRET) return { ...placeholderUrl(file.ref, exp), headers };
  if (input.sizeBytes > input.maxWorkerBytes) return null;
  const token = await sealJson(ctx.env, "asset-upload", {
    ...tokenPayload(ctx, file, exp),
    size: input.sizeBytes,
  } satisfies AssetUploadTokenPayload);
  return {
    url: `${normalizedOrigin(ctx.origin)}${ASSET_UPLOAD_PATH_PREFIX}${token}`,
    headers,
    expiresAt: new Date(exp).toISOString(),
  };
}

/**
 * The Worker-signed URLs of a multipart upload of `file` (`uploadId`: Flamingo's id for the
 * upload), all expiring at `exp`. Needs `SESSION_SECRET`.
 */
export async function assetMultipartUrls(
  ctx: AssetUrlContext,
  file: { assetId: string },
  input: { uploadId: string; sizeBytes: number; partBytes: number; exp: number },
): Promise<AssetMultipartUpload> {
  const base = tokenPayload(ctx, file, input.exp);
  const origin = normalizedOrigin(ctx.origin);
  const parts = await Promise.all(
    Array.from({ length: partCount(input.sizeBytes, input.partBytes) }, async (_, i) => {
      const partNumber = i + 1;
      const sizeBytes = partSize(input.sizeBytes, input.partBytes, partNumber)!;
      const token = await sealJson(ctx.env, "asset-upload-part", {
        ...base,
        upload: input.uploadId,
        part: partNumber,
        size: sizeBytes,
      } satisfies AssetPartTokenPayload);
      return { partNumber, sizeBytes, url: `${origin}${ASSET_PART_PATH_PREFIX}${token}`, headers: { "Content-Length": String(sizeBytes) } };
    }),
  );
  const token = await sealJson(ctx.env, "asset-multipart", { ...base, upload: input.uploadId } satisfies AssetMultipartTokenPayload);
  const url = `${origin}${ASSET_MULTIPART_PATH_PREFIX}${token}`;
  return { partSizeBytes: input.partBytes, parts, complete: { method: "POST", url }, abort: { method: "DELETE", url } };
}

/**
 * An upload URL for a file that no longer awaits its upload: it expired, or its bytes were stored
 * already (a file's object is written once; an upload can never replace it).
 */
export function notAwaitingUploadError(): FlamingoError {
  return new FlamingoError("NOT_FOUND", "This file is not awaiting an upload (it expired, or was uploaded already).", {
    hint: "Create a new upload intent (assets_upload with sizeBytes).",
  });
}

/**
 * An upload whose file moved to a new, encrypted object while it ran (its database started
 * encrypting its data): it was discarded, and the client is to upload again.
 */
export function uploadTargetMovedError(assetId: string | undefined): FlamingoError {
  return new FlamingoError(
    "VERSION_CONFLICT",
    "The file moved to new storage while it was being uploaded (its database started encrypting its data), so this upload was discarded.",
    {
      details: { ...(assetId !== undefined ? { assetId } : {}), reason: "upload_target_moved" },
      hint: "Create a new upload intent (assets_upload with sizeBytes) and upload the file to its new uploadUrl (or parts).",
    },
  );
}

/** A part sent (or announced) with another size than its own. */
export function partSizeError(assetId: string, partNumber: number, expectedBytes: number, receivedBytes: number): FlamingoError {
  return new FlamingoError("INVALID_QUERY", `Part ${partNumber} of this upload has exactly ${expectedBytes} bytes; received ${receivedBytes > expectedBytes ? "more" : receivedBytes}.`, {
    details: { assetId, partNumber, expectedBytes, receivedBytes, reason: "part_size_mismatch" },
    hint: "Send each part with exactly the sizeBytes the intent lists for it (every part but the last is partSizeBytes long).",
  });
}

/** A single-request upload whose body did not have the file's exact size (nothing was stored). */
export function bodySizeError(assetId: string | undefined, expectedBytes: number, receivedBytes: number): FlamingoError {
  return new FlamingoError("INVALID_QUERY", `This upload has exactly ${expectedBytes} bytes; received ${receivedBytes > expectedBytes ? "more" : receivedBytes}.`, {
    details: { ...(assetId !== undefined ? { assetId } : {}), expectedBytes, receivedBytes, reason: "body_size_mismatch" },
    hint: "Send the file with exactly the sizeBytes of its upload intent (and the uploadHeaders it returned).",
  });
}

/**
 * Object storage failed to store an upload's bytes (or a part's) for a reason of its own: nothing
 * was stored, the upload goes on, and the same request may simply be sent again (retryable).
 */
export function storageFailedError(assetId: string | undefined, partNumber: number | null, cause: unknown): FlamingoError {
  return new FlamingoError(
    "INTERNAL_ERROR",
    `Object storage could not store ${partNumber === null ? "this upload" : `part ${partNumber} of this upload`}; nothing was stored.`,
    {
      details: { ...(assetId !== undefined ? { assetId } : {}), ...(partNumber === null ? {} : { partNumber }), reason: "storage_failed" },
      hint: "Send the same request again (the upload's other parts are kept).",
      cause,
    },
  );
}

export async function readAssetDownloadToken(env: Env, token: string): Promise<AssetToken | null> {
  return readToken(await unsealJson<AssetTokenPayload | LegacyAssetTokenPayload>(env, "asset-download", token));
}

export async function readAssetUploadToken(env: Env, token: string): Promise<(AssetToken & { size: number }) | null> {
  const payload = await unsealJson<(AssetTokenPayload | LegacyAssetTokenPayload) & { size?: unknown }>(env, "asset-upload", token);
  const read = readToken(payload);
  return read && typeof payload?.size === "number" ? { ...read, size: payload.size } : null;
}

export async function readAssetMultipartToken(env: Env, token: string): Promise<AssetMultipartToken | null> {
  return readMultipart(await unsealJson<AssetMultipartTokenPayload>(env, "asset-multipart", token));
}

export async function readAssetPartToken(env: Env, token: string): Promise<AssetPartToken | null> {
  const payload = await unsealJson<AssetPartTokenPayload>(env, "asset-upload-part", token);
  const read = readMultipart(payload);
  if (!read || !Number.isInteger(payload?.part) || !Number.isInteger(payload?.size)) return null;
  return { ...read, partNumber: payload!.part, size: payload!.size };
}

function readMultipart(payload: AssetMultipartTokenPayload | null): AssetMultipartToken | null {
  const read = readToken(payload);
  if (!read || !("assetId" in read.target) || typeof payload?.upload !== "string") return null;
  return { org: read.org, db: read.db, assetId: read.target.assetId, uploadId: payload.upload };
}

function tokenPayload(ctx: AssetUrlContext, file: { assetId: string }, exp: number): AssetTokenPayload {
  return { v: 3, org: ctx.orgId, db: ctx.databaseId, asset: file.assetId, exp };
}

function readToken(payload: AssetTokenPayload | LegacyAssetTokenPayload | null): AssetToken | null {
  if (!payload || typeof payload.org !== "string" || typeof payload.db !== "string" || !(payload.exp > Date.now())) return null;
  if (payload.v === 3 && typeof payload.asset === "string") return { org: payload.org, db: payload.db, target: { assetId: payload.asset } };
  if (payload.v === 2 && typeof payload.key === "string") return { org: payload.org, db: payload.db, target: { objectKey: payload.key } };
  return null;
}

/** Neither presigning credentials nor `SESSION_SECRET`: a URL that names the object (local development only). */
function placeholderUrl(ref: StoredObjectRef, exp: number): { url: string; expiresAt: string } {
  return { url: `https://r2.local/${ref.objectKey}`, expiresAt: new Date(exp).toISOString() };
}

function normalizedOrigin(origin?: string): string {
  return origin ? origin.replace(/\/+$/, "") : "";
}

function absolutizeWorkerAssetUrl(url: unknown, base: string): string | null {
  if (typeof url === "string" && WORKER_ASSET_PATH_PREFIXES.some((prefix) => url.startsWith(prefix))) {
    return `${base}${url}`;
  }
  return null;
}

/** A multipart upload description with its relative Worker-signed URLs made absolute. */
function absolutizeMultipart(value: unknown, base: string): unknown {
  if (value === null || typeof value !== "object") return value;
  const upload = value as AssetMultipartUpload;
  const abs = (url: string) => absolutizeWorkerAssetUrl(url, base) ?? url;
  return {
    ...upload,
    parts: upload.parts.map((part) => ({ ...part, url: abs(part.url) })),
    complete: { ...upload.complete, url: abs(upload.complete.url) },
    abort: { ...upload.abort, url: abs(upload.abort.url) },
  };
}

/**
 * Prefix any relative Worker-signed asset URL (`/v1/assets/get/...`, `/v1/assets/put/...`, and a
 * multipart intent's part and complete/abort URLs) in a returned record, query/watch/batch
 * payload, or asset intent with the request's origin.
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
    if (key === "multipart" && typeof obj.assetId === "string") {
      copy[key] = absolutizeMultipart(val, base);
      changed = true;
      continue;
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
