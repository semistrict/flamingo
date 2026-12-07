import { env } from "cloudflare:test";
import { afterEach, beforeEach } from "vitest";

/**
 * Customer-supplied keys (SSE-C) and unsatisfiable ranges for the local R2 simulator, which accepts
 * `ssecKey` and ignores it: objects are stored and returned in plaintext whatever key is passed, or
 * none.
 *
 * This emulation enforces the contract of the R2 Workers API reference on every R2 binding of the
 * test isolate (the Worker's and the Durable Objects', which share the `R2Bucket` prototype):
 *
 * - `get()` of a key that does not exist resolves to `null`, whatever key is passed (the object is
 *   looked up before any key is checked);
 * - an object written with a key can only be read with that exact key, and an object written
 *   without one cannot be read with a key;
 * - `get()` with a range R2 cannot satisfy (one starting at or beyond the object's size, e.g.
 *   `bytes=0-` on an empty object) throws an error whose message ends with `(10039)`, unless a
 *   precondition (`onlyIf`) failed first;
 * - `head()`, which takes no key, refuses an object written with one (real R2's behaviour here is
 *   not documented, so Flamingo must not depend on it).
 * - a multipart upload created with a key needs that exact key on every `uploadPart()` (one created
 *   without a key refuses a part sent with one), as the R2 SSE-C guide says; `complete()` and
 *   `abort()` take none (the binding has no option for one). The completed object is then stored
 *   under the upload's key like any other write.
 *
 * It also records every multipart upload's fate (`uploads`: open, completed or aborted) and every
 * part sent (`parts`), since the binding cannot list uploads or parts.
 *
 * What it cannot prove: that real R2 encrypts anything (the simulator stores the bytes in
 * plaintext), the exact text of R2's SSE-C errors (undocumented: tests match only that a read
 * fails), whether R2 checks preconditions before or after the range (assumed before, as HTTP
 * does), and how R2 treats a suffix range on an empty object (assumed unsatisfiable, its start
 * being at the object's size). For multipart uploads: that real R2 encrypts the parts it holds
 * before completion, that `complete()` really needs no key (the binding offers none; the S3 API
 * example sends one), that aborting deletes every part already stored, and what real R2 does with
 * a part still streaming in when its upload is aborted (the simulator refuses a part for an upload
 * that is no longer in progress). It tests Flamingo's use of the binding, not R2.
 */

const toHex = (key: ArrayBuffer | string | undefined): string | null => {
  if (key === undefined) return null;
  if (typeof key === "string") return key.toLowerCase();
  return [...new Uint8Array(key)].map((b) => b.toString(16).padStart(2, "0")).join("");
};

/**
 * Where a requested range starts (R2 reads the whole object, from 0, for a missing, malformed or
 * multi-range `Range` header).
 */
function rangeStart(range: R2Range | Headers, size: number): number | null {
  if (range instanceof Headers) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.get("Range")?.trim() ?? "");
    if (!match || (match[1] === "" && match[2] === "")) return null;
    if (match[1] !== "") return Number(match[1]);
    return size - Math.min(Number(match[2]), size);
  }
  if ("suffix" in range && range.suffix !== undefined) return size - Math.min(range.suffix, size);
  return "offset" in range && range.offset !== undefined ? range.offset : 0;
}

