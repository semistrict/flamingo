import { env } from "cloudflare:test";
import { afterEach, beforeEach } from "vitest";

/**
 * Customer-supplied keys (SSE-C) for the local R2 simulator, which accepts `ssecKey` and ignores
 * it: objects are stored and returned in plaintext whatever key is passed, or none.
 *
 * This emulation enforces the contract on every R2 binding of the test isolate (the Worker's and
 * the Durable Objects', which share the `R2Bucket` prototype): an object written with a key can
 * only be read with that exact key, and an object written without one cannot be read with a key.
 * `head()`, which takes no key, refuses an object written with one (real R2's behaviour here is
 * not documented, so Flamingo must not depend on it). It tests Flamingo's use of the binding, not
 * R2's encryption: the simulator still stores the bytes in plaintext.
 */

const toHex = (key: ArrayBuffer | string | undefined): string | null => {
  if (key === undefined) return null;
  if (typeof key === "string") return key.toLowerCase();
  return [...new Uint8Array(key)].map((b) => b.toString(16).padStart(2, "0")).join("");
};

export const fakeSsec = {
  /** The key (hex) each object was last written with. */
  keys: new Map<string, string>(),
  /** Every write: the object and the key (hex) it was written with, or `null`. */
  writes: [] as Array<{ objectKey: string; key: string | null }>,
  /** Every head() call (on an object written with a key, it fails). */
  heads: [] as string[],

  install(): () => void {
    const proto = Object.getPrototypeOf(env.ASSETS_BUCKET) as R2Bucket;
    const original = { get: proto.get, head: proto.head, put: proto.put, delete: proto.delete };
    const keys = this.keys;
    const writes = this.writes;
    const heads = this.heads;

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

    proto.get = function (this: R2Bucket, key: string, options?: R2GetOptions) {
      check(key, toHex(options?.ssecKey));
      return original.get.call(this, key, withoutKey(options)) as Promise<R2ObjectBody | null>;
    } as R2Bucket["get"];
    proto.head = function (this: R2Bucket, key: string) {
      heads.push(key);
      if (keys.has(key)) return Promise.reject(new Error(`head: '${key}' is encrypted with a customer-supplied key.`));
      return original.head.call(this, key);
    };
    proto.put = async function (this: R2Bucket, key: string, value: Parameters<R2Bucket["put"]>[1], options?: R2PutOptions) {
      const hex = toHex(options?.ssecKey);
      const stored = await original.put.call(this, key, value, withoutKey(options));
      if (hex === null) keys.delete(key);
      else keys.set(key, hex);
      writes.push({ objectKey: key, key: hex });
      return stored;
    } as R2Bucket["put"];
    proto.delete = async function (this: R2Bucket, objectKeys: string | string[]) {
      await original.delete.call(this, objectKeys);
      for (const key of Array.isArray(objectKeys) ? objectKeys : [objectKeys]) keys.delete(key);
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
    restore = fakeSsec.install();
  });
  afterEach(() => restore());
}
