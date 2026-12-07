import type { ColumnCodec } from "./data-codec.ts";

/**
 * A checkpoint's snapshot (what a rollback restores where the platform keeps no point-in-time
 * history, as in local development) stored in plain-text parts of at most {@link CHECKPOINT_PART_CHARS}:
 * SQLite refuses a value (or row) over 2 MB, and a snapshot holds every document, so one value
 * would make checkpoints fail for any database past that size. Legacy sealed BLOB parts and
 * `_checkpoints.snapshot_json` remain readable.
 */

export const CHECKPOINT_PARTS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _checkpoint_parts (
    checkpoint_id TEXT NOT NULL,
    part INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (checkpoint_id, part)
  );
`;

/** Each part's character count: well under SQLite's 2 MB value limit even for multi-byte UTF-8. */
export const CHECKPOINT_PART_BYTES = 1024 * 1024;
const CHECKPOINT_PART_CHARS = 512 * 1024;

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

  /** Store `snapshot` for `checkpointId` in plain text (in the caller's transaction). */
  writeSync(checkpointId: string, snapshot: unknown): void {
    const json = JSON.stringify(snapshot);
    for (let part = 0, start = 0; start < json.length || part === 0; part++, start += CHECKPOINT_PART_CHARS) {
      this.#sql.exec(
        "INSERT INTO _checkpoint_parts (checkpoint_id, part, data) VALUES (?, ?, ?)",
        checkpointId,
        part,
        json.slice(start, start + CHECKPOINT_PART_CHARS),
      );
    }
  }

  /** The snapshot stored for `checkpointId`, or `null` if it has no parts (a checkpoint from before parts). */
  readSync<T>(checkpointId: string): T | null {
    const rows = this.#sql
      .exec<{ part: number; data: string | ArrayBuffer }>("SELECT part, data FROM _checkpoint_parts WHERE checkpoint_id = ? ORDER BY part", checkpointId)
      .toArray();
    if (rows.length === 0) return null;
    if (rows.every((row) => typeof row.data === "string")) {
      const json = rows
        .map((row, i) => {
          if (row.part !== i) throw new Error(`Checkpoint '${checkpointId}' is missing part ${i} of its snapshot.`);
          return row.data as string;
        })
        .join("");
      return JSON.parse(json) as T;
    }
    const codec = this.#codec;
    const parts = rows.map((row, i) => {
      if (row.part !== i) throw new Error(`Checkpoint '${checkpointId}' is missing part ${i} of its snapshot.`);
      return typeof row.data === "string"
        ? utf8.encode(row.data)
        : codec.decodeLegacyBytes([checkpointId, row.part], row.data);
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