export const fakeSsec = {
  /** The key (hex) each object was last written with. */
  keys: new Map<string, string>(),
  /** Every write: the object and the key (hex) it was written with, or `null`. */
  writes: [] as Array<{ objectKey: string; key: string | null }>,
  /** Every head() call (on an object written with a key, it fails). */
  heads: [] as string[],
  /** Every multipart upload by its id: its object, the key (hex) it was created with, and its fate. */
  uploads: new Map<string, { objectKey: string; key: string | null; state: "open" | "completed" | "aborted" }>(),
  /** Every part sent to a multipart upload (and accepted by the simulator), with the key (hex) it was sent with. */
  parts: [] as Array<{ uploadId: string; partNumber: number; key: string | null }>,

  install(): () => void {
    const proto = Object.getPrototypeOf(env.ASSETS_BUCKET) as R2Bucket;
    const original = {
      get: proto.get,
      head: proto.head,
      put: proto.put,
      delete: proto.delete,
      createMultipartUpload: proto.createMultipartUpload,
      resumeMultipartUpload: proto.resumeMultipartUpload,
    };
    const keys = this.keys;
    const writes = this.writes;
    const heads = this.heads;
    const uploads = this.uploads;
    const parts = this.parts;

    const check = (objectKey: string, provided: string | null) => {
      const stored = keys.get(objectKey) ?? null;
      if (stored !== null && provided === null) {
        throw new Error(`get: The object '${objectKey}' is encrypted with a customer-supplied key; the request did not provide it.`);
      }
      if (stored !== null && provided !== stored) {
        throw new Error(`get: The customer-supplied key does not match the one '${objectKey}' was stored with.`);
      }
      if (stored === null && provided !== null) {
        throw new Error(`get: The encryption parameters are not applicable to '${objectKey}'.`);
      }
    };
    const withoutKey = <T extends { ssecKey?: ArrayBuffer | string }>(options: T | undefined): T | undefined => {
      if (!options) return options;
      const { ssecKey: _ssecKey, ...rest } = options;
      return rest as T;
    };

    proto.get = async function (this: R2Bucket, key: string, options?: R2GetOptions) {
      // R2 looks the object up first: a missing object is `null`, with or without a key.
      const found = await original.head.call(this, key);
      if (!found) return null;
      check(key, toHex(options?.ssecKey));
      const unkeyed = withoutKey(options);
      const start = unkeyed?.range ? rangeStart(unkeyed.range, found.size) : null;
      if (unkeyed && start !== null && start >= found.size) {
        const { range: _range, ...rest } = unkeyed;
        const whole = await original.get.call(this, key, rest);
        // A failed precondition answers first (the object, without a body).
        if (whole && !("body" in whole && whole.body)) return whole;
        if (whole && "body" in whole) await whole.body.cancel();
        throw new Error(`get: The requested range is not satisfiable (10039)`);
      }
      return original.get.call(this, key, unkeyed) as Promise<R2ObjectBody | null>;
    } as R2Bucket["get"];
    proto.head = function (this: R2Bucket, key: string) {
      heads.push(key);
      if (keys.has(key)) return Promise.reject(new Error(`head: '${key}' is encrypted with a customer-supplied key.`));
      return original.head.call(this, key);
    };
    proto.put = async function (this: R2Bucket, key: string, value: Parameters<R2Bucket["put"]>[1], options?: R2PutOptions) {
      const hex = toHex(options?.ssecKey);
      const stored = await original.put.call(this, key, value, withoutKey(options));
      // A precondition failed: nothing was stored.
      if (stored === null) return stored;
      if (hex === null) keys.delete(key);
      else keys.set(key, hex);
      writes.push({ objectKey: key, key: hex });
      return stored;
    } as R2Bucket["put"];
    proto.delete = async function (this: R2Bucket, objectKeys: string | string[]) {
      await original.delete.call(this, objectKeys);
      for (const key of Array.isArray(objectKeys) ? objectKeys : [objectKeys]) keys.delete(key);
    };
    /** The upload, enforcing its key on every part and recording what happens to it. */
    const keyed = (upload: R2MultipartUpload): R2MultipartUpload => ({
      key: upload.key,
      uploadId: upload.uploadId,
      async uploadPart(partNumber, value, options) {
        const known = uploads.get(upload.uploadId);
        const provided = toHex(options?.ssecKey);
        if (known && known.key !== null && provided === null) {
          throw new Error(`uploadPart: The upload of '${upload.key}' was created with a customer-supplied key; the request did not provide it.`);
        }
        if (known && known.key !== provided) {
          throw new Error(`uploadPart: The customer-supplied key does not match the one the upload of '${upload.key}' was created with.`);
        }
        const part = await upload.uploadPart(partNumber, value, withoutKey(options));
        parts.push({ uploadId: upload.uploadId, partNumber, key: provided });
        return part;
      },
      async complete(uploaded) {
        const stored = await upload.complete(uploaded);
        const known = uploads.get(upload.uploadId);
        if (known) known.state = "completed";
        const hex = known?.key ?? null;
        if (hex === null) keys.delete(upload.key);
        else keys.set(upload.key, hex);
        writes.push({ objectKey: upload.key, key: hex });
        return stored;
      },
      async abort() {
        await upload.abort();
        const known = uploads.get(upload.uploadId);
        if (known && known.state === "open") known.state = "aborted";
      },
    });
    proto.createMultipartUpload = async function (this: R2Bucket, key: string, options?: R2MultipartOptions) {
      const upload = await original.createMultipartUpload.call(this, key, withoutKey(options));
      uploads.set(upload.uploadId, { objectKey: key, key: toHex(options?.ssecKey), state: "open" });
      return keyed(upload);
    };
    proto.resumeMultipartUpload = function (this: R2Bucket, key: string, uploadId: string) {
      return keyed(original.resumeMultipartUpload.call(this, key, uploadId));
    };
    return () => Object.assign(proto, original);
  },
};

/** Enforce customer-supplied keys in every test of the file (fresh state per test). */
export function useFakeSsec() {
  let restore: () => void = () => undefined;
  beforeEach(() => {
    fakeSsec.keys.clear();
    fakeSsec.writes.length = 0;
    fakeSsec.heads.length = 0;
    fakeSsec.uploads.clear();
    fakeSsec.parts.length = 0;
    restore = fakeSsec.install();
  });
  afterEach(() => restore());
}
