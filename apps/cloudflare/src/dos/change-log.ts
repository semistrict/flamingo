import type { RecordEnvelope } from "@flamingo/protocol";
import type { ColumnCodec, DataCodec } from "./data-codec.ts";

/**
 * A DatabaseDO's recent changes (`_change_log`), one per committed `seq`: the document before and
 * after, for LiveQuery and `records_watch` replay. Bodies are encoded by the database's codec.
 */

export const CHANGE_LOG_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _change_log (
    seq INTEGER PRIMARY KEY,
    collection_path TEXT NOT NULL,
    collection_name TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    ts INTEGER NOT NULL
  );
`;

/** How many changes are kept for replay. */
export const CHANGE_LOG_KEEP = 500;

export interface ChangeLogEntry {
  seq: number;
  collectionPath: string;
  collectionName: string;
  before: RecordEnvelope | null;
  after: RecordEnvelope | null;
}

type ChangeRow = {
  seq: number;
  collection_path: string;
  collection_name: string;
  before_json: SqlStorageValue;
  after_json: SqlStorageValue;
};

export class ChangeLog {
  readonly #sql: SqlStorage;
  readonly #before: ColumnCodec;
  readonly #after: ColumnCodec;

  constructor(sql: SqlStorage, codec: DataCodec) {
    this.#sql = sql;
    this.#before = codec.column("_change_log", "before_json");
    this.#after = codec.column("_change_log", "after_json");
  }

  /** Record the change committed as `seq`, compacting older changes now and then. */
  appendSync(entry: ChangeLogEntry): void {
    this.#sql.exec(
      `INSERT INTO _change_log (seq, collection_path, collection_name, before_json, after_json, ts)
       VALUES (?, ?, ?, ?, ?, ?)`,
      entry.seq,
      entry.collectionPath,
      entry.collectionName,
      this.#before.encodeJson(entry.seq, entry.before),
      this.#after.encodeJson(entry.seq, entry.after),
      Date.now(),
    );
    if (entry.seq % 100 === 0 && entry.seq > CHANGE_LOG_KEEP) {
      this.#sql.exec("DELETE FROM _change_log WHERE seq <= ?", entry.seq - CHANGE_LOG_KEEP);
    }
  }

  /** The oldest change still kept (`null` when there is none). */
  minSeqSync(): number | null {
    return this.#sql.exec<{ min_seq: number | null }>("SELECT MIN(seq) AS min_seq FROM _change_log").one().min_seq;
  }

  /** Changes after `afterSeq` up to `uptoSeq`, in order. */
  rangeSync(afterSeq: number, uptoSeq: number): ChangeLogEntry[] {
    return this.#sql
      .exec<ChangeRow>(
        "SELECT seq, collection_path, collection_name, before_json, after_json FROM _change_log WHERE seq > ? AND seq <= ? ORDER BY seq ASC",
        afterSeq,
        uptoSeq,
      )
      .toArray()
      .map((row) => ({
        seq: row.seq,
        collectionPath: row.collection_path,
        collectionName: row.collection_name,
        before: this.#before.decodeJson<RecordEnvelope>(row.seq, row.before_json),
        after: this.#after.decodeJson<RecordEnvelope>(row.seq, row.after_json),
      }));
  }
}
