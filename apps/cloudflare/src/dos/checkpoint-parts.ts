import type { ColumnCodec } from "./data-codec.ts";

/**
 * A checkpoint's snapshot (what a rollback restores where the platform keeps no point-in-time
 * history, as in local development) stored in sealed parts of at most {@link CHECKPOINT_PART_BYTES}:
 * SQLite refuses a value (or row) over 2 MB, and a snapshot holds every document, so one value
 * would make checkpoints fail for any database past that size. Checkpoints from before kept the
 * snapshot in `_checkpoints.snapshot_json`, which is still read.
 */

export const CHECKPOINT_PARTS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _checkpoint_parts (
    checkpoint_id TEXT NOT NULL,
    part INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (checkpoint_id, part)
  );
`;

/** Each part's plaintext size: well under SQLite's 2 MB value limit once sealed. */
export const CHECKPOINT_PART_BYTES = 1024 * 1024;

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder("utf-8", { fatal: true });

export class CheckpointParts {
  readonly #sql: SqlStorage;
  readonly #codec: ColumnCodec;

  /** `codec`: the codec of `_checkpoint_parts.data`. */
  constructor(sql: SqlStorage, codec: ColumnCodec) {
    this.#sql = sql;
    this.#codec = codec;
  }

  /** Store `snapshot` for `checkpointId` (in the caller's transaction). */
  writeSync(checkpointId: string, snapshot: unknown): void {
    const bytes = utf8.encode(JSON.stringify(snapshot));
    const codec = this.#codec;
    for (let part = 0, start = 0; start < bytes.byteLength || part === 0; part++, start += CHECKPOINT_PART_BYTES) {
      this.#sql.exec(
        "INSERT INTO _checkpoint_parts (checkpoint_id, part, data) VALUES (?, ?, ?)",
        checkpointId,
        part,
        codec.encodeBytes([checkpointId, part], bytes.subarray(start, start + CHECKPOINT_PART_BYTES)),
      );
    }
  }

  /** The snapshot stored for `checkpointId`, or `null` if it has no parts (a checkpoint from before parts). */
  readSync<T>(checkpointId: string): T | null {
    const rows = this.#sql
      .exec<{ part: number; data: ArrayBuffer }>("SELECT part, data FROM _checkpoint_parts WHERE checkpoint_id = ? ORDER BY part", checkpointId)
      .toArray();
    if (rows.length === 0) return null;
    const codec = this.#codec;
    const parts = rows.map((row, i) => {
      if (row.part !== i) throw new Error(`Checkpoint '${checkpointId}' is missing part ${i} of its snapshot.`);
      return codec.decodeBytes([checkpointId, row.part], row.data);
    });
    const joined = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let offset = 0;
    for (const p of parts) {
      joined.set(p, offset);
      offset += p.byteLength;
    }
    return JSON.parse(fromUtf8.decode(joined)) as T;
  }
}
