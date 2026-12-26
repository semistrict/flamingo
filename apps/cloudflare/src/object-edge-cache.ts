import type { AssetStore, StoredObjectInfo, StoredObjectRead } from "@flamingo/core";
import type { StoredObjectRef } from "@flamingo/protocol";
import { InFlight } from "./in-flight.ts";
import { evaluatePreconditions, ifRangeMatches } from "./object-response.ts";

/**
 * Colo-wide edge caching (`caches.default`) for immutable R2-backed objects (`$asset` files and
 * R2-backed Git site blobs).
 *
 * Key invariants:
 * - Objects are keyed canonically by immutable `objectKey` on the request's own origin (matching
 *   the active Cloudflare zone so `caches.default` persists hits in production).
 * - Only full `200 OK` responses are stored in `caches.default` (never `206` or `404`), so
 *   Cloudflare's Cache API can natively slice `Range` requests (`206`) across every caller.
 * - Large objects (> {@link INLINE_TEE_MAX_BYTES}) and ranged/HEAD misses never call
 *   `ReadableStream.tee()` or `response.clone()`, avoiding Worker isolate memory / tee buffer
 *   limits on >100 MiB binaries: instead, a single coalesced background `store.get(ref)` streams
 *   straight from R2 into `cache.put()` via `ctx.waitUntil`.
 * - Callers always check the request first: a download's token with its `DatabaseDO`, a site file's
 *   sealed token by itself. The `Cache-Control` clients get is the caller's, and never `public`.
 */

const EDGE_OBJECT_CACHE_PREFIX = "/__flamingo_cache/objects/";

/** Internal edge cache policy for immutable `objectKey` entries (never sent directly to clients). */
export const EDGE_OBJECT_CACHE_CONTROL = "public, max-age=31536000, immutable";

/** Maximum object size eligible for Cloudflare Cache API storage (safely below the 512 MB limit). */
export const EDGE_CACHE_MAX_BYTES = 500 * 1024 * 1024;

/** Maximum object size for single-read `tee()` caching; larger files stream via background fill. */
export const INLINE_TEE_MAX_BYTES = 4 * 1024 * 1024;

const edgeCacheFills = new InFlight<void>();

/** The runtime's default colo edge cache, or `null` when unavailable (e.g. Node emulator). */
export function defaultEdgeCache(): Cache | null {
  if (typeof caches === "undefined" || !("default" in caches)) return null;
  return (caches as unknown as { default?: Cache }).default ?? null;
}

/** Canonical zone-scoped edge cache URL for an immutable stored object key. */
export function objectEdgeCacheUrl(origin: string, objectKey: string): string {
  return `${origin.replace(/\/+$/, "")}${EDGE_OBJECT_CACHE_PREFIX}${encodeURIComponent(objectKey)}`;
}

export interface EdgeObjectReadOptions {
  edgeCache?: Cache | null;
  /** Override the ETag evaluated and returned to callers (e.g. Git blob OID for site files). */
  etagOverride?: string;
}

export interface EdgeObjectPopulateOptions {
  ctx?: ExecutionContext;
  edgeCache?: Cache | null;
  inlineTeeMaxBytes?: number;
  maxCacheBytes?: number;
}

export type ByteRangeParseResult =
  | { offset: number; length: number }
  | "unsatisfiable"
  | "invalid";

/**
 * Parse a single HTTP `Range: bytes=...` header against a known `sizeBytes` (RFC 9110 §14.1.2).
 * Multi-range headers and malformed syntax return `"invalid"` (ignored, serve whole `200`).
 */
export function parseSingleByteRange(rawHeader: string, sizeBytes: number): ByteRangeParseResult {
  const header = rawHeader.trim();
  if (!/^bytes=/i.test(header)) return "invalid";
  const spec = header.slice(6).trim();
  if (!spec || spec.includes(",")) return "invalid";
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return "invalid";
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return "invalid";

  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || sizeBytes <= 0) return "unsatisfiable";
    const length = Math.min(suffix, sizeBytes);
    return { offset: sizeBytes - length, length };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start)) return "invalid";
  if (!rawEnd) {
    if (sizeBytes <= 0 || start >= sizeBytes) return "unsatisfiable";
    return { offset: start, length: sizeBytes - start };
  }

  const end = Number(rawEnd);
  if (!Number.isSafeInteger(end) || end < start) return "invalid";
  if (sizeBytes <= 0 || start >= sizeBytes) return "unsatisfiable";
  const clampedEnd = Math.min(end, sizeBytes - 1);
  return { offset: start, length: clampedEnd - start + 1 };
}

