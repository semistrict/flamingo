import { FlamingoError } from "@flamingo/protocol";
import { generateAes256SealKey, generateEd25519Keypair } from "@flamingo/core";
import { sealWithKey, type DatabaseKeyring, type KeyScope, type SealedValue } from "./database-keyring.ts";

/**
 * A database's own private keys, sealed with its data key (`secrets` subkey): the `$identity`
 * seal key and Ed25519 signing key (in `_meta`) and each AgentSession's signing key (`_sessions`).
 */

/** Columns added after a table first shipped: `[table, column, type]`. */
export const KEY_MATERIAL_COLUMN_MIGRATIONS: ReadonlyArray<readonly [string, string, string]> = [
  ["_sessions", "private_key_sealed", "TEXT"],
];

/** `_meta` keys: sealed JWKs (JSON {@link SealedValue}) and the public signing key. */
const META = {
  sealKey: "identity_seal_key_sealed",
  signingPrivate: "db_signing_priv_sealed",
  signingPublic: "db_signing_pub_jwk",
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

/** A session row's sealed private key column. */
export interface SessionKeyColumns {
  private_key_sealed: string | null;
}

export interface MetaAccess {
  get(key: string): string | null;
  set(key: string, value: string): void;
  delete(key: string): void;
}

export class DatabaseKeyMaterial {
  readonly #keyring: DatabaseKeyring;
  readonly #meta: MetaAccess;

  constructor(deps: { keyring: DatabaseKeyring; meta: MetaAccess }) {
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
    ];
  }

  /** The database's identity keys. */
  async identityKeys(): Promise<IdentityKeys> {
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

  /** A session's private key from its row. */
  async sessionPrivateKey(sessionId: string, row: SessionKeyColumns): Promise<JsonWebKey> {
    if (!row.private_key_sealed) {
      throw new FlamingoError("INTERNAL_ERROR", `Session '${sessionId}' is missing its sealed private key.`);
    }
    return this.#open(AAD.session(sessionId), row.private_key_sealed);
  }

  async #open(aad: string, sealedJson: string): Promise<JsonWebKey> {
    return JSON.parse(await this.#keyring.open("secrets", aad, JSON.parse(sealedJson) as SealedValue)) as JsonWebKey;
  }
}
