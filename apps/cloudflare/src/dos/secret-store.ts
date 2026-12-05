import { FlamingoError } from "@flamingo/protocol";
import {
  decryptSecret,
  deriveSecretsKey,
  encryptSecret,
  secretFieldAad,
  type EncryptedSecret,
} from "@flamingo/core";

export const SECRET_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _secrets (
    record_path TEXT NOT NULL,
    field_path TEXT NOT NULL,
    iv TEXT NOT NULL,
    ct TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (record_path, field_path)
  );
`;

export interface SealedFieldSecret extends EncryptedSecret {
  fieldPath: string;
}

/**
 * Encrypted `$secret` values of one database, stored outside document data (documents hold
 * only `{ "$secret": true, "hint" }` markers). Values are bound to their record and field.
 */
export class SecretStore {
  #key: Promise<CryptoKey> | null = null;

  constructor(
    private readonly sql: SqlStorage,
    private readonly masterSecret: string | undefined,
    private readonly scope: () => { tenantId: string; databaseId: string },
  ) {}

  /** The database's encryption key; also usable for other per-database secrets (OAuth tokens). */
  key(): Promise<CryptoKey> {
    if (!this.masterSecret) {
      throw new FlamingoError(
        "INTERNAL_ERROR",
        "$secret values are unavailable: this deployment has no SECRETS_KEY configured.",
        { retryable: false, hint: "Set the SECRETS_KEY Worker secret (cf deploy --secrets-file <file>)." },
      );
    }
    if (!this.#key) {
      const { tenantId, databaseId } = this.scope();
      this.#key = deriveSecretsKey(this.masterSecret, tenantId, databaseId);
    }
    return this.#key;
  }

  /** Encrypt plaintexts for a record (async: call before the write transaction). */
  async seal(recordPath: string, writes: Array<{ fieldPath: string; plaintext: string }>): Promise<SealedFieldSecret[]> {
    if (writes.length === 0) return [];
    const key = await this.key();
    return Promise.all(
      writes.map(async (w) => ({
        fieldPath: w.fieldPath,
        ...(await encryptSecret(key, secretFieldAad(recordPath, w.fieldPath), w.plaintext)),
      })),
    );
  }

  /** Store sealed values and drop the record's secrets at any field not in `keepFieldPaths`. */
  storeSync(recordPath: string, sealed: SealedFieldSecret[], keepFieldPaths: string[], nowIso: string): void {
    const keep = new Set(keepFieldPaths);
    const stored = this.sql
      .exec<{ field_path: string }>("SELECT field_path FROM _secrets WHERE record_path = ?", recordPath)
      .toArray();
    for (const row of stored) {
      if (!keep.has(row.field_path)) {
        this.sql.exec("DELETE FROM _secrets WHERE record_path = ? AND field_path = ?", recordPath, row.field_path);
      }
    }
    for (const s of sealed) {
      this.sql.exec(
        `INSERT INTO _secrets (record_path, field_path, iv, ct, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(record_path, field_path) DO UPDATE SET iv = excluded.iv, ct = excluded.ct, updated_at = excluded.updated_at`,
        recordPath,
        s.fieldPath,
        s.iv,
        s.ct,
        nowIso,
      );
    }
  }

  deleteRecordSync(recordPath: string): void {
    this.sql.exec("DELETE FROM _secrets WHERE record_path = ?", recordPath);
  }

  /**
   * The sealed secrets of a record, read at once (synchronously), so a caller decrypting them
   * afterwards cannot mix values from different versions of the record.
   */
  snapshotSync(recordPath: string): Map<string, EncryptedSecret> {
    return new Map(
      this.sql
        .exec<{ field_path: string; iv: string; ct: string }>(
          "SELECT field_path, iv, ct FROM _secrets WHERE record_path = ?",
          recordPath,
        )
        .toArray()
        .map((r) => [r.field_path, { iv: r.iv, ct: r.ct }]),
    );
  }

  async decrypt(recordPath: string, fieldPath: string, sealed: EncryptedSecret): Promise<string> {
    return decryptSecret(await this.key(), secretFieldAad(recordPath, fieldPath), sealed);
  }
}
