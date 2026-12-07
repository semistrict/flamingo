import { AssetPresigner, ObjectBodySizeError, type AssetStore, type StoredObjectInfo, type StoredObjectRead } from "@flamingo/core";
import type { StoredObjectRef } from "@flamingo/protocol";
import type { Env } from "./env.ts";

/**
 * The asset store over the `ASSETS_BUCKET` R2 binding: the only code that touches the bucket for
 * objects a database owns. An object with `encryption` is stored with a customer-supplied key
 * (R2 SSE-C, `ssecKey`): R2 encrypts it with that key, keeps only the key's MD5, and cannot return
 * its contents without the key.
 *
 * R2's `head()` takes no customer key, so the metadata of an encrypted object is read with a keyed
 * `get()` whose body is discarded.
 *
 * Extension bundles (content-addressed code shared by installations, `extensions/...`) are not
 * database content and are read and written by `extensions.ts` directly.
 */
export class R2AssetStore implements AssetStore {
  readonly #bucket: R2Bucket;
  readonly #presigner: AssetPresigner | null;

  constructor(bucket: R2Bucket, presigner: AssetPresigner | null) {
    this.#bucket = bucket;
    this.#presigner = presigner;
  }

  async head(ref: StoredObjectRef): Promise<StoredObjectInfo | null> {
    if (!ref.encryption) {
      const obj = await this.#bucket.head(ref.objectKey);
      return obj ? info(obj) : null;
    }
    const obj = await this.#bucket.get(ref.objectKey, { ssecKey: keyBuffer(ref) });
    if (!obj) return null;
    await obj.body.cancel();
    return info(obj);
  }

  async get(ref: StoredObjectRef, options: { range?: Headers } = {}): Promise<StoredObjectRead | null> {
    const key = ssec(ref);
    let obj: R2ObjectBody | null;
    try {
      obj = await this.#bucket.get(ref.objectKey, { ...(options.range?.has("Range") ? { range: options.range } : {}), ...key });
    } catch (err) {
      if (!isUnsatisfiableRange(err)) throw err;
      // The range starts at or beyond the object's end: its metadata, and nothing to send.
      const object = await this.head(ref);
      return object ? { ...object, body: null, range: null } : null;
    }
    if (!obj) return null;
    return { ...info(obj), body: obj.body, range: byteRange(obj) };
  }

  async put(
    ref: StoredObjectRef,
    body: ReadableStream | ArrayBuffer | Uint8Array | string,
    options: { contentType: string; sizeBytes?: number },
  ): Promise<StoredObjectInfo> {
    return info((await this.#write(ref, body, options, {}))!);
  }

  async create(
    ref: StoredObjectRef,
    body: ReadableStream | ArrayBuffer | Uint8Array | string,
    options: { contentType: string; sizeBytes?: number },
  ): Promise<StoredObjectInfo | null> {
    const stored = await this.#write(ref, body, options, { onlyIf: new Headers({ "If-None-Match": "*" }) });
    return stored ? info(stored) : null;
  }

  /** Write the object; `null` when a precondition in `conditions` failed (nothing stored, the body discarded). */
  #write(
    ref: StoredObjectRef,
    body: ReadableStream | ArrayBuffer | Uint8Array | string,
    options: { contentType: string; sizeBytes?: number },
    conditions: Pick<R2PutOptions, "onlyIf">,
  ): Promise<R2Object | null> {
    const put = (value: ReadableStream | ArrayBuffer | Uint8Array | string) =>
      this.#bucket.put(ref.objectKey, value, {
        ...conditions,
        httpMetadata: { contentType: options.contentType },
        ...ssec(ref),
      });
    if (!(body instanceof ReadableStream)) return put(body);
    if (options.sizeBytes === undefined) throw new TypeError("Storing a stream needs its sizeBytes.");
    return withFixedLength(body, options.sizeBytes, put);
  }

  async delete(objectKeys: string[]): Promise<void> {
    if (objectKeys.length > 0) await this.#bucket.delete(objectKeys);
  }

  async presignPut(
    ref: StoredObjectRef,
    params: { contentType: string; contentLength: number; expiresInSeconds?: number },
  ): Promise<{ url: string; headers: Record<string, string>; expiresAt: string } | null> {
    if (!this.#presigner || ref.encryption) return null;
    return this.#presigner.presignPut({ objectKey: ref.objectKey, ...params });
  }

  async presignGet(ref: StoredObjectRef, params: { expiresInSeconds?: number } = {}): Promise<{ url: string; expiresAt: string } | null> {
    if (!this.#presigner || ref.encryption) return null;
    return this.#presigner.presignGet({ objectKey: ref.objectKey, ...params });
  }

  async createMultipartUpload(ref: StoredObjectRef, options: { contentType: string }): Promise<string> {
    const upload = await this.#bucket.createMultipartUpload(ref.objectKey, {
      httpMetadata: { contentType: options.contentType },
      ...ssec(ref),
    });
    return upload.uploadId;
  }

  async uploadPart(
    ref: StoredObjectRef,
    uploadId: string,
    partNumber: number,
    body: ReadableStream | Uint8Array,
    sizeBytes: number,
  ): Promise<{ etag: string } | null> {
    const upload = this.#bucket.resumeMultipartUpload(ref.objectKey, uploadId);
    // R2 needs every part's key (the one the upload was created with).
    const send = (value: ReadableStream | Uint8Array) => upload.uploadPart(partNumber, value, ssec(ref));
    if (body instanceof Uint8Array && body.byteLength !== sizeBytes) throw new ObjectBodySizeError(sizeBytes, body.byteLength);
    try {
      const part = body instanceof ReadableStream ? await withFixedLength(body, sizeBytes, send) : await send(body);
      return { etag: part.etag };
    } catch (err) {
      if (isNoSuchUpload(err)) return null;
      throw err;
    }
  }

  async completeMultipartUpload(
    ref: StoredObjectRef,
    uploadId: string,
    parts: Array<{ partNumber: number; etag: string }>,
  ): Promise<StoredObjectInfo | null> {
    try {
      // R2 takes no key here: the upload was created with it.
      return info(await this.#bucket.resumeMultipartUpload(ref.objectKey, uploadId).complete(parts));
    } catch (err) {
      if (isNoSuchUpload(err)) return null;
      throw err;
    }
  }

  async abortMultipartUpload(objectKey: string, uploadId: string): Promise<void> {
    try {
      await this.#bucket.resumeMultipartUpload(objectKey, uploadId).abort();
    } catch (err) {
      if (!isNoSuchUpload(err)) throw err;
    }
  }
}

