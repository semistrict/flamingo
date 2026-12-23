import { secretHint } from "@flamingo/protocol";
import { secretFieldAad } from "@flamingo/core";
import type { DatabaseKeyring, SealedValue } from "./database-keyring.ts";

export const SECRET_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _secrets (
    record_path TEXT NOT NULL,
    field_path TEXT NOT NULL,
    key_id TEXT NOT NULL,
    iv TEXT NOT NULL,
    ct TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    hint TEXT,
    PRIMARY KEY (record_path, field_path)
  );
`;

export const SECRET_COLUMN_MIGRATIONS: ReadonlyArray<readonly [string, string, string]> = [
  ["_secrets", "hint", "TEXT"],
];

export interface SealedFieldSecret extends SealedValue {
  fieldPath: string;
  hint: string;
}

/**
 * Encrypted `$secret` values of one database (solely for outside APIs in `_site_apis`
 * and one-time `_secret_requests`). Values are sealed with the database's data key
 * (`secrets` subkey) and bound to their API path and field.
 */
export class SecretStore {
  constructor(
    private readonly sql: SqlStorage,
    private readonly keyring: DatabaseKeyring,
  ) {}

  /** Encrypt plaintexts for an API path (async: call before the write transaction). */
  async seal(recordPath: string, writes: Array<{ fieldPath: string; plaintext: string }>): Promise<SealedFieldSecret[]> {
    if (writes.length === 0) return [];
    return Promise.all(
      writes.map(async (w) => ({
        fieldPath: w.fieldPath,
        hint: secretHint(w.plaintext),
        ...(await this.keyring.seal("secrets", secretFieldAad(recordPath, w.fieldPath), w.plaintext)),
      })),
    );
  }

  /** Store or replace a single sealed secret field synchronously inside a transaction. */
  setFieldSync(recordPath: string, sealed: SealedFieldSecret, nowIso: string): void {
    this.sql.exec(
      `INSERT INTO _secrets (record_path, field_path, key_id, iv, ct, updated_at, hint) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(record_path, field_path) DO UPDATE SET key_id = excluded.key_id, iv = excluded.iv, ct = excluded.ct,
         updated_at = excluded.updated_at, hint = excluded.hint`,
      recordPath,
      sealed.fieldPath,
      sealed.keyId,
      sealed.iv,
      sealed.ct,
      nowIso,
      sealed.hint,
    );
  }

  /** Drop any stored secrets for `recordPath` whose `field_path` is not in `keepFieldPaths`. */
  pruneFieldsSync(recordPath: string, keepFieldPaths: Iterable<string>): void {
    const keep = new Set(keepFieldPaths);
    const stored = this.sql
      .exec<{ field_path: string }>("SELECT field_path FROM _secrets WHERE record_path = ?", recordPath)
      .toArray();
    for (const row of stored) {
      if (!keep.has(row.field_path)) {
        this.sql.exec("DELETE FROM _secrets WHERE record_path = ? AND field_path = ?", recordPath, row.field_path);
      }
    }
  }

  deleteRecordSync(recordPath: string): void {
    this.sql.exec("DELETE FROM _secrets WHERE record_path = ?", recordPath);
  }

  /**
   * The sealed secrets of an API path, read at once (synchronously), so a caller decrypting them
   * afterwards cannot mix values from different revisions.
   */
  snapshotSync(recordPath: string): Map<string, SealedValue> {
    return new Map(
      this.sql
        .exec<{ field_path: string; key_id: string; iv: string; ct: string }>(
          "SELECT field_path, key_id, iv, ct FROM _secrets WHERE record_path = ?",
          recordPath,
        )
        .toArray()
        .map((r) => [r.field_path, { keyId: r.key_id, iv: r.iv, ct: r.ct }]),
    );
  }

  /** Masked metadata (`hint` and `setAt`) for every stored secret field on `recordPath`. */
  hintsSync(recordPath: string): Map<string, { hint: string; setAt: string }> {
    return new Map(
      this.sql
        .exec<{ field_path: string; hint: string | null; updated_at: string }>(
          "SELECT field_path, hint, updated_at FROM _secrets WHERE record_path = ?",
          recordPath,
        )
        .toArray()
        .map((r) => [r.field_path, { hint: r.hint ?? "…", setAt: r.updated_at }]),
    );
  }

  async decrypt(recordPath: string, fieldPath: string, sealed: SealedValue): Promise<string> {
    return this.keyring.open("secrets", secretFieldAad(recordPath, fieldPath), sealed);
  }
}
