import { describe, expect, it } from "vitest";
import { uploadIntentBody, type UploadProgress } from "./asset-upload.ts";
import { FlamingoError } from "./errors.ts";
import { createFakeUploadServer } from "./testing/index.ts";

const PART = 1024;
const noDelay = { retryDelayMs: () => 0 };

function file(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 13 + 5) % 256;
  return bytes;
}

const isPart = (n: number) => (r: { method: string; url: string }) => r.method === "PUT" && r.url.endsWith(`/${n}`) && r.url.startsWith("/part/");

describe("uploadIntentBody", () => {
  it("uploads a multipart intent with bounded concurrency, from a Blob read part by part, reporting progress", async () => {
    const server = createFakeUploadServer({ partBytes: PART });
    const bytes = file(10 * PART + 7);
    const intent = server.multipartIntent(bytes.byteLength);
    const sliced: Array<[number, number]> = [];
    // A Blob that records which slices are read: never the whole file.
    class RecordingBlob extends Blob {
      override slice(start?: number, end?: number, contentType?: string): Blob {
        sliced.push([start ?? 0, end ?? this.size]);
        return super.slice(start, end, contentType);
      }
    }
    const progress: UploadProgress[] = [];
    await uploadIntentBody(intent, new RecordingBlob([bytes]), {
      fetch: server.fetch,
      concurrency: 3,
      onProgress: (p) => progress.push(p),
    });
    expect(server.files.get(intent.assetId)).toEqual(bytes);
    expect(server.maxInFlight).toBe(3);
    expect(sliced).toHaveLength(11);
    expect(sliced.every(([start, end]) => end - start <= PART)).toBe(true);
    expect(progress.map((p) => p.uploadedBytes).sort((a, b) => a - b).at(-1)).toBe(bytes.byteLength);
    expect(progress.every((p) => p.totalBytes === bytes.byteLength)).toBe(true);
    expect(server.requests.at(-1)).toBe(`POST /multipart/${intent.assetId}`);
  });

  it("retries a part that fails in a way that may pass, a bounded number of times", async () => {
    const server = createFakeUploadServer({ partBytes: PART });
    const bytes = file(3 * PART);
    const intent = server.multipartIntent(bytes.byteLength);
    server.failNext(isPart(2), () => new Response("busy", { status: 503 }));
    server.failNext(isPart(2), () => new TypeError("connection reset"));
    server.failNext(isPart(3), () => new Response("slow down", { status: 429 }));
    await uploadIntentBody(intent, bytes, { fetch: server.fetch, ...noDelay });
    expect(server.files.get(intent.assetId)).toEqual(bytes);
    expect(server.requests.filter((r) => r.endsWith("/2"))).toHaveLength(3);
    expect(server.aborted.size).toBe(0);
  });

  it("retries a part whose storage failed (the server's retryable error), and never one the server refused for its size", async () => {
    const envelope = (status: number, code: string, reason: string) =>
      Response.json({ error: { code, message: reason, retryable: status >= 500, details: { reason }, hint: "" } }, { status });
    const server = createFakeUploadServer({ partBytes: PART });
    const bytes = file(3 * PART);
    const intent = server.multipartIntent(bytes.byteLength);
    server.failNext(isPart(2), () => envelope(500, "INTERNAL_ERROR", "storage_failed"), 2);
    await uploadIntentBody(intent, bytes, { fetch: server.fetch, ...noDelay });
    expect(server.files.get(intent.assetId)).toEqual(bytes);
    expect(server.aborted.size).toBe(0);

    const refused = createFakeUploadServer({ partBytes: PART });
    const other = refused.multipartIntent(bytes.byteLength);
    refused.failNext(isPart(2), () => envelope(400, "INVALID_QUERY", "part_size_mismatch"));
    await expect(uploadIntentBody(other, bytes, { fetch: refused.fetch, ...noDelay })).rejects.toMatchObject({ code: "INVALID_QUERY" });
    expect(refused.requests.filter((r) => r.endsWith("/2"))).toHaveLength(1);
  });

  it("aborts the upload when a part keeps failing, and throws why", async () => {
    const server = createFakeUploadServer({ partBytes: PART });
    const intent = server.multipartIntent(5 * PART);
    server.failNext(isPart(4), () => new Response("down", { status: 502 }), 3);
    const err = await uploadIntentBody(intent, file(5 * PART), { fetch: server.fetch, attempts: 3, ...noDelay }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FlamingoError);
    expect(server.requests.filter((r) => r.endsWith("/4"))).toHaveLength(3);
    expect(server.aborted).toEqual(new Set([intent.assetId]));
    expect(server.files.has(intent.assetId)).toBe(false);
    expect(server.requests).not.toContain(`POST /multipart/${intent.assetId}`);
  });

  it("does not retry a refusal, and keeps the server's error", async () => {
    const server = createFakeUploadServer({ partBytes: PART });
    const intent = server.multipartIntent(2 * PART);
    server.failNext(isPart(1), () =>
      Response.json(
        { error: { code: "VERSION_CONFLICT", message: "moved", retryable: true, details: { reason: "upload_target_moved" }, hint: "upload again" } },
        { status: 409 },
      ),
    );
    const err = (await uploadIntentBody(intent, file(2 * PART), { fetch: server.fetch, concurrency: 1, ...noDelay }).catch((e: unknown) => e)) as FlamingoError;
    expect(err.code).toBe("VERSION_CONFLICT");
    expect(err.details).toEqual({ reason: "upload_target_moved" });
    expect(server.requests.filter((r) => r.endsWith("/1"))).toHaveLength(1);
    expect(server.aborted).toEqual(new Set([intent.assetId]));
  });

  it("treats a completion retried after a lost answer that finds the upload completed as done", async () => {
    const server = createFakeUploadServer({ partBytes: PART });
    const bytes = file(2 * PART);
    const intent = server.multipartIntent(bytes.byteLength);
    const realFetch = server.fetch;
    let completions = 0;
    // The first completion succeeds on the server, but its answer is lost.
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await realFetch(input, init);
      if ((init?.method ?? "GET") === "POST" && ++completions === 1) throw new TypeError("connection lost");
      return res;
    }) as typeof globalThis.fetch;
    await uploadIntentBody(intent, bytes, { fetch, ...noDelay });
    expect(completions).toBe(2);
    expect(server.files.get(intent.assetId)).toEqual(bytes);
  });

  it("refuses a body of another size than the intent's, and uploads a single-request intent in one PUT", async () => {
    const server = createFakeUploadServer({ partBytes: PART });
    await expect(uploadIntentBody(server.multipartIntent(2 * PART), file(2 * PART - 1), { fetch: server.fetch })).rejects.toMatchObject({
      code: "INVALID_QUERY",
    });
    const single = server.singleIntent(100);
    await uploadIntentBody(single, file(100), { fetch: server.fetch });
    expect(server.files.get(single.assetId)).toEqual(file(100));
    // Every intent describes an upload: one that does not is an error, never a silent success.
    await expect(uploadIntentBody({ assetId: "ast_none", status: "staging" }, file(100), { fetch: server.fetch })).rejects.toMatchObject({
      code: "ASSET_NOT_UPLOADED",
    });
    expect(server.requests.filter((r) => r.includes("ast_none"))).toEqual([]);
  });
});
