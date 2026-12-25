import type { AssetIntentResponse } from "../types.ts";

/**
 * A stand-in for Flamingo's upload endpoints, for testing clients of upload intents
 * (`uploadIntentBody` and the SDK and CLI helpers built on it). It answers an intent's single `PUT`
 * or its multipart part, complete and abort requests the way the Worker does (exact part sizes,
 * a part sent again replaces it, completing needs every part), and can be told to fail requests.
 */
export interface FakeUploadServer {
  /** Handles the upload URLs of the intents it minted (and answers 404 to anything else). */
  fetch: typeof globalThis.fetch;
  /** A multipart intent for a file of `sizeBytes` in parts of `partBytes`. */
  multipartIntent(sizeBytes: number, assetId?: string): AssetIntentResponse;
  /** A single-request intent for a file of `sizeBytes`. */
  singleIntent(sizeBytes: number, assetId?: string): AssetIntentResponse;
  /** Fail the next `times` requests that `match` with `respond()` (a response, or a network error to throw). */
  failNext(match: (request: { method: string; url: string }) => boolean, respond: () => Response | Error, times?: number): void;
  /** The bytes each file ended up with (completed or `PUT`), by asset id. */
  readonly files: Map<string, Uint8Array>;
  /** The asset ids whose upload was aborted. */
  readonly aborted: Set<string>;
  /** Every request received, as `METHOD path`. */
  readonly requests: string[];
  /** The most part requests that were in flight at once. */
  readonly maxInFlight: number;
}

export function createFakeUploadServer(options: { origin?: string; partBytes: number }): FakeUploadServer {
  const origin = options.origin ?? "https://uploads.flamingo.test";
  const uploads = new Map<string, { sizeBytes: number; parts: Map<number, Uint8Array> }>();
  const files = new Map<string, Uint8Array>();
  const aborted = new Set<string>();
  const requests: string[] = [];
  const failures: Array<{ match: (r: { method: string; url: string }) => boolean; respond: () => Response | Error; times: number }> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let nextId = 0;

  const error = (status: number, code: string, message: string, details: Record<string, unknown> = {}) =>
    Response.json({ error: { code, message, retryable: status >= 500, details, hint: "" } }, { status });

  const handle = async (method: string, url: URL, body: Uint8Array): Promise<Response> => {
    const [, kind, assetId, part] = url.pathname.split("/");
    if (kind === "put" && assetId && method === "PUT") {
      files.set(assetId, body);
      return new Response(null, { status: 200 });
    }
    const upload = assetId ? uploads.get(assetId) : undefined;
    if (!upload || !assetId) return error(404, "NOT_FOUND", "This file is not awaiting an upload.");
    if (kind === "part" && method === "PUT") {
      const partNumber = Number(part);
      const expected = Math.min(options.partBytes, upload.sizeBytes - (partNumber - 1) * options.partBytes);
      if (body.byteLength !== expected) {
        return error(400, "INVALID_QUERY", "Wrong part size.", { partNumber, expectedBytes: expected, receivedBytes: body.byteLength, reason: "part_size_mismatch" });
      }
      upload.parts.set(partNumber, body);
      return new Response(null, { status: 200 });
    }
    if (kind === "multipart" && method === "POST") {
      const count = Math.ceil(upload.sizeBytes / options.partBytes);
      const missing = Array.from({ length: count }, (_, i) => i + 1).filter((n) => !upload.parts.has(n));
      if (missing.length > 0) return error(400, "ASSET_NOT_UPLOADED", "Parts missing.", { missingParts: missing, reason: "parts_missing" });
      const bytes = new Uint8Array(upload.sizeBytes);
      for (const [n, p] of upload.parts) bytes.set(p, (n - 1) * options.partBytes);
      files.set(assetId, bytes);
      uploads.delete(assetId);
      return Response.json({ assetId, status: "staging", sizeBytes: upload.sizeBytes });
    }
    if (kind === "multipart" && method === "DELETE") {
      uploads.delete(assetId);
      aborted.add(assetId);
      return Response.json({ assetId, aborted: true });
    }
    return new Response("Method not allowed", { status: 405 });
  };

  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    const method = request.method;
    requests.push(`${method} ${url.pathname}`);
    const isPart = url.pathname.startsWith("/part/");
    if (isPart) maxInFlight = Math.max(maxInFlight, ++inFlight);
    try {
      // Read the body (as the network would) before answering, failures included.
      const body = new Uint8Array(await request.arrayBuffer());
      // Let other requests start meanwhile, as concurrent network requests would.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const failure = failures.find((f) => f.times > 0 && f.match({ method, url: url.pathname }));
      if (failure) {
        failure.times--;
        const answer = failure.respond();
        if (answer instanceof Error) throw answer;
        return answer;
      }
      return await handle(method, url, body);
    } finally {
      if (isPart) inFlight--;
    }
  }) as typeof globalThis.fetch;

  return {
    fetch,
    multipartIntent(sizeBytes, assetId = `ast_${++nextId}`) {
      uploads.set(assetId, { sizeBytes, parts: new Map() });
      const count = Math.ceil(sizeBytes / options.partBytes);
      const url = `${origin}/multipart/${assetId}`;
      return {
        assetId,
        status: "staging",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        multipart: {
          partSizeBytes: options.partBytes,
          parts: Array.from({ length: count }, (_, i) => {
            const size = Math.min(options.partBytes, sizeBytes - i * options.partBytes);
            return { partNumber: i + 1, sizeBytes: size, url: `${origin}/part/${assetId}/${i + 1}`, headers: { "Content-Length": String(size) } };
          }),
          complete: { method: "POST", url },
          abort: { method: "DELETE", url },
        },
      };
    },
    singleIntent(sizeBytes, assetId = `ast_${++nextId}`) {
      return {
        assetId,
        status: "staging",
        uploadUrl: `${origin}/put/${assetId}`,
        uploadHeaders: { "Content-Length": String(sizeBytes) },
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
      };
    },
    failNext(match, respond, times = 1) {
      failures.push({ match, respond, times });
    },
    files,
    aborted,
    requests,
    get maxInFlight() {
      return maxInFlight;
    },
  };
}
