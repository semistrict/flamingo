import { continueAfter, exceededScanLimit, orderedEntriesFor, type OrderedPosition, type OrderedRead, type PreparedRulesBundle, type ScanLimitReason } from "@flamingo/core";
import type { FlamingoError, RecordEnvelope } from "@flamingo/protocol";
import type { RecordStore } from "./record-store.ts";

/**
 * A DatabaseDO's ordered indexes (`indexes` in flamingo.jsonc): one entry per document and index,
 * under a key that sorts as query results do (`packages/core/src/ordered-index.ts`).
 */

export const ORDERED_INDEX_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _ordered_entries (
    index_name TEXT NOT NULL,
    scope TEXT NOT NULL,
    key BLOB NOT NULL,
    record_path TEXT NOT NULL,
    PRIMARY KEY (index_name, scope, key, record_path)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_ordered_entries_rec ON _ordered_entries (record_path);
`;

/** An entry read in order, with the stored size of its document's body. */
interface OrderedRow extends OrderedPosition {
  bytes: number;
}

export class OrderedIndex {
  readonly #sql: SqlStorage;
  readonly #rules: () => PreparedRulesBundle;

  constructor(deps: { sql: SqlStorage; rules(): PreparedRulesBundle }) {
    this.#sql = deps.sql;
    this.#rules = deps.rules;
  }

  /** Write a document's entries under the indexes now declared, in place of its earlier ones. */
  writeSync(record: RecordEnvelope, collectionName: string): void {
    this.deleteSync(record.path);
    for (const { index, scope, key } of orderedEntriesFor(record, collectionName, this.#rules().indexes)) {
      this.#sql.exec("INSERT INTO _ordered_entries (index_name, scope, key, record_path) VALUES (?, ?, ?, ?)", index, scope, blob(key), record.path);
    }
  }

  deleteSync(docPath: string): void {
    this.#sql.exec("DELETE FROM _ordered_entries WHERE record_path = ?", docPath);
  }

  deleteAllSync(): void {
    this.#sql.exec("DELETE FROM _ordered_entries");
  }

  /** The next `limit` entries of a read, in the query's order. It loads no document. */
  rowsSync(read: OrderedRead, limit: number): OrderedRow[] {
    const conditions = ["index_name = ?", "scope = ?", "key >= ?"];
    const params: SqlStorageValue[] = [read.index, read.scope, blob(read.from)];
    if (read.to) {
      conditions.push("key < ?");
      params.push(blob(read.to));
    }
    if (read.after) {
      conditions.push("(key <> ? OR record_path > ?)");
      params.push(blob(read.after.key), read.after.path);
    }
    return this.#sql
      .exec<{ key: ArrayBuffer; record_path: string; bytes: number | null }>(
        `SELECT key, record_path, (SELECT octet_length(data_json) FROM _records WHERE path = record_path) AS bytes
         FROM _ordered_entries WHERE ${conditions.join(" AND ")}
         ORDER BY key ${read.reverse ? "DESC" : "ASC"}, record_path ASC LIMIT ${Math.floor(limit)}`,
        ...params,
      )
      .toArray()
      .map((row) => ({ key: new Uint8Array(row.key), path: row.record_path, bytes: row.bytes ?? 0 }));
  }
}

function blob(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** Most entries read at once while a query's filters keep dropping what its index yields. */
const MAX_BATCH = 500;

/**
 * A query's candidates in its order, loaded only as far as its reader goes, and never past the
 * scan limits.
 */
export class OrderedCandidates {
  rowsScanned = 0;
  bytesScanned = 0;
  readonly indexUsed: string;
  readonly #read: OrderedRead;
  readonly #index: Pick<OrderedIndex, "rowsSync">;
  readonly #records: Pick<RecordStore, "atPathsSync">;
  readonly #limitExceeded: (indexUsed: string, reason: ScanLimitReason) => FlamingoError;
  #stoppedBy: ScanLimitReason | null = null;

  constructor(deps: {
    read: OrderedRead;
    index: Pick<OrderedIndex, "rowsSync">;
    records: Pick<RecordStore, "atPathsSync">;
    /** The error of a query that needs more than the scan limits allow. */
    limitExceeded(indexUsed: string, reason: ScanLimitReason): FlamingoError;
  }) {
    this.#read = deps.read;
    this.#index = deps.index;
    this.#records = deps.records;
    this.#limitExceeded = deps.limitExceeded;
    this.indexUsed = `ordered_index(${deps.read.index})`;
  }

  /** Batches of candidates, `first` of them and then more at a time, until there are none or a scan limit is reached. */
  *batchesSync(first: number): Generator<RecordEnvelope[]> {
    let read = this.#read;
    for (let size = Math.min(first, MAX_BATCH); ; size = Math.min(size * 2, MAX_BATCH)) {
      const rows = this.#index.rowsSync(read, size);
      const paths: string[] = [];
      for (const { path, bytes } of rows) {
        this.#stoppedBy = exceededScanLimit({ documents: this.rowsScanned + 1, bytes: this.bytesScanned + bytes });
        if (this.#stoppedBy) break;
        this.rowsScanned += 1;
        this.bytesScanned += bytes;
        paths.push(path);
      }
      if (paths.length > 0) yield this.#records.atPathsSync(paths);
      if (this.#stoppedBy || rows.length < size) return;
      read = continueAfter(read, rows.at(-1)!);
    }
  }

  /** Throw if a scan limit, rather than the last candidate, is what ended the batches. */
  assertAllRead(): void {
    if (this.#stoppedBy) throw this.#limitExceeded(this.indexUsed, this.#stoppedBy);
  }
}
