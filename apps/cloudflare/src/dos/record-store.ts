import type { IdentityValue, RecordEnvelope } from "@flamingo/protocol";
import type { ScanSize } from "@flamingo/core";
import type { ColumnCodec, DataCodec } from "./data-codec.ts";

/**
 * A DatabaseDO's documents (`_records`). Every read and write of a document body or its actor
 * stamps goes through here, encoded by the database's {@link DataCodec}. SQL may select rows by
 * their plaintext columns (path, collection, id, owner, timestamps) but never by document content:
 * anything about the content is decided on decoded documents.
 */

export const RECORD_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _records (
    collection_path TEXT NOT NULL,
    collection_name TEXT NOT NULL,
    id TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    version INTEGER NOT NULL DEFAULT 1,
    data_json TEXT NOT NULL,
    owner_id TEXT,
    session_id TEXT,
    created_by_json TEXT,
    updated_by_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (collection_path, id)
  );
  CREATE INDEX IF NOT EXISTS idx_records_col_name ON _records (collection_name, id);
`;

/** A `_records` row as stored. */
export type RecordRow = {
  collection_path: string;
  collection_name: string;
  id: string;
  path: string;
  version: number;
  data_json: SqlStorageValue;
  owner_id: string | null;
  session_id: string | null;
  created_by_json: SqlStorageValue;
  updated_by_json: SqlStorageValue;
  created_at: string;
  updated_at: string;
};

/** A decoded document with its stored JSON text (whose size copies and templates measure). */
export interface StoredRecord {
  record: RecordEnvelope;
  collectionName: string;
  json: string;
}

/** A document's columns with plaintext bodies (checkpoint snapshots hold these). */
export interface PlainRecordRow {
  collection_path: string;
  collection_name: string;
  id: string;
  path: string;
  version: number;
  data_json: string;
  owner_id: string | null;
  session_id: string | null;
  created_by_json: string | null;
  updated_by_json: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * The stored size of a document's body, in bytes, as SQL over a `_records` row (read from the
 * row's header, without loading the body). For a plaintext row that is its JSON text in UTF-8;
 * for a sealed row (a database that encrypts its data), the envelope: the same JSON plus a fixed
 * header and tag of a few dozen bytes. The difference is constant per row and small next to the
 * documents a scan budget bounds, so one measure serves both, and rows of either kind can be
 * mixed (while a database is being re-encrypted).
 */
const STORED_BODY_BYTES = "octet_length(data_json)";

export class RecordStore {
  readonly #sql: SqlStorage;
  readonly #data: ColumnCodec;
  readonly #createdBy: ColumnCodec;
  readonly #updatedBy: ColumnCodec;

  constructor(sql: SqlStorage, codec: DataCodec) {
    this.#sql = sql;
    this.#data = codec.column("_records", "data_json");
    this.#createdBy = codec.column("_records", "created_by_json");
    this.#updatedBy = codec.column("_records", "updated_by_json");
  }

  /* ----------------------------- Reads ----------------------------- */

  getSync(path: string): RecordEnvelope | null {
    const row = this.#sql.exec<RecordRow>("SELECT * FROM _records WHERE path = ?", path).toArray()[0];
    return row ? this.#decode(row).record : null;
  }

  /**
   * Documents whose plaintext columns satisfy `condition` (SQL over `_records`, e.g.
   * `collection_path = ?`), in `orderBy` order, at most `limit`.
   */
  whereSync(condition: string, params: readonly SqlStorageValue[], options: { orderBy?: string; limit?: number } = {}): RecordEnvelope[] {
    return this.#select(condition, params, options).map((row) => this.#decode(row).record);
  }

  /**
   * How many documents satisfy `condition`, counting no further than `limit`, and the stored size
   * of their bodies ({@link STORED_BODY_BYTES}). It loads no body, so a caller can refuse a scan
   * that is too large before any body is loaded or decoded.
   */
  measureWhereSync(condition: string, params: readonly SqlStorageValue[], limit: number): ScanSize {
    return this.#sql
      .exec<{ documents: number; bytes: number }>(
        `SELECT COUNT(*) AS documents, COALESCE(SUM(b), 0) AS bytes
         FROM (SELECT ${STORED_BODY_BYTES} AS b FROM _records WHERE ${condition} LIMIT ${Math.floor(limit)})`,
        ...params,
      )
      .one();
  }

  /**
   * The size of candidates an index yields: `candidates` is a `SELECT` of `record_path` and
   * `entry_bytes` (the stored size of the index entry read with each, `0` if none). How many it
   * yields, counting no further than `limit`, and their stored bytes: each one's entry plus its
   * document's stored body. Like {@link measureWhereSync}, it loads no body.
   */
  measureCandidatesSync(candidates: string, params: readonly SqlStorageValue[], limit: number): ScanSize {
    return this.#sql
      .exec<{ documents: number; bytes: number }>(
        `SELECT COUNT(*) AS documents,
                COALESCE(SUM(c.entry_bytes + COALESCE((SELECT ${STORED_BODY_BYTES} FROM _records WHERE _records.path = c.record_path), 0)), 0) AS bytes
         FROM (${candidates} LIMIT ${Math.floor(limit)}) AS c`,
        ...params,
      )
      .one();
  }

  /** The documents at `paths` that exist, in that order. */
  atPathsSync(paths: Iterable<string>): RecordEnvelope[] {
    return [...paths].flatMap((path) => {
      const record = this.getSync(path);
      return record ? [record] : [];
    });
  }

  /** Up to `limit` documents after `afterPath`, in path order, with their stored JSON. */
  pageSync(afterPath: string, limit: number): StoredRecord[] {
    return this.#select("path > ?", [afterPath], { orderBy: "path", limit }).map((row) => this.#decode(row));
  }

  countSync(): number {
    return this.#sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _records").one().n;
  }

  /** Every document with plaintext columns, for a checkpoint snapshot. */
  plainRowsSync(): PlainRecordRow[] {
    return this.#sql
      .exec<RecordRow>("SELECT * FROM _records ORDER BY path")
      .toArray()
      .map((row) => ({
        ...row,
        data_json: this.#data.decodeText(row.path, row.data_json)!,
        created_by_json: this.#createdBy.decodeText(row.path, row.created_by_json),
        updated_by_json: this.#updatedBy.decodeText(row.path, row.updated_by_json),
      }));
  }

  /* ----------------------------- Writes ----------------------------- */

  /** Store a new document; `json` is `record.data` serialized (already measured by the caller). */
  insertSync(record: RecordEnvelope, collectionName: string, json: string): void {
    this.#sql.exec(
      `INSERT INTO _records
       (collection_path, collection_name, id, path, version, data_json, owner_id, session_id, created_by_json, updated_by_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.collection,
      collectionName,
      record.id,
      record.path,
      record.version,
      this.#data.encodeText(record.path, json),
      record.ownerId,
      record.sessionId,
      this.#createdBy.encodeJson(record.path, record.createdBy),
      this.#updatedBy.encodeJson(record.path, record.updatedBy),
      record.createdAt,
      record.updatedAt,
    );
  }

  /** Replace a document's body (and its `updatedBy` stamp, unless `undefined`). */
  updateSync(
    path: string,
    change: { version: number; json: string; updatedAt: string; updatedBy?: IdentityValue | null },
  ): void {
    const data = this.#data.encodeText(path, change.json);
    if (change.updatedBy === undefined) {
      this.#sql.exec("UPDATE _records SET version = ?, data_json = ?, updated_at = ? WHERE path = ?", change.version, data, change.updatedAt, path);
      return;
    }
    this.#sql.exec(
      "UPDATE _records SET version = ?, data_json = ?, updated_by_json = ?, updated_at = ? WHERE path = ?",
      change.version,
      data,
      this.#updatedBy.encodeJson(path, change.updatedBy),
      change.updatedAt,
      path,
    );
  }

  /** Store snapshot rows as they are (bodies encoded as the database encodes them now). */
  restoreSync(rows: readonly PlainRecordRow[]): void {
    for (const r of rows) {
      this.#sql.exec(
        `INSERT INTO _records
         (collection_path, collection_name, id, path, version, data_json, owner_id, session_id, created_by_json, updated_by_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        r.collection_path,
        r.collection_name,
        r.id,
        r.path,
        r.version,
        this.#data.encodeText(r.path, r.data_json),
        r.owner_id ?? null,
        r.session_id ?? null,
        this.#createdBy.encodeText(r.path, r.created_by_json ?? null),
        this.#updatedBy.encodeText(r.path, r.updated_by_json ?? null),
        r.created_at,
        r.updated_at,
      );
    }
  }

  deleteSync(path: string): void {
    this.#sql.exec("DELETE FROM _records WHERE path = ?", path);
  }

  deleteAllSync(): void {
    this.#sql.exec("DELETE FROM _records");
  }

  /* ----------------------------- Decoding ----------------------------- */

  #select(condition: string, params: readonly SqlStorageValue[], options: { orderBy?: string; limit?: number }): RecordRow[] {
    const order = options.orderBy ? ` ORDER BY ${options.orderBy}` : "";
    const limit = options.limit !== undefined ? ` LIMIT ${Math.floor(options.limit)}` : "";
    return this.#sql.exec<RecordRow>(`SELECT * FROM _records WHERE ${condition}${order}${limit}`, ...params).toArray();
  }

  #decode(row: RecordRow): StoredRecord {
    const json = this.#data.decodeText(row.path, row.data_json)!;
    return {
      json,
      collectionName: row.collection_name,
      record: {
        id: row.id,
        path: row.path,
        collection: row.collection_path,
        version: row.version,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        ownerId: row.owner_id,
        sessionId: row.session_id,
        createdBy: this.#createdBy.decodeJson<IdentityValue>(row.path, row.created_by_json),
        updatedBy: this.#updatedBy.decodeJson<IdentityValue>(row.path, row.updated_by_json),
        data: JSON.parse(json) as Record<string, unknown>,
      },
    };
  }
}
