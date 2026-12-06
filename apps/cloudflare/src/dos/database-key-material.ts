import { FlamingoError } from "@flamingo/protocol";
import { generateAes256SealKey, generateEd25519Keypair } from "@flamingo/core";
import { sealWithKey, type DatabaseKeyring, type KeyScope, type SealedValue } from "./database-keyring.ts";

/**
 * A database's own private keys, sealed with its data key (`secrets` subkey): the `$identity`
 * seal key and Ed25519 signing key (in `_meta`) and each AgentSession's signing key (`_sessions`).
 *
 * Databases created before data keys existed stored these as plaintext JWKs. The first use seals
 * them, verifying each sealed value opens to the same key before the plaintext is removed in the
 * same transaction, so no key is ever lost and `$identity` values minted before keep verifying.
 */

/** Columns added after a table first shipped: `[table, column, type]`. */
export const KEY_MATERIAL_COLUMN_MIGRATIONS: ReadonlyArray<readonly [string, string, string]> = [
  ["_sessions", "private_key_sealed", "TEXT"],
];

/** `_meta` keys: sealed JWKs (JSON {@link SealedValue}), the public signing key, and the migration marker. */
const META = {
  sealKey: "identity_seal_key_sealed",
  signingPrivate: "db_signing_priv_sealed",
  signingPublic: "db_signing_pub_jwk",
  sealed: "key_material_sealed",
  legacySealKey: "identity_seal_key_jwk",
  legacySigningPrivate: "db_signing_priv_jwk",
} as const;

const AAD = {
  sealKey: "identity:seal-key",
  signingPrivate: "identity:signing-key",
  session: (sessionId: string) => `session:${sessionId}:signing-key`,
};

export interface IdentityKeys {
  sealKeyJwk: JsonWebKey;
  dbPubJwk: JsonWebKey;
  dbPrivJwk: JsonWebKey;
}

/** A session row's private key columns. */
export interface SessionKeyColumns {
  private_key_jwk: string;
  private_key_sealed: string | null;
}

export interface MetaAccess {
  get(key: string): string | null;
  set(key: string, value: string): void;
  delete(key: string): void;
}

export class DatabaseKeyMaterial {
  readonly #sql: SqlStorage;
  readonly #transactionSync: <T>(fn: () => T) => T;
  readonly #keyring: DatabaseKeyring;
  readonly #meta: MetaAccess;
  #sealing: Promise<void> | null = null;

  constructor(deps: { sql: SqlStorage; transactionSync<T>(fn: () => T): T; keyring: DatabaseKeyring; meta: MetaAccess }) {
    this.#sql = deps.sql;
    this.#transactionSync = deps.transactionSync;
    this.#keyring = deps.keyring;
    this.#meta = deps.meta;
  }

  /**
   * Generate a new database's identity keys, sealed. Returns the `_meta` entries to store (in the
   * database's initialization transaction). `scope`: the database being initialized.
   */
  async generate(scope: KeyScope): Promise<Array<[string, string]>> {
    const [sealKeyJwk, signing] = await Promise.all([generateAes256SealKey(), generateEd25519Keypair()]);
    const key = await this.#keyring.ensureReady({ scope });
    const seal = async (aad: string, jwk: JsonWebKey) => JSON.stringify(await sealWithKey(key, "secrets", aad, JSON.stringify(jwk)));
    return [
      [META.sealKey, await seal(AAD.sealKey, sealKeyJwk)],
      [META.signingPrivate, await seal(AAD.signingPrivate, signing.privateKeyJwk)],
      [META.signingPublic, JSON.stringify(signing.publicKeyJwk)],
      [META.sealed, "1"],
    ];
  }

  /** The database's identity keys (sealing legacy plaintext ones first). */
  async identityKeys(): Promise<IdentityKeys> {
    await this.ensureSealed();
    const sealKey = this.#meta.get(META.sealKey);
    const signingPrivate = this.#meta.get(META.signingPrivate);
    const signingPublic = this.#meta.get(META.signingPublic);
    if (!sealKey || !signingPrivate || !signingPublic) {
      throw new FlamingoError("INTERNAL_ERROR", "Database identity cryptographic keys are missing.");
    }
    const [sealKeyJwk, dbPrivJwk] = await Promise.all([
      this.#open(AAD.sealKey, sealKey),
      this.#open(AAD.signingPrivate, signingPrivate),
    ]);
    return { sealKeyJwk, dbPubJwk: JSON.parse(signingPublic) as JsonWebKey, dbPrivJwk };
  }

