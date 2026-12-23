import { runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  RESTORE_WINDOW_MS,
  type AssetIntentResponse,
  type AuthContext,
  type RecordEnvelope,
  type StoredObjectRef,
} from "@flamingo/protocol";
import type { AssetStore, StoredObjectRead } from "@flamingo/core";
import { serveStoredObject } from "../src/object-response.ts";
import { parseSingleByteRange } from "../src/object-edge-cache.ts";
import { mintSandboxToken } from "../src/sites/sandbox-token.ts";
import { env } from "./env.ts";
import { ORIGIN, setupOrg, type DbStub } from "./encryption-helpers.ts";
import { deployTestSiteDo } from "./git-site-helper.ts";

const enc = new TextEncoder();
const absolute = (url: string) => (url.startsWith("/") ? `${ORIGIN}${url}` : url);

async function intentUpload(
  dbStub: DbStub,
  owner: AuthContext,
  filename: string,
  mimeType: string,
  body: Uint8Array<ArrayBuffer>,
): Promise<string> {
  const intent = (await dbStub.createAssetIntent(owner, {
    filename,
    mimeType,
    sizeBytes: body.byteLength,
  })) as AssetIntentResponse;
  const put = await SELF.fetch(absolute(intent.uploadUrl!), {
    method: "PUT",
    headers: intent.uploadHeaders,
    body,
  });
  expect(put.status).toBe(200);
  return intent.assetId;
}

async function downloadUrl(dbStub: DbStub, owner: AuthContext, path: string, field = "file"): Promise<string> {
  const rec = (await dbStub.getRecord(owner, path)) as unknown as RecordEnvelope;
  return absolute((rec.data[field] as { url: string }).url);
}

/** Count `env.ASSETS_BUCKET.get` calls during `fn`. */
async function countR2Gets<T>(fn: () => Promise<T>): Promise<{ result: T; r2Gets: number }> {
  const proto = Object.getPrototypeOf(env.ASSETS_BUCKET) as R2Bucket;
  const origGet = proto.get;
  let r2Gets = 0;
  proto.get = function (this: R2Bucket, ...args: Parameters<R2Bucket["get"]>) {
    r2Gets += 1;
    return origGet.apply(this, args);
  };
  try {
    const result = await fn();
    return { result, r2Gets };
  } finally {
    proto.get = origGet;
  }
}

/** In-memory Cache implementation that simulates Cloudflare's `CF-Cache-Status: HIT` and native `Range` slicing. */
function createSimulatedEdgeCache(): {
  cache: Cache;
  puts: number;
  matches: number;
} {
  const entries = new Map<string, { bytes: Uint8Array; headers: Headers }>();
  const state = {
    puts: 0,
    matches: 0,
    cache: {
      async put(req: RequestInfo | URL, res: Response): Promise<void> {
        state.puts += 1;
        const url = typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url;
        const bytes = new Uint8Array(await res.arrayBuffer());
        entries.set(url, { bytes, headers: new Headers(res.headers) });
      },
      async match(req: RequestInfo | URL): Promise<Response | undefined> {
        state.matches += 1;
        const request = req instanceof Request ? req : new Request(req);
        const entry = entries.get(request.url);
        if (!entry) return undefined;
        const headers = new Headers(entry.headers);
        headers.set("CF-Cache-Status", "HIT");
        headers.set("Age", "12");
        const rangeHeader = request.headers.get("Range");
        if (rangeHeader) {
          const parsed = parseSingleByteRange(rangeHeader, entry.bytes.byteLength);
          if (parsed === "unsatisfiable") {
            headers.set("Content-Range", `bytes */${entry.bytes.byteLength}`);
            headers.delete("Content-Length");
            return new Response(null, { status: 416, headers });
          }
          if (parsed !== "invalid") {
            const slice = entry.bytes.slice(parsed.offset, parsed.offset + parsed.length);
            headers.set("Content-Range", `bytes ${parsed.offset}-${parsed.offset + parsed.length - 1}/${entry.bytes.byteLength}`);
            headers.set("Content-Length", String(slice.byteLength));
            return new Response(slice, { status: 206, headers });
          }
        }
        return new Response(entry.bytes.slice(), { status: 200, headers });
      },
      async delete(req: RequestInfo | URL): Promise<boolean> {
        const url = typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url;
        return entries.delete(url);
      },
    } as unknown as Cache,
  };
  return state;
}

