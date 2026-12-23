import { doNames, FlamingoError, hasScope, MAX_PROXY_ASSET_BYTES } from "@flamingo/protocol";
import { ObjectBodySizeError, sha256Hex, type StoredObjectInfo } from "@flamingo/core";
import { assetStore } from "../asset-store.ts";
import { readBoundedBytes } from "../http.ts";
import { sha256WhilePassing } from "../stream-digest.ts";
import { serveStoredObject } from "../object-response.ts";
import type { Env } from "../env.ts";
import { SANDBOX_RESOURCE_HEADERS } from "../sites/security.ts";
import {
  ASSET_DOWNLOAD_PATH_PREFIX,
  ASSET_UPLOAD_PATH_PREFIX,
  ASSET_PART_PATH_PREFIX,
  ASSET_MULTIPART_PATH_PREFIX,
  readAssetPartToken,
  readAssetMultipartToken,
  notAwaitingUploadError,
  partSizeError,
  bodySizeError,
  storageFailedError,
  readAssetDownloadToken,
  readAssetUploadToken,
} from "../asset-urls.ts";
import { resolveSiteViewer } from "../sites/viewer.ts";

const ASSET_UPLOAD_PATTERN = new URLPattern({
  pathname: "/v1/orgs/:orgId/sites/:siteId/assets/upload",
});

/** Files opened directly as documents must never execute script on Flamingo's origin. */
const ASSET_DOWNLOAD_CSP =
  "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";

const DOWNLOAD_CORS_HEADERS: Readonly<Record<string, string>> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, If-Range, If-None-Match, If-Modified-Since, If-Match, If-Unmodified-Since",
  "Access-Control-Expose-Headers":
    "Accept-Ranges, Content-Length, Content-Range, ETag, Last-Modified, CF-Cache-Status, X-Flamingo-Cache",
  "Access-Control-Max-Age": "86400",
  "Cross-Origin-Resource-Policy": "cross-origin",
};

const SAFE_INLINE_ASSET_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "text/plain",
]);

