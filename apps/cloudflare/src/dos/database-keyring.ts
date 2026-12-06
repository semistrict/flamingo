import { createId, FlamingoError, toFlamingoError, type KeyProviderId } from "@flamingo/protocol";
import {
  DataKey,
  decryptSecret,
  deriveSecretsKey,
  encryptSecret,
  type EncryptedSecret,
  type KeyPurpose,
} from "@flamingo/core";
import type { GeneratedDataKey, UnwrappedDataKey, WrappedDataKey } from "./org-encryption.ts";

/**
 * A database's data keys (`_keys`), wrapped by its organization's key provider. The keyring
 * creates the first key on demand, keeps unwrapped keys in memory, and unwraps them again through
 * the organization after {@link KEY_REVALIDATE_MS}: revoking Flamingo's access to a customer key
 * takes effect within that window, and a database in use moves to its organization's new provider
 * within it too (the organization returns the key rewrapped).
 *
 * Usage: `await keyring.ensureReady()` (async: may call the provider), then use the keys it
 * returns, or the synchronous accessors from inside a storage transaction. Getting a key ready
 * revalidates it once less than {@link KEY_REVALIDATE_MARGIN_MS} of its window is left, so work
 * that starts after it has at least that long before the synchronous accessors refuse the key.
 */

export const KEY_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _keys (
    key_id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    key_ref TEXT,
    wrapped TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    rewrapped_at TEXT
  );