function createFakeStore(bytes: Uint8Array): { store: AssetStore; gets: number } {
  const uploaded = new Date("2026-12-23T20:00:00.000Z");
  const state = {
    gets: 0,
    store: {
      async head() {
        return { sizeBytes: bytes.byteLength, httpEtag: '"etag-v1"', uploaded };
      },
      async get(_ref: StoredObjectRef, options?: { range?: Headers }): Promise<StoredObjectRead | null> {
        state.gets += 1;
        const rangeHeader = options?.range?.get("Range") ?? null;
        if (rangeHeader) {
          const parsed = parseSingleByteRange(rangeHeader, bytes.byteLength);
          if (parsed === "unsatisfiable") {
            return { sizeBytes: bytes.byteLength, httpEtag: '"etag-v1"', uploaded, body: null, range: null };
          }
          if (parsed !== "invalid") {
            const slice = bytes.slice(parsed.offset, parsed.offset + parsed.length);
            return {
              sizeBytes: bytes.byteLength,
              httpEtag: '"etag-v1"',
              uploaded,
              body: new Response(slice).body,
              range: parsed,
            };
          }
        }
        return {
          sizeBytes: bytes.byteLength,
          httpEtag: '"etag-v1"',
          uploaded,
          body: new Response(bytes.slice()).body,
          range: null,
        };
      },
    } as unknown as AssetStore,
  };
  return state;
}

function createWaitUntilCtx(): { ctx: ExecutionContext; flush(): Promise<void> } {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext,
    async flush() {
      while (pending.length > 0) {
        const batch = pending.splice(0, pending.length);
        await Promise.all(batch);
      }
    },
  };
}

