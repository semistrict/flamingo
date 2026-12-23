import type { AssetStore, StoredObjectInfo, StoredObjectRead } from "@flamingo/core";
import type { StoredObjectRef } from "@flamingo/protocol";
import { populateEdgeCachedObject, readEdgeCachedObject } from "./object-edge-cache.ts";

export interface ServeStoredObjectOptions {
  ctx?: ExecutionContext;
  edgeCache?: Cache | null;
  /** Override the ETag evaluated and sent to callers (e.g. Git blob OID for sandboxed site files). */
  etagOverride?: string;
  inlineTeeMaxBytes?: number;
  maxCacheBytes?: number;
}

/**
 * Serve a stored object for a `GET` or `HEAD` request, the same for every object, whatever key it
 * is stored under, with its `ETag` and `Last-Modified`. Returns `null` when the object does not
 * exist.
 *
 * Uses Cloudflare's colo edge cache (`caches.default`, keyed canonically by immutable `objectKey`)
 * so repeated reads, Range slices, and concurrent callers avoid R2 origin reads and egress once
 * warm. Authorization and key readiness are always enforced by the caller before invoking this
 * helper.
 *
 * Conditional headers are evaluated here, in the order HTTP prescribes (RFC 9110 §13.2.2), from
 * the object's metadata:
 *
 * 1. `If-Match` (else `If-Unmodified-Since`) failing: `412 Precondition Failed`;
 * 2. `If-None-Match` (else `If-Modified-Since`) failing: `304 Not Modified`;
 * 3. one `Range` (`GET` only): `206 Partial Content`, or `416 Range Not Satisfiable` with
 *    `Content-Range: bytes *\/<size>` when it starts at or beyond the object's end. With
 *    `If-Range` (§13.1.5), only while its validator still matches the object (an entity tag
 *    compared strongly, or a date equal to its `Last-Modified`): otherwise the `Range` is ignored
 *    and the whole object is sent (`200`), never part of content the client did not ask about.
 */
export async function serveStoredObject(
  store: AssetStore,
  ref: StoredObjectRef,
  request: Request,
  headers: Headers,
  options: ServeStoredObjectOptions = {},
): Promise<Response | null> {
  const cached = await readEdgeCachedObject(ref.objectKey, request, new Headers(headers), {
    edgeCache: options.edgeCache,
    etagOverride: options.etagOverride,
  });
  if (cached) return cached;

  const ranged = request.method === "GET" && request.headers.has("Range");
  let read = await store.get(ref, ranged ? { range: request.headers } : {});
  if (read && ranged) {
    const effective = options.etagOverride ? { ...read, httpEtag: options.etagOverride } : read;
    if (!ifRangeMatches(request.headers.get("If-Range"), effective)) {
      // The validator is stale: the object as a whole (its metadata is only known from a read).
      void read.body?.cancel();
      read = await store.get(ref);
    }
  }
  if (!read) return null;

  const effectiveRead = options.etagOverride ? { ...read, httpEtag: options.etagOverride } : read;
  return storedObjectResponse(store, ref, effectiveRead, request, headers, options);
}

/** Whether an `If-Range` validator (absent: no condition) still names the object. */
export function ifRangeMatches(validator: string | null, object: StoredObjectInfo): boolean {
  if (validator === null) return true;
  const value = validator.trim();
  if (value.startsWith('"') || value.startsWith("W/")) return !value.startsWith("W/") && !object.httpEtag.startsWith("W/") && value === object.httpEtag;
  const date = httpDate(value);
  return date !== null && date === wholeSeconds(object.uploaded);
}

function storedObjectResponse(
  store: AssetStore,
  ref: StoredObjectRef,
  read: StoredObjectRead,
  request: Request,
  headers: Headers,
  options: ServeStoredObjectOptions,
): Response {
  headers.set("ETag", read.httpEtag);
  headers.set("Last-Modified", read.uploaded.toUTCString());
  headers.set("Accept-Ranges", "bytes");
  const precondition = evaluatePreconditions(request.headers, read);
  const isFullGetBody = precondition === null && request.method === "GET" && !read.range && Boolean(read.body);

  const { body: clientBody, cacheStatus } = populateEdgeCachedObject({
    store,
    ref,
    request,
    read,
    contentType: headers.get("Content-Type") || "application/octet-stream",
    isFullGetBody,
    options,
  });
  headers.set("X-Flamingo-Cache", cacheStatus);

  if (precondition !== null || request.method === "HEAD" || !clientBody) void clientBody?.cancel();
  if (precondition !== null) return new Response(null, { status: precondition, headers });
  if (!clientBody) {
    headers.set("Content-Range", `bytes */${read.sizeBytes}`);
    return new Response(null, { status: 416, headers });
  }
  const body = request.method === "HEAD" ? null : clientBody;
  if (read.range) {
    const { offset, length } = read.range;
    headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${read.sizeBytes}`);
    headers.set("Content-Length", String(length));
    return new Response(body, { status: 206, headers });
  }
  headers.set("Content-Length", String(read.sizeBytes));
  return new Response(body, { status: 200, headers });
}

/** `412` or `304` when a conditional header fails for the object, `null` when the request proceeds. */
export function evaluatePreconditions(request: Headers, object: StoredObjectInfo): 304 | 412 | null {
  const ifMatch = request.get("If-Match");
  if (ifMatch !== null) {
    if (!etagListMatches(ifMatch, object.httpEtag, "strong")) return 412;
  } else {
    const since = httpDate(request.get("If-Unmodified-Since"));
    if (since !== null && wholeSeconds(object.uploaded) > since) return 412;
  }
  const ifNoneMatch = request.get("If-None-Match");
  if (ifNoneMatch !== null) {
    if (etagListMatches(ifNoneMatch, object.httpEtag, "weak")) return 304;
  } else {
    const since = httpDate(request.get("If-Modified-Since"));
    if (since !== null && wholeSeconds(object.uploaded) <= since) return 304;
  }
  return null;
}

/** Whether an `If-Match` / `If-None-Match` list names the entity tag (`*` names any). */
function etagListMatches(list: string, etag: string, comparison: "strong" | "weak"): boolean {
  if (list.trim() === "*") return true;
  const opaque = (tag: string) => (tag.startsWith("W/") ? tag.slice(2) : tag);
  if (comparison === "strong" && etag.startsWith("W/")) return false;
  return list
    .split(",")
    .map((tag) => tag.trim())
    .some((tag) => (comparison === "strong" ? !tag.startsWith("W/") && tag === etag : opaque(tag) === opaque(etag)));
}

/** An HTTP date in milliseconds (whole seconds), or `null` when absent or invalid (then ignored). */
function httpDate(value: string | null): number | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function wholeSeconds(date: Date): number {
  return Math.floor(date.getTime() / 1000) * 1000;
}