`;

/** How long an unwrapped key is used before it is unwrapped (access confirmed) again. */
export const KEY_REVALIDATE_MS = 5 * 60_000;

/**
 * Getting a key ready revalidates it once less than this much of its window is left: an entry
 * that starts on a ready key always has this long before the key lapses.
 */
export const KEY_REVALIDATE_MARGIN_MS = 60_000;

/**
 * The key id of values sealed before data keys existed: they were encrypted with a key derived
 * directly from `SECRETS_KEY` (`deriveSecretsKey`). Never used for new values; existing ones are
 * re-sealed under the current data key (`LegacySecrets`) and readable meanwhile.
 */
export const LEGACY_KEY_ID = "legacy";

/** A sealed string and the data key it was sealed with. */
export interface SealedValue extends EncryptedSecret {
  keyId: string;
}

/** Encrypt `plaintext` with `key`'s `purpose` subkey, bound to `aad`. */
export async function sealWithKey(key: DataKey, purpose: KeyPurpose, aad: string, plaintext: string): Promise<SealedValue> {
  return { keyId: key.keyId, ...(await encryptSecret(await key.cryptoKey(purpose), aad, plaintext)) };
}

export interface KeyScope {
  orgId: string;
  databaseId: string;
}

/** What the keyring needs from its organization (`OrgDO` over Workers RPC). */
export interface OrgKeyAccess {
  generateDataKey(input: { databaseId: string; keyId: string }): Promise<GeneratedDataKey>;
  unwrapDataKey(input: { databaseId: string; keyId: string; wrapped: WrappedDataKey }): Promise<UnwrappedDataKey>;
}

export interface Clock {
  now(): number;
}

type KeyRow = {
  key_id: string;
  provider: KeyProviderId;
  key_ref: string | null;
  wrapped: string;
  state: "current" | "retired";
};

interface LoadedKey {
  key: DataKey;
  /** Until when the key may be used without confirming access again. */
  validUntil: number;
  /** The provider that wrapped it (what a key error names). */
  provider: KeyProviderId;
  keyRef: string | null;
}

export class DatabaseKeyring {
  /** Time source for revalidation (replaceable in tests). */
  clock: Clock = { now: () => Date.now() };
  readonly #sql: SqlStorage;
  readonly #transactionSync: <T>(fn: () => T) => T;
  readonly #org: (scope: KeyScope) => OrgKeyAccess;
  readonly #scope: () => KeyScope;
  readonly #masterSecret: string | undefined;
  readonly #onKeyStoredSync: (provider: KeyProviderId) => void;
  readonly #loaded = new Map<string, LoadedKey>();
  readonly #loading = new Map<string, Promise<DataKey>>();
  /** Why the last attempt to confirm access to a key failed (cleared when one succeeds). */
  readonly #failures = new Map<string, FlamingoError>();
  #creating: Promise<DataKey> | null = null;
  #legacy: Promise<CryptoKey> | null = null;

  constructor(deps: {
    sql: SqlStorage;
    transactionSync<T>(fn: () => T): T;
    org(scope: KeyScope): OrgKeyAccess;
    /** The database's org and id (from its metadata). */
    scope(): KeyScope;
    /** `SECRETS_KEY`, for values sealed with the {@link LEGACY_KEY_ID} key. */
    masterSecret: string | undefined;
    /**
     * Called inside the transaction that stores a data key wrapped by `provider`: when the key is
     * created, and each time it is rewrapped by another provider.
     */
    onKeyStoredSync?(provider: KeyProviderId): void;
  }) {
    this.#sql = deps.sql;
    this.#transactionSync = deps.transactionSync;
    this.#org = deps.org;
    this.#scope = deps.scope;
    this.#masterSecret = deps.masterSecret;
    this.#onKeyStoredSync = deps.onKeyStoredSync ?? (() => undefined);
  }

  /* ----------------------------- Async: getting keys ready ----------------------------- */

  /**
   * Make the current data key (created on first use) and the keys `keyIds` usable — unwrapping or
   * revalidating them with the provider as needed — and return the current one. Pass `scope` when
   * the database's metadata is not stored yet (while it is initialized).
   */
  async ensureReady(options: { keyIds?: Iterable<string>; scope?: KeyScope } = {}): Promise<DataKey> {
    const scope = options.scope ?? this.#scope();
    const [current] = await Promise.all([
      this.#currentKey(scope),
      ...[...(options.keyIds ?? [])].filter((id) => id !== LEGACY_KEY_ID).map((id) => this.#key(id, scope)),
    ]);
    return current;
  }

  /**
   * Make every data key of the database usable (the current one created on first use), or `null`
   * when they all already are: what an entry does before synchronous work that may read values
   * sealed under any of them.
   */
  prepareAll(): Promise<void> | null {
    const rows = this.#sql.exec<{ key_id: string; state: string }>("SELECT key_id, state FROM _keys").toArray();
    const ready = rows.some((r) => r.state === "current") && rows.every((r) => this.#freshSync(r.key_id));
    if (ready) return null;
    return this.ensureReady({ keyIds: rows.map((r) => r.key_id) }).then(() => undefined);
  }

  /** One data key by id (unwrapped or revalidated as needed). */
  key(keyId: string): Promise<DataKey> {
    return this.#key(keyId, this.#scope());
  }

  async #currentKey(scope: KeyScope): Promise<DataKey> {
    const row = this.#currentRowSync();
    if (row) return this.#key(row.key_id, scope);
    this.#creating ??= this.#create(scope).finally(() => (this.#creating = null));
    return this.#creating;
  }

  /** Create the database's first data key: generated and wrapped by the organization, then stored. */
  async #create(scope: KeyScope): Promise<DataKey> {
    const keyId = createId("dataKey");
    const generated = await this.#org(scope).generateDataKey({ databaseId: scope.databaseId, keyId });
    const key = await DataKey.derive(generated.dataKey, { ...scope, keyId });
    const stored = this.#transactionSync(() => {
      const existing = this.#currentRowSync();
      if (existing) return existing.key_id;
      this.#sql.exec(
        "INSERT INTO _keys (key_id, provider, key_ref, wrapped, state, created_at) VALUES (?, ?, ?, ?, 'current', ?)",
        keyId,
        generated.provider,
        generated.keyRef,
        generated.wrapped,
        new Date().toISOString(),
      );
      this.#onKeyStoredSync(generated.provider);
      return keyId;
    });
    if (stored !== keyId) return this.#key(stored, scope);
    this.#remember(keyId, key, generated);
    return key;
  }

  /** Whether a key is ready with at least {@link KEY_REVALIDATE_MARGIN_MS} of its window left. */
  #freshSync(keyId: string): boolean {
    const loaded = this.#loaded.get(keyId);
    return loaded !== undefined && loaded.validUntil - this.clock.now() > KEY_REVALIDATE_MARGIN_MS;
  }

  #remember(keyId: string, key: DataKey, wrappedBy: { provider: KeyProviderId; keyRef: string | null }): void {
    this.#loaded.set(keyId, { key, validUntil: this.clock.now() + KEY_REVALIDATE_MS, ...wrappedBy });
    this.#failures.delete(keyId);
  }

  #key(keyId: string, scope: KeyScope): Promise<DataKey> {
    if (this.#freshSync(keyId)) return Promise.resolve(this.#loaded.get(keyId)!.key);
    let loading = this.#loading.get(keyId);
    if (!loading) {
      loading = this.#unwrap(keyId, scope).finally(() => this.#loading.delete(keyId));
      this.#loading.set(keyId, loading);
    }
    // While the window lasts, a provider that cannot be reached right now does not cut it short
    // (a refusal does: #unwrap forgets the key).
    return loading.catch((err: unknown) => {
      const loaded = this.#loaded.get(keyId);
      if (loaded && loaded.validUntil > this.clock.now() && toFlamingoError(err).code === "ENCRYPTION_KEY_UNAVAILABLE") {
        return loaded.key;
      }
      throw err;
    });
  }

  async #unwrap(keyId: string, scope: KeyScope): Promise<DataKey> {
    const row = this.#rowSync(keyId);
    if (!row) {
      throw new FlamingoError("INTERNAL_ERROR", `Data key '${keyId}' does not exist in this database.`, { retryable: false });
    }
    const wrapped: WrappedDataKey = { provider: row.provider, keyRef: row.key_ref, wrapped: row.wrapped };
    let result: UnwrappedDataKey;
    try {
      result = await this.#org(scope).unwrapDataKey({ databaseId: scope.databaseId, keyId, wrapped });
    } catch (err) {
      const failure = toFlamingoError(err);
      this.#failures.set(keyId, failure);
      // Access is refused: stop using the key until the provider confirms it again. (A provider that
      // cannot be reached leaves the rest of the window to the key.)
      if (failure.code !== "ENCRYPTION_KEY_UNAVAILABLE") this.#loaded.delete(keyId);
      throw err;
    }
    const key = await DataKey.derive(result.dataKey, { ...scope, keyId });
    if (result.rewrapped) this.replaceWrappedSync({ keyId, expected: row.wrapped, next: result.rewrapped });
    this.#remember(keyId, key, result.rewrapped ?? wrapped);
    return key;
  }

  /* ----------------------------- Sync: inside storage transactions ----------------------------- */

  /** The current data key, which `ensureReady()` must have made ready (throws otherwise). */
  currentSync(): DataKey {
    const row = this.#currentRowSync();
    if (!row) throw this.#notReady("current");
    return this.keySync(row.key_id);
  }

  /**
   * A data key `ensureReady({ keyIds })` made ready. Throws once its window has ended: the error
   * of the last failed attempt to confirm access (e.g. `ENCRYPTION_KEY_ACCESS_DENIED`), else a
   * retryable `ENCRYPTION_KEY_UNAVAILABLE` (a call outlasted the window).
   */
  keySync(keyId: string): DataKey {
    const loaded = this.#loaded.get(keyId);
    if (loaded && loaded.validUntil > this.clock.now()) return loaded.key;
    const failure = this.#failures.get(keyId);
    if (failure) throw failure;
    if (loaded) {
      throw new FlamingoError("ENCRYPTION_KEY_UNAVAILABLE", `Access to data key '${keyId}' could not be confirmed again in time for this call.`, {
        retryable: true,
        details: { provider: loaded.provider, keyRef: loaded.keyRef },
        hint: "Retry the call: it confirms access to the key again first.",
      });
    }
    throw this.#notReady(keyId);
  }

  /** The raw bytes of a purpose's subkey (for synchronous `node:crypto` inside transactions). */
  subkeySync(purpose: KeyPurpose, keyId?: string): Uint8Array {
    return (keyId === undefined ? this.currentSync() : this.keySync(keyId)).subkeyBytes(purpose);
  }

  #notReady(keyId: string): FlamingoError {
    return new FlamingoError("INTERNAL_ERROR", `Data key '${keyId}' was used before ensureReady() made it ready.`, {
      retryable: true,
    });
  }

  /* ----------------------------- Sealing strings ----------------------------- */

  /** Encrypt `plaintext` with the current key's `purpose` subkey, bound to `aad`. */
  async seal(purpose: KeyPurpose, aad: string, plaintext: string): Promise<SealedValue> {
    return sealWithKey(await this.ensureReady(), purpose, aad, plaintext);
  }

  /**
   * Decrypt a value sealed by {@link seal} (or, for `secrets`, one sealed before data keys
   * existed: only while the organization's provider grants access to the current key, as for
   * every other value, until `LegacySecrets` re-seals it).
   */
  async open(purpose: KeyPurpose, aad: string, sealed: SealedValue): Promise<string> {
    let cryptoKey: CryptoKey;
    if (sealed.keyId === LEGACY_KEY_ID) {
      await this.ensureReady();
      cryptoKey = await this.#legacyKey(purpose);
    } else {
      cryptoKey = await (await this.key(sealed.keyId)).cryptoKey(purpose);
    }
    return decryptSecret(cryptoKey, aad, sealed);
  }

  #legacyKey(purpose: KeyPurpose): Promise<CryptoKey> {
    if (purpose !== "secrets") {
      throw new FlamingoError("INTERNAL_ERROR", `No ${purpose} values were sealed before data keys existed.`, { retryable: false });
    }
    if (!this.#masterSecret) {
      throw new FlamingoError("INTERNAL_ERROR", "Secrets are unavailable: this deployment has no SECRETS_KEY configured.", {
        retryable: false,
        hint: "Set the SECRETS_KEY Worker secret (cf deploy --secrets-file <file>).",
      });
    }
    if (!this.#legacy) {
      const { orgId, databaseId } = this.#scope();
      this.#legacy = deriveSecretsKey(this.#masterSecret, orgId, databaseId);
    }
    return this.#legacy;
  }

  /* ----------------------------- Wrapped keys (for moving between providers) ----------------------------- */

  /**
   * Whether the database's first data key is being created: wrapped by the organization, not yet
   * stored. Whatever provider wrapped it, it is stored by the time this turns `false`.
   */
  creatingFirstKeySync(): boolean {
    return this.#creating !== null;
  }

  listWrappedSync(): Array<WrappedDataKey & { keyId: string }> {
    return this.#sql
      .exec<KeyRow>("SELECT key_id, provider, key_ref, wrapped, state FROM _keys ORDER BY created_at")
      .toArray()
      .map((r) => ({ keyId: r.key_id, provider: r.provider, keyRef: r.key_ref, wrapped: r.wrapped }));
  }

  /** Store a key wrapped by another provider, if it is still wrapped as `expected`. */
  replaceWrappedSync(input: { keyId: string; expected: string; next: WrappedDataKey }): boolean {
    const changed = this.#transactionSync(() => {
      const written = this.#sql.exec(
        "UPDATE _keys SET provider = ?, key_ref = ?, wrapped = ?, rewrapped_at = ? WHERE key_id = ? AND wrapped = ?",
        input.next.provider,
        input.next.keyRef,
        input.next.wrapped,
        new Date().toISOString(),
        input.keyId,
        input.expected,
      ).rowsWritten;
      if (written > 0) this.#onKeyStoredSync(input.next.provider);
      return written;
    });
    const loaded = this.#loaded.get(input.keyId);
    if (changed > 0 && loaded) {
      // The next entry confirms access through the new provider; calls already running keep the key.
      this.#loaded.set(input.keyId, {
        ...loaded,
        validUntil: Math.min(loaded.validUntil, this.clock.now() + KEY_REVALIDATE_MARGIN_MS),
        provider: input.next.provider,
        keyRef: input.next.keyRef,
      });
    }
    return changed > 0;
  }

  /** The provider that wraps the current data key (`null` before the first key exists). */
  currentProviderSync(): KeyProviderId | null {
    return this.#currentRowSync()?.provider ?? null;
  }

  /** The current data key's id (`null` before the first key exists). */
  currentKeyIdSync(): string | null {
    return this.#currentRowSync()?.key_id ?? null;
  }

  /** Forget every key (the database's data was purged). */
  purgeSync(): void {
    this.#sql.exec("DELETE FROM _keys");
    this.#loaded.clear();
    this.#failures.clear();
    this.#legacy = null;
  }

  #currentRowSync(): KeyRow | null {
    return this.#sql.exec<KeyRow>("SELECT * FROM _keys WHERE state = 'current' LIMIT 1").toArray()[0] ?? null;
  }

  #rowSync(keyId: string): KeyRow | null {
    return this.#sql.exec<KeyRow>("SELECT * FROM _keys WHERE key_id = ?", keyId).toArray()[0] ?? null;
  }
}