/** Stream only bytes `[offset, offset + length)` from `source` and cancel upstream as soon as done. */
export function sliceReadableStream(
  source: ReadableStream<Uint8Array>,
  offset: number,
  length: number,
): ReadableStream<Uint8Array> {
  if (length <= 0) {
    void source.cancel();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
  }
  const end = offset + length;
  let pos = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  return new ReadableStream<Uint8Array>({
    start() {
      reader = source.getReader();
    },
    async pull(controller) {
      if (!reader) {
        controller.close();
        return;
      }
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        const chunkStart = pos;
        const chunkEnd = pos + value.byteLength;
        pos = chunkEnd;
        if (chunkEnd <= offset) continue;
        const sliceStart = Math.max(0, offset - chunkStart);
        const sliceEnd = Math.min(value.byteLength, end - chunkStart);
        if (sliceEnd > sliceStart) {
          controller.enqueue(value.subarray(sliceStart, sliceEnd));
        }
        if (chunkEnd >= end) {
          const activeReader = reader;
          reader = null;
          void activeReader.cancel().catch(() => {});
          controller.close();
          return;
        }
        if (sliceEnd > sliceStart) return;
      }
    },
    async cancel(reason) {
      const activeReader = reader;
      reader = null;
      if (activeReader) await activeReader.cancel(reason).catch(() => {});
    },
  });
}

