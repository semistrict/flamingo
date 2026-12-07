import {
  DEFAULT_WORKLOAD_AUDIENCE,
  doNames,
  FlamingoError,
  parseAwsKmsKeyArn,
  toFlamingoError,
  workloadSubject,
  type AuditActor,
  type KeyProviderId,
  type OrgEncryptionConfig,
  type OrgEncryptionSetInput,
  type PendingDataEncryption,
} from "@flamingo/protocol";
import {
  AwsKmsKeyProvider,
  fromBase64Url,
  generateDataKey,
  PlatformKeyProvider,
  toBase64Url,
  type KeyBindingContext,
  type KeyProvider,
} from "@flamingo/core";
import { awsFetch } from "../aws-endpoint.ts";
import type { Env } from "../env.ts";
import { mintWorkloadToken } from "../workload-identity.ts";

/**
 * An organization's key providers (`OrgDO`): which provider wraps its databases' data keys, the
 * wrap / unwrap calls those databases make over Workers RPC, and moving every database to a new
 * provider (a rewrap of each small data key; the data it seals stays as it is). A database created
 * before every database encrypted its data re-encrypts what it stored in plaintext on its own,
 * and reports its progress here.
 */

export const ORG_ENCRYPTION_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _key_providers (
    key_ref TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    role_arn TEXT NOT NULL,
    region TEXT NOT NULL,
    audience TEXT NOT NULL,
    issuer TEXT NOT NULL,
    current INTEGER NOT NULL DEFAULT 0,
    enabled_at TEXT NOT NULL,
    last_verified_at TEXT,
    last_error TEXT
  );
  CREATE TABLE IF NOT EXISTS _key_rewraps (
    database_id TEXT PRIMARY KEY,
    generation TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_attempt_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _key_provider_generation (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    generation INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _data_encryption (
    database_id TEXT PRIMARY KEY,
    remaining_rows INTEGER NOT NULL,
    last_error TEXT,
    updated_at TEXT NOT NULL
  );
`;

/** A data key as a provider wrapped it (`wrapped` is base64url). */
export interface WrappedDataKey {
  provider: KeyProviderId;
  /** The KMS key ARN, or `null` for the platform key. */
  keyRef: string | null;
  wrapped: string;
}

export interface GeneratedDataKey extends WrappedDataKey {
  dataKey: Uint8Array;
}

export interface UnwrappedDataKey {
  dataKey: Uint8Array;
  /** The same key wrapped by the organization's current provider, when another one wrapped it. */
  rewrapped: WrappedDataKey | null;
}

/** How a database's re-encryption of what it stored in plaintext stands (what it reports to its organization). */
export interface DataEncryptionReport {
  databaseId: string;
  /** Rows (and objects) stored in plaintext still to re-encrypt; 0 once done. */
  remainingRows: number;
  lastError: string | null;
}

/** A database's data keys as their providers wrapped them. */
export interface WrappedDataKeys {
  keys: Array<WrappedDataKey & { keyId: string }>;
  /** Its first key is wrapped but not stored yet (by whichever provider was current then). */
  firstKeyPending: boolean;
}

/** What `OrgKeyService` needs from a database to move its data keys to another provider. */
export interface DatabaseKeyHolder {
  listWrappedKeys(): Promise<WrappedDataKeys>;
  replaceWrappedKey(input: { keyId: string; expected: string; next: WrappedDataKey }): Promise<boolean>;
}

/** Databases moved to a new provider per alarm run (each is a few RPC and provider calls). */
const REWRAP_BATCH = 10;
const REWRAP_RETRY_BASE_MS = 30_000;
const REWRAP_RETRY_MAX_MS = 60 * 60_000;
/** How soon a database whose first key was still being stored is looked at again. */
const FIRST_KEY_RETRY_MS = 5_000;

type ProviderRow = {
  key_ref: string;
  provider: "aws-kms";
  role_arn: string;
  region: string;
  audience: string;
  issuer: string;
  current: number;
  enabled_at: string;
  last_verified_at: string | null;
  last_error: string | null;
};

export interface OrgKeyServiceDeps {
  sql: SqlStorage;
  env: Env;
  transactionSync<T>(fn: () => T): T;
  orgId(): string;
  recordAuditSync(entry: { action: "org.encryption.set" | "org.encryption.remove"; actor: AuditActor; details: Record<string, unknown> }): void;
  /** Run `runDueRewraps` at (or soon after) `at`. */
  scheduleRewraps(at: number): Promise<void>;
  database(databaseId: string): DatabaseKeyHolder;
}

function sameProvider(a: { provider: KeyProviderId; keyRef: string | null }, b: { provider: KeyProviderId; keyRef: string | null }): boolean {
  return a.provider === b.provider && a.keyRef === b.keyRef;
}

export class OrgKeyService {
  readonly #deps: OrgKeyServiceDeps;
  /** Provider instances (and the temporary cloud credentials they cache), by configuration. */
  readonly #providers = new Map<string, KeyProvider>();

  constructor(deps: OrgKeyServiceDeps) {
    this.#deps = deps;
  }

  /* ----------------------------- Configuration ----------------------------- */

  /** The configuration; `issuer` is this deployment's issuer, shown until a customer key pins one. */
  configSync(issuer: string): OrgEncryptionConfig {
    const row = this.#currentRowSync();
    const pending = this.#deps.sql
      .exec<{ database_id: string; attempts: number; last_error: string | null }>(
        "SELECT database_id, attempts, last_error FROM _key_rewraps ORDER BY database_id",
      )
      .toArray()
      .map((r) => ({ databaseId: r.database_id, attempts: r.attempts, lastError: r.last_error }));
    const encrypting = this.#deps.sql
      .exec<{ database_id: string; remaining_rows: number; last_error: string | null; updated_at: string }>(
        `SELECT database_id, remaining_rows, last_error, updated_at FROM _data_encryption
         WHERE database_id IN (SELECT id FROM _databases) ORDER BY database_id`,
      )
      .toArray()
      .map(
        (r): PendingDataEncryption => ({
          databaseId: r.database_id,
          remainingRows: r.remaining_rows,
          lastError: r.last_error,
          updatedAt: r.updated_at,
        }),
      );
    return {
      provider: row ? "aws-kms" : "platform",
      keyRef: row?.key_ref ?? null,
      roleArn: row?.role_arn ?? null,
      region: row?.region ?? null,
      audience: row?.audience ?? null,
      status: pending.length > 0 ? "rewrapping" : encrypting.length > 0 ? "encrypting" : "active",
      enabledAt: row?.enabled_at ?? null,
      lastVerifiedAt: row?.last_verified_at ?? null,
      lastError: row?.last_error ?? null,
      trust: {
        issuer: row?.issuer ?? issuer,
        subject: workloadSubject(this.#deps.orgId()),
        audience: row?.audience ?? DEFAULT_WORKLOAD_AUDIENCE,
      },
      rewrap: { pending },
      dataEncryption: { pending: encrypting },
    };
  }

  /** A database was deleted: nothing of it is left to rewrap or re-encrypt. */
  forgetDatabaseSync(databaseId: string): void {
    this.#deps.sql.exec("DELETE FROM _key_rewraps WHERE database_id = ?", databaseId);
    this.#deps.sql.exec("DELETE FROM _data_encryption WHERE database_id = ?", databaseId);
  }

  /** Record how a database's re-encryption stands; a database that is done leaves the list. */
  recordDataEncryptionSync(report: DataEncryptionReport): void {
    if (report.remainingRows === 0) {
      this.#deps.sql.exec("DELETE FROM _data_encryption WHERE database_id = ?", report.databaseId);
      return;
    }
    this.#deps.sql.exec(
      `INSERT INTO _data_encryption (database_id, remaining_rows, last_error, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(database_id) DO UPDATE SET remaining_rows = excluded.remaining_rows, last_error = excluded.last_error,
         updated_at = excluded.updated_at`,
      report.databaseId,
      report.remainingRows,
      report.lastError,
      new Date().toISOString(),
    );
  }

  /**
   * Make a customer key the organization's provider, once a wrap and unwrap round trip through it
   * succeeds (nothing is saved otherwise), then move every database to it.
   */
  async set(input: OrgEncryptionSetInput, issuer: string, actor: AuditActor): Promise<OrgEncryptionConfig> {
    const region = parseAwsKmsKeyArn(input.keyArn)!.region;
    const now = new Date().toISOString();
    const row: ProviderRow = {
      key_ref: input.keyArn,
      provider: "aws-kms",
      role_arn: input.roleArn,
      region,
      audience: input.audience ?? DEFAULT_WORKLOAD_AUDIENCE,
      issuer,
      current: 1,
      enabled_at: now,
      last_verified_at: now,
      last_error: null,
    };
    await this.#verifyRoundTrip(this.#provider(row));
    this.#deps.transactionSync(() => {
      const previous = this.#currentRowSync();
      this.#bumpGenerationSync();
      this.#deps.sql.exec("UPDATE _key_providers SET current = 0");
      this.#deps.sql.exec(
        `INSERT INTO _key_providers (key_ref, provider, role_arn, region, audience, issuer, current, enabled_at, last_verified_at, last_error)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)
         ON CONFLICT(key_ref) DO UPDATE SET role_arn = excluded.role_arn, region = excluded.region,
           audience = excluded.audience, issuer = excluded.issuer, current = 1,
           enabled_at = excluded.enabled_at, last_verified_at = excluded.last_verified_at, last_error = NULL`,
        row.key_ref,
        row.provider,
        row.role_arn,
        row.region,
        row.audience,
        row.issuer,
        row.enabled_at,
        row.last_verified_at,
      );
      this.#enqueueAllDatabasesSync();
      this.#deps.recordAuditSync({
        action: "org.encryption.set",
        actor,
        details: {
          provider: row.provider,
          keyRef: row.key_ref,
          roleArn: row.role_arn,
          region: row.region,
          audience: row.audience,
          previousProvider: previous ? previous.provider : "platform",
          previousKeyRef: previous?.key_ref ?? null,
        },
      });
    });
    await this.#deps.scheduleRewraps(Date.now());
    return this.configSync(issuer);
  }

  /** Go back to the platform provider and move every database to it. */
  async remove(issuer: string, actor: AuditActor): Promise<OrgEncryptionConfig> {
    const removed = this.#deps.transactionSync(() => {
      const previous = this.#currentRowSync();
      if (!previous) return false;
      this.#bumpGenerationSync();
      this.#deps.sql.exec("UPDATE _key_providers SET current = 0");
      this.#enqueueAllDatabasesSync();
      this.#deps.recordAuditSync({
        action: "org.encryption.remove",
        actor,
        details: { provider: "platform", previousProvider: previous.provider, previousKeyRef: previous.key_ref },
      });
      return true;
    });
    if (removed) await this.#deps.scheduleRewraps(Date.now());
    return this.configSync(issuer);
  }

  async #verifyRoundTrip(provider: KeyProvider): Promise<void> {
    const ctx: KeyBindingContext = { orgId: this.#deps.orgId(), databaseId: "_verify", keyId: `verify_${crypto.randomUUID()}` };
    const probe = generateDataKey();
    const unwrapped = await provider.unwrap(await provider.wrap(probe, ctx), ctx);
    if (toBase64Url(unwrapped) !== toBase64Url(probe)) {
      throw new FlamingoError("ENCRYPTION_KEY_ACCESS_DENIED", "The key returned a different value than it was given.", {
        details: { provider: provider.provider, keyRef: provider.keyRef },
      });
    }
  }

  /* ----------------------------- Wrap / unwrap for databases ----------------------------- */

  /** A new data key for a database, wrapped by the current provider. */
  async generateDataKey(databaseId: string, keyId: string): Promise<GeneratedDataKey> {
    const dataKey = generateDataKey();
    return { dataKey, ...(await this.#wrapWithCurrent(databaseId, keyId, dataKey)) };
  }

  /**
   * Unwrap a database's data key with the provider that wrapped it. When that is no longer the
   * organization's provider, the key also comes back wrapped by the current one (if it can be), so
   * a database in use moves over without waiting for the rewrap fan-out.
   */
  async unwrapDataKey(databaseId: string, keyId: string, wrapped: WrappedDataKey): Promise<UnwrappedDataKey> {
    const dataKey = await this.#unwrap(databaseId, keyId, wrapped);
    if (sameProvider(wrapped, this.#currentRef())) return { dataKey, rewrapped: null };
    const rewrapped = await this.#wrapWithCurrent(databaseId, keyId, dataKey).catch(() => null);
    return { dataKey, rewrapped };
  }

  /** Wrap with the current provider; again if the provider changed while it ran. */
  async #wrapWithCurrent(databaseId: string, keyId: string, dataKey: Uint8Array): Promise<WrappedDataKey> {
    for (;;) {
      const row = this.#currentRowSync();
      const provider = this.#provider(row);
      const wrapped = await this.#track(row, provider.wrap(dataKey, this.#context(databaseId, keyId)));
      const current = this.#currentRef();
      if (sameProvider(current, provider)) {
        return { provider: provider.provider, keyRef: provider.keyRef, wrapped: toBase64Url(wrapped) };
      }
    }
  }

  async #unwrap(databaseId: string, keyId: string, wrapped: WrappedDataKey): Promise<Uint8Array> {
    let row: ProviderRow | null = null;
    if (wrapped.provider === "aws-kms") {
      row =
        this.#deps.sql.exec<ProviderRow>("SELECT * FROM _key_providers WHERE key_ref = ?", wrapped.keyRef).toArray()[0] ?? null;
      if (!row) {
        throw new FlamingoError("INTERNAL_ERROR", `No configuration for key '${wrapped.keyRef}' that wrapped data key '${keyId}'.`, {
          retryable: false,
        });
      }
    }
    return this.#track(row, this.#provider(row).unwrap(fromBase64Url(wrapped.wrapped), this.#context(databaseId, keyId)));
  }

  /** Record a customer key call's outcome on its configuration (what `org_encryption_get` shows). */
  async #track<T>(row: ProviderRow | null, call: Promise<T>): Promise<T> {
    if (!row) return call;
    try {
      const result = await call;
      this.#deps.sql.exec(
        "UPDATE _key_providers SET last_verified_at = ?, last_error = NULL WHERE key_ref = ?",
        new Date().toISOString(),
        row.key_ref,
      );
      return result;
    } catch (err) {
      this.#deps.sql.exec("UPDATE _key_providers SET last_error = ? WHERE key_ref = ?", toFlamingoError(err).message, row.key_ref);
      throw err;
    }
  }

  #context(databaseId: string, keyId: string): KeyBindingContext {
    return { orgId: this.#deps.orgId(), databaseId, keyId };
  }

  /* ----------------------------- Moving databases between providers ----------------------------- */

  /**
   * Which configuration of the provider is current: changes with every `set` and `remove`. A
   * database being created reads it before its first key is wrapped, and checks it again with
   * {@link enqueueIfChangedSinceSync} when it joins the catalog.
   */
  providerGenerationSync(): number {
    return (
      this.#deps.sql.exec<{ generation: number }>("SELECT generation FROM _key_provider_generation WHERE id = 1").toArray()[0]
        ?.generation ?? 0
    );
  }

  #bumpGenerationSync(): void {
    this.#deps.sql.exec(
      `INSERT INTO _key_provider_generation (id, generation) VALUES (1, 1)
       ON CONFLICT(id) DO UPDATE SET generation = generation + 1`,
    );
  }

  /**
   * A database joins the catalog (call in that transaction). If the provider changed since
   * `generation` (read before its first key was wrapped), the change enqueued every database but
   * this one, whose key the old provider may have wrapped: enqueue it too. Returns whether it did
   * (then schedule the rewraps).
   */
  enqueueIfChangedSinceSync(databaseId: string, generation: number): boolean {
    if (this.providerGenerationSync() === generation) return false;
    this.#enqueueDatabaseSync(databaseId);
    return true;
  }

  #enqueueDatabaseSync(databaseId: string): void {
    this.#deps.sql.exec(
      `INSERT INTO _key_rewraps (database_id, generation, attempts, last_error, next_attempt_at) VALUES (?, ?, 0, NULL, ?)
       ON CONFLICT(database_id) DO UPDATE SET generation = excluded.generation, attempts = 0, last_error = NULL,
         next_attempt_at = excluded.next_attempt_at`,
      databaseId,
      crypto.randomUUID(),
      Date.now(),
    );
  }

  /**
   * Queue one database for a rewrap, e.g. before it is rolled back: a point-in-time restore
   * brings back its `_keys` as they were, possibly wrapped by a provider the organization has
   * left since (which must stay usable until the rewrap is done).
   */
  async enqueueDatabase(databaseId: string): Promise<void> {
    this.#enqueueDatabaseSync(databaseId);
    await this.#deps.scheduleRewraps(Date.now());
  }

  #enqueueAllDatabasesSync(): void {
    this.#deps.sql.exec(
      `INSERT INTO _key_rewraps (database_id, generation, attempts, last_error, next_attempt_at)
       SELECT id, ?, 0, NULL, ? FROM _databases WHERE true
       ON CONFLICT(database_id) DO UPDATE SET generation = excluded.generation, attempts = 0, last_error = NULL,
         next_attempt_at = excluded.next_attempt_at`,
      // A configuration change during a run re-queues the database: that run must not dequeue it.
      crypto.randomUUID(),
      Date.now(),
    );
  }

  /**
   * The rewrap primitive: every data key of the database that another provider wrapped is unwrapped
   * and wrapped again by the current one (compare-and-swap, so a concurrent rewrap is harmless).
   */
  async rewrapDatabase(databaseId: string): Promise<{ rewrapped: number; firstKeyPending: boolean }> {
    const holder = this.#deps.database(databaseId);
    const { keys, firstKeyPending } = await holder.listWrappedKeys();
    let rewrapped = 0;
    for (const key of keys) {
      if (sameProvider(key, this.#currentRef())) continue;
      const dataKey = await this.#unwrap(databaseId, key.keyId, key);
      const next = await this.#wrapWithCurrent(databaseId, key.keyId, dataKey);
      if (await holder.replaceWrappedKey({ keyId: key.keyId, expected: key.wrapped, next })) rewrapped++;
    }
    return { rewrapped, firstKeyPending };
  }

  /** Run a batch of due rewraps (from the alarm). Returns when to run again, or `null` when done. */
  async runDueRewraps(now = Date.now()): Promise<number | null> {
    const due = this.#deps.sql
      .exec<{ database_id: string; generation: string; attempts: number }>(
        "SELECT database_id, generation, attempts FROM _key_rewraps WHERE next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?",
        now,
        REWRAP_BATCH,
      )
      .toArray();
    for (const { database_id: databaseId, generation, attempts } of due) {
      const exists = this.#deps.sql.exec("SELECT 1 FROM _databases WHERE id = ?", databaseId).toArray().length > 0;
      try {
        const { firstKeyPending } = exists ? await this.rewrapDatabase(databaseId) : { firstKeyPending: false };
        if (firstKeyPending) {
          // Its first key may be wrapped by the previous provider and is not stored yet: look again soon.
          this.#deps.sql.exec(
            "UPDATE _key_rewraps SET next_attempt_at = ? WHERE database_id = ? AND generation = ?",
            Date.now() + FIRST_KEY_RETRY_MS,
            databaseId,
            generation,
          );
          continue;
        }
        this.#deps.sql.exec("DELETE FROM _key_rewraps WHERE database_id = ? AND generation = ?", databaseId, generation);
      } catch (err) {
        const delay = Math.min(REWRAP_RETRY_BASE_MS * 2 ** attempts, REWRAP_RETRY_MAX_MS);
        this.#deps.sql.exec(
          "UPDATE _key_rewraps SET attempts = attempts + 1, last_error = ?, next_attempt_at = ? WHERE database_id = ? AND generation = ?",
          toFlamingoError(err).message,
          Date.now() + delay,
          databaseId,
          generation,
        );
      }
    }
    const next = this.#deps.sql
      .exec<{ next: number | null }>("SELECT MIN(next_attempt_at) AS next FROM _key_rewraps")
      .toArray()[0]?.next;
    return next ?? null;
  }

  /* ----------------------------- Providers ----------------------------- */

  #currentRowSync(): ProviderRow | null {
    return this.#deps.sql.exec<ProviderRow>("SELECT * FROM _key_providers WHERE current = 1").toArray()[0] ?? null;
  }

  #currentRef(): { provider: KeyProviderId; keyRef: string | null } {
    const row = this.#currentRowSync();
    return row ? { provider: row.provider, keyRef: row.key_ref } : { provider: "platform", keyRef: null };
  }

  /** The provider for a configuration row (`null` = platform), reused while the configuration is unchanged. */
  #provider(row: ProviderRow | null): KeyProvider {
    const orgId = this.#deps.orgId();
    const cacheKey = row ? JSON.stringify([row.key_ref, row.role_arn, row.audience, row.issuer]) : "platform";
    let provider = this.#providers.get(cacheKey);
    if (provider) return provider;
    if (!row) {
      const masterSecret = this.#deps.env.SECRETS_KEY;
      if (!masterSecret) {
        throw new FlamingoError("INTERNAL_ERROR", "Encryption is unavailable: this deployment has no SECRETS_KEY configured.", {
          retryable: false,
          hint: "Set the SECRETS_KEY Worker secret (cf deploy --secrets-file <file>).",
        });
      }
      provider = new PlatformKeyProvider(masterSecret, orgId);
    } else {
      const env = this.#deps.env;
      const { issuer, audience } = row;
      provider = new AwsKmsKeyProvider(
        { keyArn: row.key_ref, roleArn: row.role_arn, region: row.region },
        {
          webIdentityToken: () => mintWorkloadToken(env, { issuer, orgId, audience }),
          sessionName: `flamingo-${orgId}`.slice(0, 64),
          fetch: awsFetch(env),
        },
      );
    }
    this.#providers.set(cacheKey, provider);
    return provider;
  }
}

/** The `DatabaseDO` holding a database's keys, as `OrgKeyService` reaches it. */
export function databaseKeyHolder(env: Env, orgId: string, databaseId: string): DatabaseKeyHolder {
  return env.DATABASE_DO.getByName(doNames.database(orgId, databaseId));
}
