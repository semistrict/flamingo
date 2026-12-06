import { FlamingoError, type KeyProviderId } from "@flamingo/protocol";
import { utf8Bytes } from "./encoding.ts";

/**
 * The key hierarchy. Every database has random 256-bit data keys (one current, older ones kept
 * for what they sealed); a {@link KeyProvider} wraps each for storage. Nothing is encrypted with a
 * data key directly: each purpose derives its own subkey (HKDF-SHA256), bound to the database and
 * key id, so a key or ciphertext moved to another database or purpose is useless there.
 */

/** What a subkey encrypts. `secrets` is used today; the others are reserved for record bodies, index values and assets. */
export const KEY_PURPOSES = ["secrets", "records", "index", "assets"] as const;
export type KeyPurpose = (typeof KEY_PURPOSES)[number];

export const DATA_KEY_BYTES = 32;

/** What a wrapped data key is bound to: unwrapping it under any other context fails. */
export interface KeyBindingContext {
  orgId: string;
  databaseId: string;
  keyId: string;
}

/**
 * The binding context as key/value pairs: the AAD of platform wrapping (canonical JSON) and the
 * KMS encryption context (which shows up in the customer's audit trail, so the names are readable).
 */
export function keyEncryptionContext(ctx: KeyBindingContext): Record<string, string> {
  return { "flamingo:org": ctx.orgId, "flamingo:database": ctx.databaseId, "flamingo:key": ctx.keyId };
}

function contextAad(ctx: KeyBindingContext): Uint8Array<ArrayBuffer> {
  const entries = Object.entries(keyEncryptionContext(ctx)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return utf8Bytes(JSON.stringify(entries));
}

/** Wraps and unwraps data keys. Implementations must bind the wrapped bytes to the context. */
export interface KeyProvider {
  readonly provider: KeyProviderId;
  /** The provider's key (a KMS key ARN), or `null` for the platform key. Never secret. */
  readonly keyRef: string | null;
  wrap(dataKey: Uint8Array, ctx: KeyBindingContext): Promise<Uint8Array>;
  unwrap(wrapped: Uint8Array, ctx: KeyBindingContext): Promise<Uint8Array>;
}

/** A fresh random data key. */
export function generateDataKey(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(new ArrayBuffer(DATA_KEY_BYTES)));
}

/** The error a provider raises when its key refuses Flamingo (not retryable). */
export function keyAccessDenied(provider: KeyProviderId, keyRef: string | null, message: string): FlamingoError {
  return new FlamingoError("ENCRYPTION_KEY_ACCESS_DENIED", message, { details: { provider, keyRef } });
}

/** The error a provider raises when its key cannot be reached right now (retryable). */
export function keyUnavailable(provider: KeyProviderId, keyRef: string | null, message: string): FlamingoError {
  return new FlamingoError("ENCRYPTION_KEY_UNAVAILABLE", message, { details: { provider, keyRef } });
}

const AES_GCM_IV_BYTES = 12;

/**
 * The default provider: AES-256-GCM under a key-encryption key derived per organization from
 * the deployment's master secret (`SECRETS_KEY`), with the binding context as AAD.
 */
export class PlatformKeyProvider implements KeyProvider {
  readonly provider = "platform" as const;
  readonly keyRef = null;
  readonly #orgId: string;
  readonly #kek: Promise<CryptoKey>;

  constructor(masterSecret: string, orgId: string) {
    this.#orgId = orgId;
    this.#kek = crypto.subtle
      .importKey("raw", utf8Bytes(masterSecret), "HKDF", false, ["deriveKey"])
      .then((ikm) =>
        crypto.subtle.deriveKey(
          { name: "HKDF", hash: "SHA-256", salt: utf8Bytes("flamingo-kek-v1"), info: utf8Bytes(`org:${orgId}`) },
          ikm,
          { name: "AES-GCM", length: 256 },
          false,
          ["encrypt", "decrypt"],
        ),
      );
  }