describe("serveStoredObject edge cache behavior", () => {
  it("serves Range/206, If-Range, 304, 412, 416, and HEAD from edge cache with CF-Cache-Status: HIT and zero origin reads", async () => {
    const payload = enc.encode("0123456789abcdef");
    const fakeStore = createFakeStore(payload);
    const edge = createSimulatedEdgeCache();
    const { ctx, flush } = createWaitUntilCtx();
    const ref: StoredObjectRef = { objectKey: "orgs/org_1/sites/site_1/assets/ast_1.dk_1", encryption: null };

    // 1. Cold GET -> MISS, single R2 read, inline tee populates cache.
    const missRes = await serveStoredObject(
      fakeStore.store,
      ref,
      new Request("https://flamingo.semistrict.com/v1/assets/get/tok1"),
      new Headers({ "Content-Type": "application/octet-stream", "Cache-Control": "private, no-cache" }),
      { ctx, edgeCache: edge.cache },
    );
    expect(missRes?.status).toBe(200);
    expect(missRes?.headers.get("X-Flamingo-Cache")).toBe("MISS");
    expect(await missRes!.text()).toBe("0123456789abcdef");
    await flush();
    expect(fakeStore.gets).toBe(1);
    expect(edge.puts).toBe(1);

    // 2. Different signed URL token for the exact same objectKey -> HIT with 0 origin reads.
    const hitRes = await serveStoredObject(
      fakeStore.store,
      ref,
      new Request("https://flamingo.semistrict.com/v1/assets/get/tok2"),
      new Headers({ "Content-Type": "application/octet-stream", "Cache-Control": "private, no-cache" }),
      { ctx, edgeCache: edge.cache },
    );
    expect(hitRes?.status).toBe(200);
    expect(hitRes?.headers.get("X-Flamingo-Cache")).toBe("HIT");
    expect(hitRes?.headers.get("CF-Cache-Status")).toBe("HIT");
    expect(hitRes?.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(await hitRes!.text()).toBe("0123456789abcdef");

    // 3. Range 206 HIT.
    const rangeRes = await serveStoredObject(
      fakeStore.store,
      ref,
      new Request("https://flamingo.semistrict.com/v1/assets/get/tok3", { headers: { Range: "bytes=4-7" } }),
      new Headers({ "Content-Type": "application/octet-stream" }),
      { ctx, edgeCache: edge.cache },
    );
    expect(rangeRes?.status).toBe(206);
    expect(rangeRes?.headers.get("Content-Range")).toBe("bytes 4-7/16");
    expect(rangeRes?.headers.get("Content-Length")).toBe("4");
    expect(rangeRes?.headers.get("X-Flamingo-Cache")).toBe("HIT");
    expect(rangeRes?.headers.get("CF-Cache-Status")).toBe("HIT");
    expect(await rangeRes!.text()).toBe("4567");

    // 4. Stale If-Range -> 200 whole object from cache (still HIT).
    const staleIfRange = await serveStoredObject(
      fakeStore.store,
      ref,
      new Request("https://flamingo.semistrict.com/v1/assets/get/tok4", {
        headers: { Range: "bytes=4-7", "If-Range": '"stale"' },
      }),
      new Headers({ "Content-Type": "application/octet-stream" }),
      { ctx, edgeCache: edge.cache },
    );
    expect(staleIfRange?.status).toBe(200);
    expect(staleIfRange?.headers.get("X-Flamingo-Cache")).toBe("HIT");
    expect(await staleIfRange!.text()).toBe("0123456789abcdef");

    // 5. Unsatisfiable range -> 416 HIT.
    const beyond = await serveStoredObject(
      fakeStore.store,
      ref,
      new Request("https://flamingo.semistrict.com/v1/assets/get/tok5", { headers: { Range: "bytes=32-" } }),
      new Headers({ "Content-Type": "application/octet-stream" }),
      { ctx, edgeCache: edge.cache },
    );
    expect(beyond?.status).toBe(416);
    expect(beyond?.headers.get("Content-Range")).toBe("bytes */16");
    expect(beyond?.headers.get("X-Flamingo-Cache")).toBe("HIT");

    // 6. Conditional 304 & 412 & HEAD -> all HIT.
    const notMod = await serveStoredObject(
      fakeStore.store,
      ref,
      new Request("https://flamingo.semistrict.com/v1/assets/get/tok6", { headers: { "If-None-Match": '"etag-v1"' } }),
      new Headers({ "Content-Type": "application/octet-stream" }),
      { ctx, edgeCache: edge.cache },
    );
    expect(notMod?.status).toBe(304);
    expect(notMod?.headers.get("X-Flamingo-Cache")).toBe("HIT");

    const precondFail = await serveStoredObject(
      fakeStore.store,
      ref,
      new Request("https://flamingo.semistrict.com/v1/assets/get/tok7", { headers: { "If-Match": '"wrong"' } }),
      new Headers({ "Content-Type": "application/octet-stream" }),
      { ctx, edgeCache: edge.cache },
    );
    expect(precondFail?.status).toBe(412);
    expect(precondFail?.headers.get("X-Flamingo-Cache")).toBe("HIT");

    const head = await serveStoredObject(
      fakeStore.store,
      ref,
      new Request("https://flamingo.semistrict.com/v1/assets/get/tok8", { method: "HEAD" }),
      new Headers({ "Content-Type": "application/octet-stream" }),
      { ctx, edgeCache: edge.cache },
    );
    expect(head?.status).toBe(200);
    expect(head?.headers.get("Content-Length")).toBe("16");
    expect(head?.headers.get("X-Flamingo-Cache")).toBe("HIT");
    expect(await head!.text()).toBe("");

    // Origin was NEVER touched again after the very first miss!
    expect(fakeStore.gets).toBe(1);
  });

  it("populates large files (> inlineTeeMaxBytes) via a single coalesced background fill without teeing, and bypasses files above maxCacheBytes", async () => {
    const payload = new Uint8Array(64 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
    const fakeStore = createFakeStore(payload);
    const edge = createSimulatedEdgeCache();
    const { ctx, flush } = createWaitUntilCtx();
    const ref: StoredObjectRef = { objectKey: "orgs/org_1/sites/site_1/assets/ast_big.dk_1", encryption: null };

    // Simulate 3 concurrent Range reads on a cold >inlineTeeMaxBytes image.
    const [r1, r2, r3] = await Promise.all([
      serveStoredObject(
        fakeStore.store,
        ref,
        new Request("https://flamingo.semistrict.com/v1/assets/get/big1", {
          headers: { Range: "bytes=0-1023" },
        }),
        new Headers({ "Content-Type": "application/octet-stream" }),
        { ctx, edgeCache: edge.cache, inlineTeeMaxBytes: 1024 },
      ),
      serveStoredObject(
        fakeStore.store,
        ref,
        new Request("https://flamingo.semistrict.com/v1/assets/get/big2", {
          headers: { Range: "bytes=1024-2047" },
        }),
        new Headers({ "Content-Type": "application/octet-stream" }),
        { ctx, edgeCache: edge.cache, inlineTeeMaxBytes: 1024 },
      ),
      serveStoredObject(
        fakeStore.store,
        ref,
        new Request("https://flamingo.semistrict.com/v1/assets/get/big3", {
          headers: { Range: "bytes=2048-3071" },
        }),
        new Headers({ "Content-Type": "application/octet-stream" }),
        { ctx, edgeCache: edge.cache, inlineTeeMaxBytes: 1024 },
      ),
    ]);
    expect([r1?.status, r2?.status, r3?.status]).toEqual([206, 206, 206]);
    expect((await r1!.arrayBuffer()).byteLength).toBe(1024);
    expect((await r2!.arrayBuffer()).byteLength).toBe(1024);
    expect((await r3!.arrayBuffer()).byteLength).toBe(1024);
    await flush();

    // 3 ranged client reads + exactly 1 coalesced background fill = 4 origin reads, 1 cache put.
    expect(fakeStore.gets).toBe(4);
    expect(edge.puts).toBe(1);

    // Next Range read hits the edge cache with 0 origin reads.
    const warm = await serveStoredObject(
      fakeStore.store,
      ref,
      new Request("https://flamingo.semistrict.com/v1/assets/get/big4", {
        headers: { Range: "bytes=4096-8191" },
      }),
      new Headers({ "Content-Type": "application/octet-stream" }),
      { ctx, edgeCache: edge.cache, inlineTeeMaxBytes: 1024 },
    );
    expect(warm?.status).toBe(206);
    expect(warm?.headers.get("X-Flamingo-Cache")).toBe("HIT");
    expect((await warm!.arrayBuffer()).byteLength).toBe(4096);
    expect(fakeStore.gets).toBe(4);

    // Oversized object (> maxCacheBytes) returns BYPASS and does not call cache.put.
    const bypassRef: StoredObjectRef = { objectKey: "orgs/org_1/sites/site_1/assets/ast_huge.dk_1", encryption: null };
    const bypass = await serveStoredObject(
      fakeStore.store,
      bypassRef,
      new Request("https://flamingo.semistrict.com/v1/assets/get/huge"),
      new Headers({ "Content-Type": "application/octet-stream" }),
      { ctx, edgeCache: edge.cache, maxCacheBytes: 1024 },
    );
    expect(bypass?.status).toBe(200);
    expect(bypass?.headers.get("X-Flamingo-Cache")).toBe("BYPASS");
    await bypass!.arrayBuffer();
    await flush();
    expect(edge.puts).toBe(1);
  });
});

describe("Worker-signed assets and sandbox Git assets edge caching", () => {
  it("shares edge cache hits across distinct /v1/assets/get/:token URLs, supports CORS preflight for Range, and enforces auth/deletion", async () => {
    const org = await setupOrg("edge-signed");
    const { dbStub } = await org.createDatabase("edge-signed");
    const assetId = await intentUpload(dbStub, org.owner, "block.img", "application/octet-stream", enc.encode("ABCDEFGHIJKLMNOP"));
    await dbStub.createRecord(org.owner, "images", { file: { $asset: assetId } }, { id: "img1" });

    // Mint two distinct signed download URLs for the same asset.
    const url1 = await downloadUrl(dbStub, org.owner, "images/img1", "file");
    const url2 = await downloadUrl(dbStub, org.owner, "images/img1", "file");
    expect(url1).not.toBe(url2);

    // CORS preflight for cross-origin Range requests.
    const preflight = await SELF.fetch(url1, {
      method: "OPTIONS",
      headers: {
        Origin: "https://example.com",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "range, if-range",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("Range");
    expect(preflight.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");

    // First download -> MISS (reads R2 once and populates caches.default).
    const first = await countR2Gets(async () => {
      const res = await SELF.fetch(url1);
      return { status: res.status, text: await res.text(), headers: res.headers };
    });
    expect(first.result.status).toBe(200);
    expect(first.result.text).toBe("ABCDEFGHIJKLMNOP");
    expect(first.result.headers.get("X-Flamingo-Cache")).toBe("MISS");
    expect(first.result.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(first.result.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
    expect(first.result.headers.get("Access-Control-Expose-Headers")).toContain("Content-Range");
    expect(first.result.headers.get("Access-Control-Expose-Headers")).toContain("Accept-Ranges");
    expect(first.r2Gets).toBe(1);

    // Second download via DIFFERENT signed token -> HIT with 0 R2 reads!
    const second = await countR2Gets(async () => {
      const res = await SELF.fetch(url2);
      return { status: res.status, text: await res.text(), headers: res.headers };
    });
    expect(second.result.status).toBe(200);
    expect(second.result.text).toBe("ABCDEFGHIJKLMNOP");
    expect(second.result.headers.get("X-Flamingo-Cache")).toBe("HIT");
    expect(second.result.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(second.r2Gets).toBe(0);

    // Range request via second token -> 206 HIT with 0 R2 reads!
    const ranged = await countR2Gets(async () => {
      const res = await SELF.fetch(url2, { headers: { Range: "bytes=3-6" } });
      return { status: res.status, text: await res.text(), headers: res.headers };
    });
    expect(ranged.result.status).toBe(206);
    expect(ranged.result.text).toBe("DEFG");
    expect(ranged.result.headers.get("Content-Range")).toBe("bytes 3-6/16");
    expect(ranged.result.headers.get("X-Flamingo-Cache")).toBe("HIT");
    expect(ranged.r2Gets).toBe(0);

    // Invalid token -> 401 (never served from cache).
    const invalid = await SELF.fetch(`${ORIGIN}/v1/assets/get/not-a-valid-token`);
    expect(invalid.status).toBe(401);

    // Deleting record + GC removes _assets row -> DatabaseDO.assetObject rejects 404 even though bytes were cached.
    await dbStub.deleteRecord(org.owner, "images/img1");
    await runInDurableObject(dbStub, (instance) =>
      (instance as unknown as { runAssetGc(now: number): Promise<{ deletedAssets: number }> }).runAssetGc(
        Date.now() + RESTORE_WINDOW_MS + 60_000,
      ),
    );
    const afterGc = await SELF.fetch(url2);
    expect(afterGc.status).toBe(404);
  });

  it("caches large R2-backed Git site assets in /sandbox/:token/:route across GET and Range reads", async () => {
    const org = await setupOrg("edge-sandbox");
    const { databaseId, dbStub } = await org.createDatabase("edge-sandbox");
    const bigPayload = "WASM-BINARY-PAYLOAD-".repeat(4000); // > 64 KiB -> stored in encrypted R2
    await deployTestSiteDo(dbStub, org.owner, {
      "index.html": "<!doctype html><title>app</title><p>hi</p>",
      "runtime.bin": bigPayload,
    });
    const token = await mintSandboxToken(env, org.owner, databaseId);

    const first = await countR2Gets(async () => {
      const res = await SELF.fetch(`${ORIGIN}/sandbox/${token}/runtime.bin`);
      return { status: res.status, text: await res.text(), headers: res.headers };
    });
    expect(first.result.status).toBe(200);
    expect(first.result.text).toBe(bigPayload);
    expect(first.result.headers.get("X-Flamingo-Cache")).toBe("MISS");
    expect(first.r2Gets).toBe(1);

    const second = await countR2Gets(async () => {
      const res = await SELF.fetch(`${ORIGIN}/sandbox/${token}/runtime.bin`, {
        headers: { Range: "bytes=0-19" },
      });
      return { status: res.status, text: await res.text(), headers: res.headers };
    });
    expect(second.result.status).toBe(206);
    expect(second.result.text).toBe("WASM-BINARY-PAYLOAD-");
    expect(second.result.headers.get("X-Flamingo-Cache")).toBe("HIT");
    expect(second.result.headers.get("ETag")).toBe(first.result.headers.get("ETag"));
    expect(second.r2Gets).toBe(0);
  });
});