/** The deployment's asset store (direct presigning when R2 S3 credentials are configured). */
export function assetStore(env: Env): R2AssetStore {
  const presigner =
    env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY
      ? new AssetPresigner({
          endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
          bucket: env.R2_BUCKET_NAME ?? "flamingo-assets",
          accessKeyId: env.R2_ACCESS_KEY_ID,
          secretAccessKey: env.R2_SECRET_ACCESS_KEY,
        })
      : null;
  return new R2AssetStore(env.ASSETS_BUCKET, presigner);
}

function info(obj: R2Object): StoredObjectInfo {
  return { sizeBytes: obj.size, httpEtag: obj.httpEtag, uploaded: obj.uploaded };
}

/**
 * Write a stream of exactly `sizeBytes` through `write` (R2 needs a stream's length up front). A
 * stream of another length fails the write with {@link ObjectBodySizeError}: its bytes are counted
 * on the way, and the stream is failed as soon as it runs past the size or ends short of it, before
 * storage sees a wrong length. Any other failure is storage's, thrown as it came. `write`
 * resolving to `null` (a precondition failed, nothing stored) drops the rest of the body.
 */
async function withFixedLength<T>(
  body: ReadableStream,
  sizeBytes: number,
  write: (fixed: ReadableStream) => Promise<T>,
): Promise<T> {
  let mismatch: ObjectBodySizeError | null = null;
  let received = 0;
  const counted = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > sizeBytes) controller.error((mismatch = new ObjectBodySizeError(sizeBytes, received)));
        else controller.enqueue(chunk);
      },
      flush(controller) {
        if (received < sizeBytes) controller.error((mismatch = new ObjectBodySizeError(sizeBytes, received)));
      },
    }),
  );
  const fixed = new FixedLengthStream(sizeBytes);
  const stop = new AbortController();
  const piped = counted.pipeTo(fixed.writable, { signal: stop.signal });
  // Handled here too, so a failing pipe is never unhandled while the write is awaited.
  piped.catch(() => undefined);
  let written: T;
  try {
    written = await write(fixed.readable);
  } catch (err) {
    stop.abort();
    throw mismatch ?? err;
  }
  if (written === null) {
    // Refused before reading it all: drop the rest of the body.
    stop.abort();
    return written;
  }
  try {
    await piped;
  } catch (err) {
    throw mismatch ?? err;
  }
  return written;
}

/** The binding's options for an object's customer key (none for an object stored without one). */
function ssec(ref: StoredObjectRef): { ssecKey?: ArrayBuffer } {
  return ref.encryption ? { ssecKey: keyBuffer(ref) } : {};
}

/** R2's error for a multipart upload that does not exist (completed or aborted): its message ends with `(10024)`. */
function isNoSuchUpload(err: unknown): boolean {
  return err instanceof Error && /\(10024\)\s*$/.test(err.message);
}

/** R2's error for a range it cannot satisfy: its message ends with `(10039)`. */
function isUnsatisfiableRange(err: unknown): boolean {
  return err instanceof Error && /\(10039\)\s*$/.test(err.message);
}

/** The customer key as R2 takes it (an `ArrayBuffer` of exactly its 32 bytes). */
function keyBuffer(ref: StoredObjectRef): ArrayBuffer {
  const key = ref.encryption!.key;
  return key.buffer.slice(key.byteOffset, key.byteOffset + key.byteLength) as ArrayBuffer;
}

/** The byte range R2 returned (`null` when it returned the whole object). */
function byteRange(obj: R2Object): { offset: number; length: number } | null {
  const r = obj.range as { offset?: number; length?: number; suffix?: number } | undefined;
  if (!r) return null;
  // The binding returns every field, absent ones `undefined`.
  if (typeof r.suffix === "number") return { offset: obj.size - r.suffix, length: r.suffix };
  const offset = r.offset ?? 0;
  const length = r.length ?? obj.size - offset;
  if (offset === 0 && length === obj.size) return null;
  return { offset, length };
}
