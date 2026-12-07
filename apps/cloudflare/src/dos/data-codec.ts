import { FlamingoError } from "@flamingo/protocol";
import type { DataKey } from "@flamingo/core";
import { envelopeKeyId, openValue } from "./record-cipher.ts";

/**
 * The storage seam for DatabaseDO columns holding document content or user-supplied text.
 * Every write stores plain text (or raw Float32 bytes for vectors). Reads return plain text
 * directly, and transparently decode any legacy AES-256-GCM BLOB envelopes written before
 * plaintext storage.
 */

export interface StoredTable {
  table: string;
  rowKey: readonly string[];
  columns: readonly string[];
}

export const STORED_TABLES: readonly StoredTable[] = [
  { table: "_records", rowKey: ["path"], columns: ["data_json", "created_by_json", "updated_by_json"] },
  { table: "_change_log", rowKey: ["seq"], columns: ["before_json", "after_json"] },
  { table: "_idempotency", rowKey: ["key"], columns: ["request_hash", "response_json"] },
  { table: "_checkpoints", rowKey: ["checkpoint_id"], columns: ["label", "snapshot_json"] },
  { table: "_sessions", rowKey: ["id"], columns: ["metadata_json"] },
  { table: "_live_subscriptions", rowKey: ["socket_id", "sub_id"], columns: ["query_hash", "filter_json"] },
  { table: "_live_sockets", rowKey: ["socket_id"], columns: ["auth_json"] },
  { table: "_assets", rowKey: ["id"], columns: ["filename"] },
  {
    table: "_audit_log",
    rowKey: ["id"],
    columns: ["resource_name", "actor_name", "agent_name", "actor_json", "details_json"],
  },
  { table: "_logs", rowKey: ["seq"], columns: ["message", "route", "actor_json", "details_json"] },
  { table: "_secret_requests", rowKey: ["id"], columns: ["label"] },
  { table: "_checkpoint_parts", rowKey: ["checkpoint_id", "part"], columns: ["data"] },
];

export const VECTOR_TABLE = { table: "_vector_entries", rowKey: ["record_path", "field"], column: "vec_blob" } as const;

/** The data keys used to open any legacy sealed envelopes (made ready beforehand by `prepareAll()`). */
export interface SealingKeys {
  keySync(keyId: string): DataKey;
}

export type RowKey = string | number | readonly (string | number)[];

function bytesOf(stored: ArrayBuffer | ArrayBufferView): Uint8Array {
  return stored instanceof ArrayBuffer ? new Uint8Array(stored) : new Uint8Array(stored.buffer, stored.byteOffset, stored.byteLength);
}

const fromUtf8 = new TextDecoder();

export class DataCodec {
  readonly #keys: SealingKeys;
  readonly #columns = new Map<string, ColumnCodec>();
  readonly vectors: VectorCodec;

  constructor(keys: SealingKeys) {
    this.#keys = keys;
    this.vectors = new VectorCodec(this);
  }

  column(table: string, column: string): ColumnCodec {
    const id = `${table}.${column}`;
    let codec = this.#columns.get(id);
    if (!codec) {
      if (!STORED_TABLES.some((t) => t.table === table && t.columns.includes(column))) {
        throw new Error(`${id} is not a registered column: add it to STORED_TABLES.`);
      }
      codec = new ColumnCodec(this, table, column);
      this.#columns.set(id, codec);
    }
    return codec;
  }

  /** Open a legacy sealed envelope for `location`, with the data key it names. */
  openSync(location: string, envelope: Uint8Array): Uint8Array {
    const key = this.#keys.keySync(envelopeKeyId(envelope, location));
    return openValue(key.subkeyBytes("records"), location, envelope);
  }
}

/** One column: writes plain text; reads plain text or legacy sealed BLOBs. */
export class ColumnCodec {
  constructor(
    private readonly codec: DataCodec,
    readonly table: string,
    readonly column: string,
  ) {}

  #location(row: RowKey): string {
    const key = typeof row === "object" ? row.join("\u0000") : String(row);
    return `${this.table}\u0000${this.column}\u0000${key}`;
  }

  /** Store `text` in plain text (`null` stays `NULL`). */
  encodeText(_row: RowKey, text: string | null | undefined): SqlStorageValue {
    return text ?? null;
  }

  /** Read `text` from `row`, plain text or legacy sealed BLOB. */
  decodeText(row: RowKey, stored: SqlStorageValue | ArrayBufferView | undefined): string | null {
    if (stored === null || stored === undefined) return null;
    if (typeof stored === "string") return stored;
    if (typeof stored === "number") return String(stored);
    return fromUtf8.decode(this.codec.openSync(this.#location(row), bytesOf(stored)));
  }

  /** Decode a legacy sealed BLOB stored in `row` as raw bytes. */
  decodeLegacyBytes(row: RowKey, stored: ArrayBuffer | ArrayBufferView): Uint8Array {
    return this.codec.openSync(this.#location(row), bytesOf(stored));
  }

  /** Store a JSON value in plain text (`null` / `undefined` are `NULL`). */
  encodeJson(_row: RowKey, value: unknown): SqlStorageValue {
    return value === null || value === undefined ? null : JSON.stringify(value);
  }

  decodeJson<T>(row: RowKey, stored: SqlStorageValue | ArrayBufferView | undefined): T | null {
    const text = this.decodeText(row, stored);
    return text === null ? null : (JSON.parse(text) as T);
  }
}

/** Vector index entries (`_vector_entries.vec_blob`), stored as raw Float32 bytes. */
export class VectorCodec {
  constructor(private readonly codec: DataCodec) {}

  #location(recordPath: string, field: string): string {
    return `${VECTOR_TABLE.table}\u0000${VECTOR_TABLE.column}\u0000${recordPath}\u0000${field}`;
  }

  encode(_recordPath: string, _field: string, vector: Uint8Array): ArrayBuffer {
    return vector.buffer.slice(vector.byteOffset, vector.byteOffset + vector.byteLength) as ArrayBuffer;
  }

  decode(recordPath: string, field: string, stored: ArrayBuffer | ArrayBufferView, dimensions: number): Uint8Array {
    const raw = bytesOf(stored);
    const expected = dimensions * 4;
    if (raw.byteLength === expected) return raw;
    // Fallback for any legacy sealed vector blob encountered before reindex completes.
    const opened = this.codec.openSync(this.#location(recordPath, field), raw);
    if (opened.byteLength !== expected) {
      throw new FlamingoError("INTERNAL_ERROR", `Vector entry '${recordPath}' (${field}) does not have ${dimensions} dimensions.`, { retryable: false });
    }
    return opened;
  }
}