  async wrap(dataKey: Uint8Array, ctx: KeyBindingContext): Promise<Uint8Array> {
    this.#assertOrg(ctx);
    const iv = crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES));
    const ct = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: contextAad(ctx) }, await this.#kek, copy(dataKey)),
    );
    const out = new Uint8Array(iv.length + ct.length);
    out.set(iv);
    out.set(ct, iv.length);
    return out;
  }

  async unwrap(wrapped: Uint8Array, ctx: KeyBindingContext): Promise<Uint8Array> {
    this.#assertOrg(ctx);
    try {
      const pt = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: copy(wrapped.subarray(0, AES_GCM_IV_BYTES)), additionalData: contextAad(ctx) },
        await this.#kek,
        copy(wrapped.subarray(AES_GCM_IV_BYTES)),
      );
      return new Uint8Array(pt);
    } catch (cause) {
      // Wrong context, tampered bytes, or a rotated master secret: never retryable.
      throw new FlamingoError("INTERNAL_ERROR", `The data key '${ctx.keyId}' could not be unwrapped with the platform key.`, {
        retryable: false,
        details: { provider: this.provider, keyRef: this.keyRef },
        cause,
      });
    }
  }

  #assertOrg(ctx: KeyBindingContext): void {
    if (ctx.orgId !== this.#orgId) {
      throw new FlamingoError("INTERNAL_ERROR", "A platform key provider only wraps keys of its own organization.", {
        retryable: false,
      });
    }
  }
}

/**
 * One unwrapped data key, as its per-purpose subkeys (the data key itself is not kept). Raw bytes
 * are available synchronously for code running inside synchronous storage transactions
 * (`node:crypto`); Web Crypto keys for async code.
 */
export class DataKey {
  readonly #subkeys: ReadonlyMap<KeyPurpose, Uint8Array<ArrayBuffer>>;
  readonly #cryptoKeys = new Map<KeyPurpose, Promise<CryptoKey>>();

  readonly keyId: string;

  private constructor(keyId: string, subkeys: ReadonlyMap<KeyPurpose, Uint8Array<ArrayBuffer>>) {
    this.keyId = keyId;
    this.#subkeys = subkeys;
  }

  /** Derive every purpose's subkey from a data key bound to `ctx`. */
  static async derive(dataKey: Uint8Array, ctx: KeyBindingContext): Promise<DataKey> {
    if (dataKey.byteLength !== DATA_KEY_BYTES) {
      throw new FlamingoError("INTERNAL_ERROR", `Data key '${ctx.keyId}' has the wrong length.`, { retryable: false });
    }
    const ikm = await crypto.subtle.importKey("raw", copy(dataKey), "HKDF", false, ["deriveBits"]);
    const subkeys = new Map<KeyPurpose, Uint8Array<ArrayBuffer>>();
    await Promise.all(
      KEY_PURPOSES.map(async (purpose) => {
        const bits = await crypto.subtle.deriveBits(
          {
            name: "HKDF",
            hash: "SHA-256",
            salt: utf8Bytes("flamingo-data-key-v1"),
            info: utf8Bytes([purpose, ctx.orgId, ctx.databaseId, ctx.keyId].join("\u0000")),
          },
          ikm,
          DATA_KEY_BYTES * 8,
        );
        subkeys.set(purpose, new Uint8Array(bits));
      }),
    );
    return new DataKey(ctx.keyId, subkeys);
  }

  /** The raw 256-bit subkey for `purpose` (a copy: callers may not change the key). */
  subkeyBytes(purpose: KeyPurpose): Uint8Array<ArrayBuffer> {
    return copy(this.#subkeys.get(purpose)!);
  }

  /** The subkey for `purpose` as a non-extractable AES-256-GCM Web Crypto key. */
  cryptoKey(purpose: KeyPurpose): Promise<CryptoKey> {
    let key = this.#cryptoKeys.get(purpose);
    if (!key) {
      key = crypto.subtle.importKey("raw", this.#subkeys.get(purpose)!, { name: "AES-GCM", length: 256 }, false, [
        "encrypt",
        "decrypt",
      ]);
      this.#cryptoKeys.set(purpose, key);
    }
    return key;
  }
}

/** A copy backed by its own `ArrayBuffer` (what Web Crypto's types ask for). */
function copy(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}