  /** The public signing key (no unsealing needed). */
  signingPublicKeySync(): JsonWebKey {
    const raw = this.#meta.get(META.signingPublic);
    if (!raw) throw new FlamingoError("INTERNAL_ERROR", "Database identity cryptographic keys are missing.");
    return JSON.parse(raw) as JsonWebKey;
  }

  /** Seal a new session's private key: the value for `_sessions.private_key_sealed`. */
  async sealSessionKey(sessionId: string, privateKeyJwk: JsonWebKey): Promise<string> {
    return JSON.stringify(await this.#keyring.seal("secrets", AAD.session(sessionId), JSON.stringify(privateKeyJwk)));
  }

  /** A session's private key from its row (a row not sealed yet holds the plaintext JWK). */
  async sessionPrivateKey(sessionId: string, row: SessionKeyColumns): Promise<JsonWebKey> {
    if (row.private_key_sealed) return this.#open(AAD.session(sessionId), row.private_key_sealed);
    return JSON.parse(row.private_key_jwk) as JsonWebKey;
  }

  /** Seal any plaintext keys left by databases created before data keys existed (once). */
  ensureSealed(): Promise<void> {
    if (this.#meta.get(META.sealed) === "1") return Promise.resolve();
    this.#sealing ??= this.#sealLegacy().finally(() => (this.#sealing = null));
    return this.#sealing;
  }

  async #sealLegacy(): Promise<void> {
    const metaPlain = [
      { plainKey: META.legacySealKey, sealedKey: META.sealKey, aad: AAD.sealKey },
      { plainKey: META.legacySigningPrivate, sealedKey: META.signingPrivate, aad: AAD.signingPrivate },
    ].flatMap((m) => {
      const plaintext = this.#meta.get(m.plainKey);
      return plaintext ? [{ ...m, plaintext }] : [];
    });
    const sessions = this.#sql
      .exec<{ id: string; private_key_jwk: string }>(
        "SELECT id, private_key_jwk FROM _sessions WHERE private_key_sealed IS NULL AND private_key_jwk != ''",
      )
      .toArray();

    const sealVerified = async (aad: string, plaintext: string): Promise<string> => {
      const sealed = await this.#keyring.seal("secrets", aad, plaintext);
      if ((await this.#keyring.open("secrets", aad, sealed)) !== plaintext) {
        throw new FlamingoError("INTERNAL_ERROR", "A sealed key did not open to the same key; it was left as it is.");
      }
      return JSON.stringify(sealed);
    };
    const sealedMeta = await Promise.all(metaPlain.map(async (m) => ({ ...m, sealed: await sealVerified(m.aad, m.plaintext) })));
    const sealedSessions = await Promise.all(
      sessions.map(async (s) => ({ ...s, sealed: await sealVerified(AAD.session(s.id), s.private_key_jwk) })),
    );

    this.#transactionSync(() => {
      // Replace only what is unchanged since it was read; anything else is sealed on the next run.
      let complete = true;
      for (const m of sealedMeta) {
        if (this.#meta.get(m.plainKey) !== m.plaintext) {
          complete = false;
          continue;
        }
        this.#meta.set(m.sealedKey, m.sealed);
        this.#meta.delete(m.plainKey);
      }
      for (const s of sealedSessions) {
        this.#sql.exec(
          "UPDATE _sessions SET private_key_sealed = ?, private_key_jwk = '' WHERE id = ? AND private_key_jwk = ? AND private_key_sealed IS NULL",
          s.sealed,
          s.id,
          s.private_key_jwk,
        );
      }
      const leftover = this.#sql
        .exec("SELECT 1 FROM _sessions WHERE private_key_sealed IS NULL AND private_key_jwk != '' LIMIT 1")
        .toArray().length;
      if (complete && leftover === 0) this.#meta.set(META.sealed, "1");
    });
  }

  async #open(aad: string, sealedJson: string): Promise<JsonWebKey> {
    return JSON.parse(await this.#keyring.open("secrets", aad, JSON.parse(sealedJson) as SealedValue)) as JsonWebKey;
  }
}