const MIME_TYPE_TOKEN_RE = /^[a-z0-9!#$%&'*+.^_`|~-]+\/[a-z0-9!#$%&'*+.^_`|~-]+$/;
const CHARSET_PARAM_RE = /^charset=["']?([a-z0-9._-]+)["']?$/i;

/**
 * Canonicalize an asset's stored Content-Type before sending it on Flamingo's origin.
 * Rejects comma-separated multi-values (e.g. `image/png;x=,text/html`) and malformed tokens
 * so browser MIME parsing cannot disagree with our `Content-Disposition: attachment` check.
 */
export function normalizeAssetDownloadContentType(raw: string | null | undefined): string {
  if (!raw) return "application/octet-stream";
  if (/[\r\n\0,]/.test(raw)) return "application/octet-stream";
  const parts = raw.split(";");
  const base = parts[0]!.trim().toLowerCase();
  if (!MIME_TYPE_TOKEN_RE.test(base)) return "application/octet-stream";
  if (base === "text/plain") {
    for (let i = 1; i < parts.length; i++) {
      const m = CHARSET_PARAM_RE.exec(parts[i]!.trim());
      if (m) return `text/plain; charset=${m[1]!.toLowerCase()}`;
    }
  }
  return base;
}

function isSafeInlineAssetMimeType(canonicalContentType: string): boolean {
  const base = canonicalContentType.split(";", 1)[0]!;
  if (SAFE_INLINE_ASSET_MIME_TYPES.has(base)) return true;
  if (base.startsWith("audio/") || base.startsWith("video/")) {
    const subtype = base.slice(base.indexOf("/") + 1);
    return subtype.length > 0 && !subtype.includes("xml") && !subtype.includes("html");
  }
  return false;
}

export async function handleAssetsRequest(
  request: Request,
  env: Env,
  url: URL,
  ctx?: ExecutionContext,
): Promise<Response | null> {
  // Worker-Signed Asset Download (GET/HEAD/OPTIONS /v1/assets/get/:token)
  if (url.pathname.startsWith(ASSET_DOWNLOAD_PATH_PREFIX)) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: DOWNLOAD_CORS_HEADERS });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", {
        status: 405,
        headers: { ...DOWNLOAD_CORS_HEADERS, Allow: "GET, HEAD, OPTIONS" },
      });
    }
    const token = url.pathname.slice(ASSET_DOWNLOAD_PATH_PREFIX.length);
    const payload = token ? await readAssetDownloadToken(env, token) : null;
    if (!payload) {
      throw new FlamingoError("UNAUTHENTICATED", "Asset download link is invalid or expired.");
    }
    // The owning database hands out the object's key now (and refuses once deleted or unavailable).
    const object = await env.DATABASE_DO.getByName(doNames.site(payload.org, payload.db)).assetObject(payload.assetId, "read");
    const headers = new Headers({
      ...SANDBOX_RESOURCE_HEADERS,
      ...DOWNLOAD_CORS_HEADERS,
    });
    const contentType = normalizeAssetDownloadContentType(object.contentType);
    headers.set("Content-Type", contentType);
    headers.set("Content-Security-Policy", ASSET_DOWNLOAD_CSP);
    if (!isSafeInlineAssetMimeType(contentType)) {
      headers.set("Content-Disposition", "attachment");
    }
    headers.set("Cache-Control", object.cacheControl);
    const served = await serveStoredObject(assetStore(env), object.ref, request, headers, { ctx });
    if (!served) throw new FlamingoError("NOT_FOUND", "Asset object not found in storage.");
    return served;
  }

  // Worker-Signed Asset Upload (PUT /v1/assets/put/:token)
  if (url.pathname.startsWith(ASSET_UPLOAD_PATH_PREFIX)) {
    const corsHeaders = uploadCorsHeaders(["PUT"]);
    const refused = preflightOrRefuse(request, ["PUT"], corsHeaders);
    if (refused) return refused;
    const token = url.pathname.slice(ASSET_UPLOAD_PATH_PREFIX.length);
    const payload = token ? await readAssetUploadToken(env, token) : null;
    if (!payload) {
      throw new FlamingoError("UNAUTHENTICATED", "Asset upload link is invalid or expired.");
    }
    const assetId = payload.assetId;
    const declared = declaredLength(request);
    if (declared !== null && declared !== payload.size) throw bodySizeError(assetId, payload.size, declared);
    if (payload.size > 0 && !request.body) throw bodySizeError(assetId, payload.size, 0);
    // The owning database hands out where (and under which key) the file goes, while it awaits its upload.
    const database = env.DATABASE_DO.getByName(doNames.site(payload.org, payload.db));
    const object = await database.assetObject(assetId, "upload");
    // The bytes pass through here in one piece, so their hash is computed (and recorded) as they do.
    const body = payload.size === 0 || !request.body ? null : sha256WhilePassing(request.body);
    let stored: StoredObjectInfo | null;
    try {
      // A stream is stored only if it is exactly `size` bytes long, and only if the file has no
      // object yet: once uploaded, its bytes never change (the record may have committed, and
      // verified them, while this body streamed in).
      stored = await assetStore(env).create(object.ref, body?.body ?? new Uint8Array(0), {
        contentType: object.contentType,
        sizeBytes: payload.size,
      });
    } catch (err) {
      // A failed write stores nothing: the body's length was wrong (the sender's mistake), or
      // storage failed (the same request may be sent again).
      if (err instanceof ObjectBodySizeError) throw bodySizeError(assetId, payload.size, err.receivedBytes);
      throw storageFailedError(assetId, null, err);
    }
    if (!stored) throw notAwaitingUploadError();
    await database.assetUploadStored(assetId, object.ref.objectKey, body ? await body.sha256 : await sha256Hex(new Uint8Array(0)));
    return new Response(null, { status: 200, headers: { ...corsHeaders, ETag: stored.httpEtag } });
  }

  // Worker-Signed Multipart Upload Part (PUT /v1/assets/part/:token)
  if (url.pathname.startsWith(ASSET_PART_PATH_PREFIX)) {
    const corsHeaders = uploadCorsHeaders(["PUT"]);
    const refused = preflightOrRefuse(request, ["PUT"], corsHeaders);
    if (refused) return refused;
    const token = url.pathname.slice(ASSET_PART_PATH_PREFIX.length);
    const payload = token ? await readAssetPartToken(env, token) : null;
    if (!payload) throw new FlamingoError("UNAUTHENTICATED", "Upload part link is invalid or expired.");
    const target = { assetId: payload.assetId, uploadId: payload.uploadId };
    const part = { partNumber: payload.partNumber, sizeBytes: payload.size };
    const declared = declaredLength(request);
    if ((declared !== null && declared !== payload.size) || !request.body) {
      throw partSizeError(payload.assetId, payload.partNumber, payload.size, declared ?? 0);
    }
    const database = env.DATABASE_DO.getByName(doNames.site(payload.org, payload.db));
    // The owning database hands out where (and under which key) the part goes, while the file awaits this upload.
    const where = await database.assetUploadPart(target, part);
    let stored: { etag: string } | null;
    try {
      // Stored only if exactly the part's size (sending a part again replaces it).
      stored = await assetStore(env).uploadPart(where.ref, where.storageUploadId, payload.partNumber, request.body, payload.size);
    } catch (err) {
      // A failed write stores nothing: the part's length was wrong (the sender's mistake), or
      // storage failed, and the client sends that part again (every accepted part is kept).
      if (err instanceof ObjectBodySizeError) throw partSizeError(payload.assetId, payload.partNumber, payload.size, err.receivedBytes);
      throw storageFailedError(payload.assetId, payload.partNumber, err);
    }
    // Recorded only while the upload is still open (it may have completed or moved meanwhile).
    await database.assetUploadPartStored(target, { ...part, etag: stored?.etag ?? null });
    return new Response(null, { status: 200, headers: { ...corsHeaders, ETag: `"${stored!.etag}"` } });
  }

  // Worker-Signed Multipart Upload Completion and Abort (POST / DELETE /v1/assets/multipart/:token)
  if (url.pathname.startsWith(ASSET_MULTIPART_PATH_PREFIX)) {
    const corsHeaders = uploadCorsHeaders(["POST", "DELETE"]);
    const refused = preflightOrRefuse(request, ["POST", "DELETE"], corsHeaders);
    if (refused) return refused;
    const token = url.pathname.slice(ASSET_MULTIPART_PATH_PREFIX.length);
    const payload = token ? await readAssetMultipartToken(env, token) : null;
    if (!payload) throw new FlamingoError("UNAUTHENTICATED", "Upload link is invalid or expired.");
    const target = { assetId: payload.assetId, uploadId: payload.uploadId };
    const database = env.DATABASE_DO.getByName(doNames.site(payload.org, payload.db));
    const result = request.method === "POST" ? await database.completeAssetUpload(target) : await database.abortAssetUpload(target);
    return Response.json(result, { headers: corsHeaders });
  }

  // Single-Step Binary Proxy Upload (< 1 MiB): the DatabaseDO stores it under its key
  const uploadMatch = ASSET_UPLOAD_PATTERN.exec(url);
  if (uploadMatch && request.method === "POST") {
    const orgId = uploadMatch.pathname.groups.orgId!;
    const databaseId = uploadMatch.pathname.groups.siteId!;
    const { auth } = await resolveSiteViewer(env, request, {
      orgId,
      databaseId,
      sessionId: request.headers.get("X-Flamingo-Session") ?? undefined,
    });
    if (!hasScope(auth, "assets:write")) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "This token lacks the 'assets:write' scope.", {
        details: { requiredScope: "assets:write" },
      });
    }

    const tooLarge = () =>
      new FlamingoError("ASSET_TOO_LARGE", "Proxy upload endpoint is limited to files < 1 MiB.", {
        hint: "Create an upload intent instead (createAssetIntent / assets_upload with sizeBytes), then PUT the file to its uploadUrl.",
      });
    const contentLengthHeader = request.headers.get("Content-Length");
    if (contentLengthHeader && Number(contentLengthHeader) >= MAX_PROXY_ASSET_BYTES) {
      await request.body?.cancel();
      throw tooLarge();
    }
    const bytes = await readBoundedBytes(request.body, MAX_PROXY_ASSET_BYTES);
    if (!bytes) throw tooLarge();

    const staged = await env.DATABASE_DO.getByName(doNames.site(orgId, databaseId)).uploadSmallAsset(auth, {
      filename: url.searchParams.get("filename") || "upload.bin",
      mimeType: request.headers.get("Content-Type") || "application/octet-stream",
      bytes,
    });
    return Response.json(staged, { status: 201 });
  }
  return null;
}

/** CORS headers of a Worker-signed upload URL (browsers upload to it from any origin). */
function uploadCorsHeaders(methods: string[]): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": [...methods, "OPTIONS"].join(", "),
    "Access-Control-Allow-Headers": "Content-Type, Content-Length",
  };
}

/** The answer to a CORS preflight or a method the URL does not take; `null` for a request to serve. */
function preflightOrRefuse(request: Request, methods: string[], corsHeaders: Record<string, string>): Response | null {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (methods.includes(request.method)) return null;
  return new Response("Method not allowed", { status: 405, headers: { ...corsHeaders, Allow: [...methods, "OPTIONS"].join(", ") } });
}

/** The request's `Content-Length` (`null` when absent; `NaN` when malformed, which matches no size). */
function declaredLength(request: Request): number | null {
  const header = request.headers.get("Content-Length");
  return header === null ? null : Number(header);
}
