import { createId, FlamingoError } from "@flamingo/protocol";
import {
  DataKey,
  decryptSecret,
  encryptSecret,
  fromBase64Url,
  generateDataKey,
  PlatformKeyProvider,
  toBase64Url,
  type EncryptedSecret,
  type KeyPurpose,
} from "@flamingo/core";

/**
 * A database's data keys (`_keys`), wrapped locally with {@link PlatformKeyProvider} derived from
 * `SECRETS_KEY`. Used for R2 asset encryption (SSE-C) and `$secret` / OAuth token / identity key
 * sealing.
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

type KeyRow = {
  key_id: string;
  provider: string;
  key_ref: string | null;
  wrapped: string;
  state: "current" | "retired";
};

export class DatabaseKeyring {
  readonly #sql: SqlStorage;
  readonly #transactionSync: <T>(fn: () => T) => T;
  readonly #scope: () => KeyScope;
  readonly #masterSecret: string | undefined;
  readonly #loaded = new Map<string, DataKey>();
  readonly #loading = new Map<string, Promise<DataKey>>();
  #provider: PlatformKeyProvider | null = null;
  #creating: Promise<DataKey> | null = null;

  constructor(deps: {
    sql: SqlStorage;
    transactionSync<T>(fn: () => T): T;
    /** The database's org and id (from its metadata). */
    scope(): KeyScope;
    /** `SECRETS_KEY`, for wrapping/unwrapping data keys. */
    masterSecret: string | undefined;
  }) {
    this.#sql = deps.sql;
    this.#transactionSync = deps.transactionSync;
    this.#scope = deps.scope;
    this.#masterSecret = deps.masterSecret;
  }

  /* ----------------------------- Async: getting keys ready ----------------------------- */

  /**
   * Make the current data key (created on first use) and any `keyIds` usable, and return the
   * current one. Pass `scope` when the database's metadata is not stored yet.
   */
  async ensureReady(options: { keyIds?: Iterable<string>; scope?: KeyScope } = {}): Promise<DataKey> {
    const scope = options.scope ?? this.#scope();
    const [current] = await Promise.all([
      this.#currentKey(scope),
      ...[...(options.keyIds ?? [])].map((id) => this.#key(id, scope)),
    ]);
    return current;
  }

  /** One data key by id (unwrapped as needed). */
  key(keyId: string): Promise<DataKey> {
    return this.#key(keyId, this.#scope());
  }

  #platformProvider(orgId: string): PlatformKeyProvider {
    if (!this.#masterSecret) {
      throw new FlamingoError("INTERNAL_ERROR", "Encryption keys are unavailable: this deployment has no SECRETS_KEY configured.", {
        retryable: false,
        hint: "Set the SECRETS_KEY Worker secret (cf deploy --secrets-file <file>).",
      });
    }
    this.#provider ??= new PlatformKeyProvider(this.#masterSecret, orgId);
    return this.#provider;
  }

  async #currentKey(scope: KeyScope): Promise<DataKey> {
    const row = this.#currentRowSync();
    if (row) return this.#key(row.key_id, scope);
    this.#creating ??= this.#create(scope).finally(() => (this.#creating = null));
    return this.#creating;
  }

  /** Create the database's first data key: generated and wrapped locally with the platform key. */
  async #create(scope: KeyScope): Promise<DataKey> {
    const keyId = createId("dataKey");
    const rawKey = generateDataKey();
    const wrapped = toBase64Url(await this.#platformProvider(scope.orgId).wrap(rawKey, { ...scope, keyId }));
    const key = await DataKey.derive(rawKey, { ...scope, keyId });
    const stored = this.#transactionSync(() => {
      const existing = this.#currentRowSync();
      if (existing) return existing.key_id;
      this.#sql.exec(
        "INSERT INTO _keys (key_id, provider, key_ref, wrapped, state, created_at) VALUES (?, 'platform', NULL, ?, 'current', ?)",
        keyId,
        wrapped,
        new Date().toISOString(),
      );
      return keyId;
    });
    if (stored !== keyId) return this.#key(stored, scope);
    this.#loaded.set(keyId, key);
    return key;
  }

  #key(keyId: string, scope: KeyScope): Promise<DataKey> {
    const cached = this.#loaded.get(keyId);
    if (cached) return Promise.resolve(cached);
    let loading = this.#loading.get(keyId);
    if (!loading) {
      loading = this.#unwrap(keyId, scope).finally(() => this.#loading.delete(keyId));
      this.#loading.set(keyId, loading);
    }
    return loading;
  }

  async #unwrap(keyId: string, scope: KeyScope): Promise<DataKey> {
    const row = this.#rowSync(keyId);
    if (!row) {
      throw new FlamingoError("INTERNAL_ERROR", `Data key '${keyId}' does not exist in this database.`, { retryable: false });
    }
    const rawKey = await this.#platformProvider(scope.orgId).unwrap(fromBase64Url(row.wrapped), { ...scope, keyId });
    const key = await DataKey.derive(rawKey, { ...scope, keyId });
    this.#loaded.set(keyId, key);
    return key;
  }

  /* ----------------------------- Sealing strings ----------------------------- */

  /** Encrypt `plaintext` with the current key's `purpose` subkey, bound to `aad`. */
  async seal(purpose: KeyPurpose, aad: string, plaintext: string): Promise<SealedValue> {
    return sealWithKey(await this.ensureReady(), purpose, aad, plaintext);
  }

  /** Decrypt a value sealed by {@link seal}. */
  async open(purpose: KeyPurpose, aad: string, sealed: SealedValue): Promise<string> {
    const cryptoKey = await (await this.key(sealed.keyId)).cryptoKey(purpose);
    return decryptSecret(cryptoKey, aad, sealed);
  }

  /** Forget every key (the database's data was purged). */
  purgeSync(): void {
    this.#sql.exec("DELETE FROM _keys");
    this.#loaded.clear();
    this.#provider = null;
  }

  #currentRowSync(): KeyRow | null {
    return this.#sql.exec<KeyRow>("SELECT * FROM _keys WHERE state = 'current' LIMIT 1").toArray()[0] ?? null;
  }

  #rowSync(keyId: string): KeyRow | null {
    return this.#sql.exec<KeyRow>("SELECT * FROM _keys WHERE key_id = ?", keyId).toArray()[0] ?? null;
  }
}