function parseContentRangeTotal(contentRange: string | null): number | null {
  if (!contentRange) return null;
  const match = /\/(\d+)$/.exec(contentRange.trim());
  if (!match) return null;
  const total = Number(match[1]);
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

function cachedObjectInfo(cached: Response, etagOverride?: string): StoredObjectInfo | null {
  const httpEtag = etagOverride ?? cached.headers.get("ETag");
  const lastModified = cached.headers.get("Last-Modified");
  if (!httpEtag || !lastModified) return null;
  const uploadedMs = Date.parse(lastModified);
  if (Number.isNaN(uploadedMs)) return null;

  let sizeBytes: number | null = null;
  if (cached.status === 206 || cached.status === 416) {
    sizeBytes = parseContentRangeTotal(cached.headers.get("Content-Range"));
  } else {
    const contentLength = cached.headers.get("Content-Length");
    if (contentLength !== null) {
      const parsed = Number(contentLength);
      if (Number.isSafeInteger(parsed) && parsed >= 0) sizeBytes = parsed;
    }
  }
  if (sizeBytes === null) return null;

  return { httpEtag, uploaded: new Date(uploadedMs), sizeBytes };
}

function applyEdgeCacheHitHeaders(headers: Headers, cached: Response): void {
  headers.set("X-Flamingo-Cache", "HIT");
  const cfStatus = cached.headers.get("CF-Cache-Status");
  if (cfStatus) headers.set("CF-Cache-Status", cfStatus);
  const age = cached.headers.get("Age");
  if (age !== null) headers.set("Age", age);
}

/**
 * Attempt to serve an immutable stored object directly from `caches.default`, honoring full
 * RFC 9110 conditional headers (`If-Match`, `If-Unmodified-Since`, `If-None-Match`,
 * `If-Modified-Since`, `If-Range`), `HEAD`, and `Range` (`206`/`416`).
 *
 * Returns `null` on a cache miss (or if `caches.default` is unavailable).
 */
export async function readEdgeCachedObject(
  objectKey: string,
  request: Request,
  headers: Headers,
  options: EdgeObjectReadOptions = {},
): Promise<Response | null> {
  const cache = options.edgeCache !== undefined ? options.edgeCache : defaultEdgeCache();
  if (!cache) return null;

  const origin = new URL(request.url).origin;
  const cacheUrl = objectEdgeCacheUrl(origin, objectKey);
  const rangeHeader = request.method === "GET" ? request.headers.get("Range") : null;

  let cached: Response | undefined;
  try {
    cached = await cache.match(
      new Request(cacheUrl, {
        method: "GET",
        ...(rangeHeader ? { headers: { Range: rangeHeader } } : {}),
      }),
    );
  } catch {
    return null;
  }
  if (!cached) return null;

  const info = cachedObjectInfo(cached, options.etagOverride);
  if (!info) {
    void cached.body?.cancel();
    return null;
  }

  headers.set("ETag", info.httpEtag);
  headers.set("Last-Modified", info.uploaded.toUTCString());
  headers.set("Accept-Ranges", "bytes");
  applyEdgeCacheHitHeaders(headers, cached);

  const precondition = evaluatePreconditions(request.headers, info);
  if (precondition !== null) {
    void cached.body?.cancel();
    return new Response(null, { status: precondition, headers });
  }

  if (request.method === "HEAD") {
    void cached.body?.cancel();
    headers.set("Content-Length", String(info.sizeBytes));
    return new Response(null, { status: 200, headers });
  }

  if (rangeHeader) {
    if (!ifRangeMatches(request.headers.get("If-Range"), info)) {
      // Stale `If-Range` validator: send the whole object (`200`), still from the edge cache.
      if (cached.status !== 200) {
        void cached.body?.cancel();
        let full: Response | undefined;
        try {
          full = await cache.match(new Request(cacheUrl, { method: "GET" }));
        } catch {
          return null;
        }
        if (!full || full.status !== 200) {
          void full?.body?.cancel();
          return null;
        }
        cached = full;
      }
      headers.set("Content-Length", String(info.sizeBytes));
      return new Response(cached.body, { status: 200, headers });
    }

    if (cached.status === 206) {
      const contentRange = cached.headers.get("Content-Range");
      const contentLength = cached.headers.get("Content-Length");
      if (contentRange) headers.set("Content-Range", contentRange);
      if (contentLength) headers.set("Content-Length", contentLength);
      return new Response(cached.body, { status: 206, headers });
    }

    if (cached.status === 416) {
      void cached.body?.cancel();
      headers.set("Content-Range", `bytes */${info.sizeBytes}`);
      return new Response(null, { status: 416, headers });
    }

    // Cache implementation returned 200 despite Range (e.g. local workerd/Miniflare or empty file):
    // evaluate the byte range cleanly against the cached full stream.
    const parsed = parseSingleByteRange(rangeHeader, info.sizeBytes);
    if (parsed === "unsatisfiable") {
      void cached.body?.cancel();
      headers.set("Content-Range", `bytes */${info.sizeBytes}`);
      return new Response(null, { status: 416, headers });
    }
    if (parsed === "invalid") {
      headers.set("Content-Length", String(info.sizeBytes));
      return new Response(cached.body, { status: 200, headers });
    }
    const { offset, length } = parsed;
    headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${info.sizeBytes}`);
    headers.set("Content-Length", String(length));
    const sliced = cached.body ? sliceReadableStream(cached.body, offset, length) : null;
    return new Response(sliced, { status: 206, headers });
  }

  headers.set("Content-Length", String(info.sizeBytes));
  return new Response(cached.body, { status: 200, headers });
}

function buildCanonicalCacheHeaders(contentType: string, info: StoredObjectInfo): Headers {
  return new Headers({
    "Content-Type": contentType,
    "Content-Length": String(info.sizeBytes),
    ETag: info.httpEtag,
    "Last-Modified": info.uploaded.toUTCString(),
    "Accept-Ranges": "bytes",
    "Cache-Control": EDGE_OBJECT_CACHE_CONTROL,
  });
}

function schedule(ctx: ExecutionContext | undefined, work: Promise<unknown>): void {
  const safe = work.catch(() => {});
  if (ctx) {
    ctx.waitUntil(safe);
  } else {
    void safe;
  }
}

/**
 * Populate `caches.default` on a miss for an immutable stored object.
 *
 * - For small full `200 GET` responses (`<= inlineTeeMaxBytes`), tees the live R2 body and
 *   returns the client branch so R2 is only read once.
 * - For larger objects (`> 4 MiB`, up to `500 MiB`) or ranged/HEAD/conditional requests, returns
 *   the original stream untouched (zero tee buffer / OOM risk) and schedules a single coalesced
 *   background `store.get(ref)` -> `cache.put()` via `ctx.waitUntil`.
 */
export function populateEdgeCachedObject(input: {
  store: AssetStore;
  ref: StoredObjectRef;
  request: Request;
  read: StoredObjectRead;
  contentType: string;
  isFullGetBody: boolean;
  options?: EdgeObjectPopulateOptions;
}): { body: ReadableStream | null; cacheStatus: "MISS" | "BYPASS" } {
  const { store, ref, request, read, contentType, isFullGetBody, options } = input;
  const cache = options?.edgeCache !== undefined ? options.edgeCache : defaultEdgeCache();
  const maxCacheBytes = options?.maxCacheBytes ?? EDGE_CACHE_MAX_BYTES;
  const inlineTeeMaxBytes = options?.inlineTeeMaxBytes ?? INLINE_TEE_MAX_BYTES;

  if (!cache || read.sizeBytes > maxCacheBytes) {
    return { body: read.body, cacheStatus: "BYPASS" };
  }

  const origin = new URL(request.url).origin;
  const cacheUrl = objectEdgeCacheUrl(origin, ref.objectKey);
  const putKey = new Request(cacheUrl, { method: "GET" });
  const cacheHeaders = buildCanonicalCacheHeaders(contentType, read);

  if (isFullGetBody && read.body && read.sizeBytes <= inlineTeeMaxBytes) {
    const [clientBody, cacheBody] = read.body.tee();
    schedule(
      options?.ctx,
      cache.put(putKey, new Response(cacheBody, { status: 200, headers: cacheHeaders })),
    );
    return { body: clientBody, cacheStatus: "MISS" };
  }

  if (isFullGetBody && read.sizeBytes === 0) {
    schedule(
      options?.ctx,
      cache.put(putKey, new Response(new Uint8Array(0), { status: 200, headers: cacheHeaders })),
    );
    return { body: read.body, cacheStatus: "MISS" };
  }

  // Large object (> 4 MiB) or ranged/HEAD/conditional miss: stream full object directly from R2
  // into the Cache API in the background, coalesced across concurrent requests in this isolate.
  schedule(
    options?.ctx,
    edgeCacheFills.run(cacheUrl, async () => {
      const full = await store.get(ref);
      if (!full) return;
      if (full.sizeBytes > maxCacheBytes) {
        void full.body?.cancel();
        return;
      }
      const fullHeaders = buildCanonicalCacheHeaders(contentType, full);
      await cache.put(putKey, new Response(full.body ?? new Uint8Array(0), { status: 200, headers: fullHeaders }));
    }),
  );

  return { body: read.body, cacheStatus: "MISS" };
}
