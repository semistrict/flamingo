import { errorFromResponse, FlamingoError } from "./errors.ts";
import type { AssetIntentResponse, AssetMultipartUpload } from "./types.ts";

/**
 * How a client carries out an upload intent (`AssetIntentResponse`): one `PUT` of the whole file,
 * or a multipart upload through Flamingo. The single implementation behind `@flamingo/client`, the
 * hosted-site shell and the `flamingo` CLI. It needs nothing but `fetch`.
 *
 * A multipart upload sends a bounded number of parts at once, reads each part from the source only
 * when it is sent (a `Blob` is sliced lazily, so a `File` is never read into memory as a whole),
 * retries a part a bounded number of times when its request fails in a way that may pass (a
 * network error, `408`, `429`, `5xx`), and aborts the upload when one cannot be sent.
 */

/** The file's bytes: a `Blob` (e.g. a `File`, read part by part) or bytes in memory. */
export type UploadBody = Blob | Uint8Array;

export interface UploadProgress {
  uploadedBytes: number;
  totalBytes: number;
}

export interface IntentUploadOptions {
  fetch?: typeof globalThis.fetch;
  /** Parts in flight at once (default 4). */
  concurrency?: number;
  /** Attempts per request, the first included (default 3). */
  attempts?: number;
  /** How long to wait before retry `n` (1-based; default 250 ms doubling). */
  retryDelayMs?: (retry: number) => number;
  /** Called as bytes are acknowledged by the server (after each part, or once for a single request). */
  onProgress?: (progress: UploadProgress) => void;
  /** Named in error messages. */
  filename?: string;
}

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_ATTEMPTS = 3;
const defaultRetryDelay = (retry: number) => 250 * 2 ** (retry - 1);

/** Upload `body` as `intent` says. */
export async function uploadIntentBody(intent: AssetIntentResponse, body: UploadBody, options: IntentUploadOptions = {}): Promise<void> {
  const totalBytes = sizeOf(body);
  if (intent.multipart) return uploadParts(intent.multipart, body, totalBytes, options);
  if (!intent.uploadUrl) {
    throw new FlamingoError("ASSET_NOT_UPLOADED", `The upload intent for ${label(options)} has neither an uploadUrl nor a multipart upload.`, {
      details: { assetId: intent.assetId },
      hint: "Create a new upload intent (assets_write({ action: 'upload', sizeBytes, ... })).",
    });
  }
  const fetchFn = options.fetch ?? globalThis.fetch;
  const url = intent.uploadUrl;
  await send(options, `Uploading ${label(options)}`, (signal) =>
    fetchFn(url, { method: "PUT", headers: intent.uploadHeaders, body: body as BodyInit, signal }),
  );
  options.onProgress?.({ uploadedBytes: totalBytes, totalBytes });
}

async function uploadParts(upload: AssetMultipartUpload, body: UploadBody, totalBytes: number, options: IntentUploadOptions): Promise<void> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const declared = upload.parts.reduce((sum, p) => sum + p.sizeBytes, 0);
  if (declared !== totalBytes) {
    throw new FlamingoError("INVALID_QUERY", `The upload intent is for ${declared} bytes, but the file has ${totalBytes}.`, {
      hint: "Create the upload intent with the file's exact sizeBytes.",
    });
  }
  // Stops the parts in flight once one has failed for good.
  const stop = new AbortController();
  let failure: unknown = null;
  let next = 0;
  let uploadedBytes = 0;
  const worker = async () => {
    while (failure === null && next < upload.parts.length) {
      const part = upload.parts[next++]!;
      const start = (part.partNumber - 1) * upload.partSizeBytes;
      try {
        await send(
          options,
          `Uploading part ${part.partNumber} of ${label(options)}`,
          (signal) => fetchFn(part.url, { method: "PUT", headers: part.headers, body: slice(body, start, start + part.sizeBytes), signal }),
          stop.signal,
        );
      } catch (err) {
        failure ??= err;
        stop.abort();
        return;
      }
      uploadedBytes += part.sizeBytes;
      options.onProgress?.({ uploadedBytes, totalBytes });
    }
  };
  const workers = Math.max(1, Math.min(options.concurrency ?? DEFAULT_CONCURRENCY, upload.parts.length));
  await Promise.all(Array.from({ length: workers }, worker));
  if (failure === null) {
    try {
      await complete(upload, options);
      return;
    } catch (err) {
      failure = err;
    }
  }
  // Best effort: an upload left behind is aborted when its intent expires anyway.
  await fetchFn(upload.abort.url, { method: upload.abort.method }).catch(() => undefined);
  throw failure;
}

/**
 * Complete the upload. A retry after a request whose answer was lost may find the upload already
 * completed (`NOT_FOUND`: no longer awaiting it): then the first one succeeded, and committing the
 * file to a record verifies its bytes in any case.
 */
async function complete(upload: AssetMultipartUpload, options: IntentUploadOptions): Promise<void> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  let lostAnswer = false;
  try {
    await send(
      options,
      `Completing the upload of ${label(options)}`,
      (signal) => fetchFn(upload.complete.url, { method: upload.complete.method, signal }),
      undefined,
      () => (lostAnswer = true),
    );
  } catch (err) {
    if (lostAnswer && err instanceof FlamingoError && err.code === "NOT_FOUND") return;
    throw err;
  }
}

/**
 * Send one request, retrying it while it fails in a way that may pass. Throws the server's error
 * (its canonical envelope) or `ASSET_NOT_UPLOADED`.
 */
async function send(
  options: IntentUploadOptions,
  what: string,
  request: (signal: AbortSignal | undefined) => Promise<Response>,
  signal?: AbortSignal,
  onRetry?: () => void,
): Promise<void> {
  const attempts = Math.max(1, options.attempts ?? DEFAULT_ATTEMPTS);
  const delay = options.retryDelayMs ?? defaultRetryDelay;
  for (let attempt = 1; ; attempt++) {
    let error: FlamingoError;
    let retryable: boolean;
    try {
      const res = await request(signal);
      if (res.ok) {
        // Release the connection.
        await res.body?.cancel().catch(() => undefined);
        return;
      }
      retryable = res.status === 408 || res.status === 429 || res.status >= 500;
      error = await errorFromResponse(res);
      if (error.code === "INTERNAL_ERROR" && !retryable) {
        error = new FlamingoError("ASSET_NOT_UPLOADED", `${what} failed: HTTP ${res.status}.`, { status: res.status, retryable: false });
      }
    } catch (err) {
      if (signal?.aborted) throw signal.reason ?? err;
      retryable = true;
      error = new FlamingoError("ASSET_NOT_UPLOADED", `${what} failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    if (!retryable || attempt >= attempts) throw error;
    onRetry?.();
    const ms = delay(attempt);
    if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
    if (signal?.aborted) throw signal.reason ?? error;
  }
}

function sizeOf(body: UploadBody): number {
  return body instanceof Uint8Array ? body.byteLength : body.size;
}

function slice(body: UploadBody, start: number, end: number): BodyInit {
  return (body instanceof Uint8Array ? body.subarray(start, end) : body.slice(start, end)) as BodyInit;
}

function label(options: IntentUploadOptions): string {
  return options.filename ?? "the file";
}
