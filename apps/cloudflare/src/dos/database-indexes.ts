import { FlamingoError, isReservedPath, type RecordEnvelope } from "@flamingo/protocol";
import {
  encodeFloat32Vector,
  extractFullTextValue,
  extractIndexEntries,
  INDEX_FORMAT_VERSION,
  ORDERED_INDEX_FORMAT_VERSION,
  extractRefs,
  extractVectorValue,
  type PreparedRulesBundle,
  fullTextFieldsFor,
  indexedFieldsFor,
  vectorFieldsFor,
} from "@flamingo/core";
import type { OrderedIndex } from "./ordered-index.ts";
import type { StoredRecord } from "./record-store.ts";

export const INDEX_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _index_entries (
    collection_path TEXT NOT NULL,
    collection_name TEXT NOT NULL,
    field TEXT NOT NULL,
    val_type INTEGER NOT NULL,
    val_num REAL,
    val_text TEXT,
    record_id TEXT NOT NULL,
    record_path TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_entries_col_field
    ON _index_entries (collection_path, field, val_type, val_num, val_text);
  CREATE INDEX IF NOT EXISTS idx_entries_cg_field
    ON _index_entries (collection_name, field, val_type, val_num, val_text);
  CREATE INDEX IF NOT EXISTS idx_entries_rec ON _index_entries (record_path);

  CREATE TABLE IF NOT EXISTS _refs (
    from_path TEXT NOT NULL,
    field_path TEXT NOT NULL,
    to_path TEXT NOT NULL,
    on_delete TEXT NOT NULL,
    PRIMARY KEY (from_path, field_path, to_path)
  );
  CREATE INDEX IF NOT EXISTS idx_refs_target ON _refs (to_path);
`;

export const VECTOR_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _vector_entries (
    record_path TEXT NOT NULL,
    collection_path TEXT NOT NULL,
    collection_name TEXT NOT NULL,
    field TEXT NOT NULL,
    dimensions INTEGER NOT NULL,
    metric TEXT NOT NULL,
    vec_blob BLOB NOT NULL,
    PRIMARY KEY (record_path, field)
  );
  CREATE INDEX IF NOT EXISTS idx_vec_col_field ON _vector_entries (collection_path, field);
  CREATE INDEX IF NOT EXISTS idx_vec_cg_field ON _vector_entries (collection_name, field);
`;

export const FULL_TEXT_TABLE_SQL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS _fts_entries USING fts5(
    record_path UNINDEXED,
    collection_path UNINDEXED,
    collection_name UNINDEXED,
    field UNINDEXED,
    content,
    tokenize='unicode61'
  );
`;

/** What the full-text index holds for a bundle's settings, comparable across bundles. */
function fullTextIndexSettings(bundle: PreparedRulesBundle): Array<{ match: string; fields: string[] }> {
  return bundle.fullTextFields.map(({ match, fields }) => ({ match, fields }));
}

export function indexSignature(bundle: PreparedRulesBundle): string {
  return JSON.stringify([bundle.indexedFields, fullTextIndexSettings(bundle), bundle.vectorFields, bundle.indexes]);
}

export interface DatabaseIndexDependencies {
  sql: SqlStorage;
  rules(): PreparedRulesBundle;
  ftsAvailable(): boolean;
}

/** Maintains derived entries synchronously in the transaction that changes the record or rules. */
export class DatabaseIndexes {
  constructor(
    private readonly deps: DatabaseIndexDependencies & {
      ordered: Pick<OrderedIndex, "writeSync" | "deleteSync" | "deleteAllSync">;
    },
  ) {}

  /**
   * The `index_format` the index entries must have to be used. Only a database that declares
   * ordered indexes needs entries of their format, so only it rebuilds for a new one.
   */
  expectedIndexFormatSync(): string {
    const ordered = this.deps.rules().indexes.length > 0 ? `+ordered${ORDERED_INDEX_FORMAT_VERSION}` : "";
    return `${INDEX_FORMAT_VERSION}${ordered}`;
  }

  /** What the full-text entries must have been built for to be used: this format version and the entries. */
  expectedFullTextSync(): string {
    const bundle = this.deps.rules();
    return `${INDEX_FORMAT_VERSION}:${JSON.stringify(fullTextIndexSettings(bundle))}`;
  }

  /** Delete every index entry: one statement per table (see `IndexRebuild.resetSync`). */
  deleteIndexEntriesSync(): void {
    this.deps.sql.exec("DELETE FROM _index_entries");
    this.deps.sql.exec("DELETE FROM _vector_entries");
    this.deps.ordered.deleteAllSync();
    if (this.deps.ftsAvailable()) this.deps.sql.exec("DELETE FROM _fts_entries");
  }

  /** Rewrite one record's index entries under the active field settings. */
  reindexRecordSync({ record, collectionName }: StoredRecord): void {
    this.writeEntriesSync(record, collectionName, "rebuild");
  }

  /** Index a document as just written, in the transaction that writes it. */
  writeRecordSync(record: RecordEnvelope, collectionName: string): void {
    this.writeEntriesSync(record, collectionName, "write");

    this.deps.sql.exec("DELETE FROM _refs WHERE from_path = ?", record.path);
    for (const ref of extractRefs(record.data)) {
      this.deps.sql.exec(
        "INSERT OR REPLACE INTO _refs (from_path, field_path, to_path, on_delete) VALUES (?, ?, ?, ?)",
        record.path,
        ref.fieldPath,
        ref.targetPath,
        ref.onDelete,
      );
    }
  }

  deleteRecordSync(docPath: string): void {
    this.deps.sql.exec("DELETE FROM _index_entries WHERE record_path = ?", docPath);
    this.deps.ordered.deleteSync(docPath);
    if (this.deps.ftsAvailable()) {
      this.deps.sql.exec("DELETE FROM _fts_entries WHERE record_path = ?", docPath);
    }
    this.deps.sql.exec("DELETE FROM _vector_entries WHERE record_path = ?", docPath);
    this.deps.sql.exec("DELETE FROM _refs WHERE from_path = ? OR to_path = ?", docPath, docPath);
  }

  /** Each source is affected once, by its strongest policy, regardless of field count. */
  incomingDeleteActionsSync(docPath: string) {
    const actions = this.deps.sql.exec<{ from_path: string; policy: string }>(
      `SELECT from_path, CASE
         WHEN MAX(on_delete = 'restrict') THEN 'restrict'
         WHEN MAX(on_delete = 'cascade') THEN 'cascade'
         ELSE 'nullify' END AS policy
       FROM _refs WHERE to_path = ? AND on_delete IN ('restrict', 'cascade', 'nullify')
       GROUP BY from_path`,
      docPath,
    ).toArray();
    const restricted = actions.filter((action) => action.policy === "restrict");
    if (restricted.length) {
      throw new FlamingoError(
        "REF_RESTRICTED",
        `Cannot delete '${docPath}' because ${restricted.length} record(s) reference it with $onDelete='restrict'.`,
        { details: { referencingPaths: restricted.map((r) => r.from_path) } },
      );
    }
    // Built-in documents must never change as a side effect of deleting another document.
    return actions.filter((action) => !isReservedPath(action.from_path));
  }

  snapshotRefsSync() {
    return this.deps.sql.exec("SELECT * FROM _refs").toArray();
  }

  clearRefsSync(): void {
    this.deps.sql.exec("DELETE FROM _refs");
  }

  restoreRefsSync(refs: readonly Record<string, SqlStorageValue>[]): void {
    for (const ref of refs) {
      this.deps.sql.exec(
        `INSERT INTO _refs (from_path, field_path, to_path, on_delete) VALUES (?, ?, ?, ?)`,
        ref.from_path,
        ref.field_path,
        ref.to_path,
        ref.on_delete,
      );
    }
  }

  /** Entries per collection and indexed field, or ordered index. */
  summarySync() {
    return this.deps.sql
      .exec<{ collection_path: string; field: string; entries: number }>(
        `SELECT collection_path, field, COUNT(*) AS entries
         FROM _index_entries
         GROUP BY collection_path, field
         UNION ALL
         SELECT scope, index_name, COUNT(*) FROM _ordered_entries GROUP BY scope, index_name
         ORDER BY collection_path ASC, entries DESC
         LIMIT 100`,
      )
      .toArray()
      .map((idx) => ({
        collectionPath: idx.collection_path,
        field: idx.field,
        entries: Number(idx.entries),
      }));
  }

  private writeEntriesSync(record: RecordEnvelope, collectionName: string, mode: "write" | "rebuild"): void {
    this.writeScalarIndexesSync(record.collection, collectionName, record.id, record.path, record.data);
    this.deps.ordered.writeSync(record, collectionName);
    this.writeSearchAndVectorIndexesSync(record.collection, collectionName, record.path, record.data, mode);
  }

  private writeScalarIndexesSync(
    collectionPath: string,
    collectionName: string,
    id: string,
    docPath: string,
    data: Record<string, unknown>,
  ): void {
    this.deps.sql.exec("DELETE FROM _index_entries WHERE record_path = ?", docPath);
    const bundle = this.deps.rules();
    for (const entry of extractIndexEntries(data, indexedFieldsFor(bundle.indexedFields, docPath))) {
      this.deps.sql.exec(
        `INSERT INTO _index_entries (collection_path, collection_name, field, val_type, val_num, val_text, record_id, record_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        collectionPath,
        collectionName,
        entry.field,
        entry.valType,
        entry.valNum,
        entry.valText,
        id,
        docPath,
      );
    }
  }

  private writeSearchAndVectorIndexesSync(
    collectionPath: string,
    collectionName: string,
    docPath: string,
    data: Record<string, unknown>,
    mode: "write" | "rebuild",
  ): void {
    const bundle = this.deps.rules();

    // 1. Opt-in Full-Text Search (FTS5): the fields its owner allowlisted to be stored unencrypted
    //    (see full-text-encryption.ts for exactly what an entry stores).
    if (this.deps.ftsAvailable()) {
      this.deps.sql.exec("DELETE FROM _fts_entries WHERE record_path = ?", docPath);
      for (const field of fullTextFieldsFor(bundle.fullTextFields, docPath)) {
        const text = extractFullTextValue(data, field);
        if (text) {
          this.deps.sql.exec(
            `INSERT INTO _fts_entries (record_path, collection_path, collection_name, field, content)
             VALUES (?, ?, ?, ?, ?)`,
            docPath,
            collectionPath,
            collectionName,
            field,
            text,
          );
        }
      }
    }

    // 2. Opt-in Vector Similarity Index (Float32 BLOB)
    this.deps.sql.exec("DELETE FROM _vector_entries WHERE record_path = ?", docPath);
    for (const [field, spec] of Object.entries(vectorFieldsFor(bundle.vectorFields, docPath))) {
      let vec: number[] | null;
      try {
        vec = extractVectorValue(data, field, spec);
      } catch (error) {
        // Existing data may predate this field's schema. Keep indexing its valid siblings.
        if (mode === "rebuild" && error instanceof FlamingoError && error.code === "INVALID_QUERY") continue;
        throw error;
      }
      if (vec) {
        const bytes = encodeFloat32Vector(vec);
        const blob = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        this.deps.sql.exec(
          `INSERT OR REPLACE INTO _vector_entries
           (record_path, collection_path, collection_name, field, dimensions, metric, vec_blob)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          docPath,
          collectionPath,
          collectionName,
          field,
          spec.dimensions,
          spec.metric,
          blob,
        );
      }
    }
  }
}
