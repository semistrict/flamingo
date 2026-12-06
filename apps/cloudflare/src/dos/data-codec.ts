import { FlamingoError } from "@flamingo/protocol";
import type { DataKey, IndexKeyHasher } from "@flamingo/core";
import { envelopeKeyId, keyedHash, openValue, sealValue } from "./record-cipher.ts";

/**
 * The storage seam for every DatabaseDO column that holds document content or user-supplied text:
 * values are encoded on write and decoded on read here, and nowhere else. A database that does not
 * encrypt its data stores plaintext exactly as before (TEXT); one that does seals each value with
 * its data key's `records` subkey (a BLOB envelope, see `record-cipher.ts`). Reads dispatch per
 * row on the stored type, so plaintext rows, rows sealed under older data keys and current rows
 * coexist in one table.
 */

/** Columns of one table that are encrypted, and the columns identifying a row. */
export interface EncryptedTable {
  table: string;
  /** Columns identifying a row: its location, which sealed values are bound to. */
  rowKey: readonly string[];
  /** TEXT columns holding document content or user-supplied text. */
  columns: readonly string[];
}

/**
 * Every encrypted TEXT column of a DatabaseDO. Everything not listed here stays plaintext: ids,
 * paths, collection names, versions, counters, timestamps, sizes, owner and session ids, `$ref`
 * edges, roles, rules and field settings, and values already sealed on their own (`_secrets`,
 * `_api_connections`, identity and session keys). Encrypted index values (`_index_entries`) are
 * keyed hashes, not sealed values; vectors are {@link ENCRYPTED_VECTORS}.
 */
export const ENCRYPTED_TABLES: readonly EncryptedTable[] = [
  { table: "_records", rowKey: ["path"], columns: ["data_json", "created_by_json", "updated_by_json"] },
  { table: "_change_log", rowKey: ["seq"], columns: ["before_json", "after_json"] },
  // The request hash is a digest of the request, document data included: stored sealed, so it
  // cannot be compared with a guessed document without the data key.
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
];

/** Vector index entries: Float32 BLOBs, sealed into an envelope BLOB when the database encrypts. */
export const ENCRYPTED_VECTORS = { table: "_vector_entries", rowKey: ["record_path", "field"], column: "vec_blob" } as const;

/** The data keys values are sealed with: the current one, and any by id (made ready beforehand). */
export interface SealingKeys {
  currentSync(): DataKey;
  keySync(keyId: string): DataKey;
}

/** A row's identity: its {@link EncryptedTable.rowKey} values. */
export type RowKey = string | number | readonly (string | number)[];

function bytesOf(stored: ArrayBuffer | ArrayBufferView): Uint8Array {
  return stored instanceof ArrayBuffer ? new Uint8Array(stored) : new Uint8Array(stored.buffer, stored.byteOffset, stored.byteLength);
}

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

export class DataCodec {
  readonly #keys: SealingKeys;
  readonly #encrypting: () => boolean;
  readonly #columns = new Map<string, ColumnCodec>();
  readonly vectors: VectorCodec;

  constructor(deps: {
    keys: SealingKeys;
    /** Whether the database encrypts its data (new values are sealed). */
    encrypting(): boolean;
  }) {
    this.#keys = deps.keys;
    this.#encrypting = deps.encrypting;
    this.vectors = new VectorCodec(this);
  }

  /** The codec of a column listed in {@link ENCRYPTED_TABLES} (any other column is a programming error). */
  column(table: string, column: string): ColumnCodec {
    const id = `${table}.${column}`;
    let codec = this.#columns.get(id);
    if (!codec) {
      if (!ENCRYPTED_TABLES.some((t) => t.table === table && t.columns.includes(column))) {
        throw new Error(`${id} is not an encrypted column: add it to ENCRYPTED_TABLES.`);
      }
      codec = new ColumnCodec(this, table, column);
      this.#columns.set(id, codec);
    }
    return codec;
  }

  encryptingSync(): boolean {
    return this.#encrypting();
  }

  /** Seal `plaintext` for `location` when the database encrypts its data; otherwise `null`. */
  sealSync(location: string, plaintext: Uint8Array): ArrayBuffer | null {
    if (!this.#encrypting()) return null;
    const key = this.#keys.currentSync();
    return sealValue(key.subkeyBytes("records"), key.keyId, location, plaintext).buffer;
  }

  /** Open an envelope sealed for `location`, with the data key it names. */
  openSync(location: string, envelope: Uint8Array): Uint8Array {
    const key = this.#keys.keySync(envelopeKeyId(envelope, location));
    return openValue(key.subkeyBytes("records"), location, envelope);
  }

  /** The keyed hash an encrypting database's index stores, under data key `keyId`'s `index` subkey. */
  indexHasher(keyId: string): IndexKeyHasher {
    const key = this.#keys.keySync(keyId).subkeyBytes("index");
    return (canonical) => keyedHash(key, canonical);
  }
}

/** One encrypted TEXT column: plaintext TEXT, or a sealed BLOB. */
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

  /** The stored form of `text` in `row` (`null` stays `NULL`). */
  encodeText(row: RowKey, text: string | null | undefined): SqlStorageValue {
    if (text === null || text === undefined) return null;
    return this.codec.sealSync(this.#location(row), utf8.encode(text)) ?? text;
  }

  /** The text stored in `row`, whichever form it is in. */
  decodeText(row: RowKey, stored: SqlStorageValue | ArrayBufferView | undefined): string | null {
    if (stored === null || stored === undefined) return null;
    if (typeof stored === "string") return stored;
    if (typeof stored === "number") return String(stored);
    return fromUtf8.decode(this.codec.openSync(this.#location(row), bytesOf(stored)));
  }

  /** The stored form of a JSON value in `row` (`null` / `undefined` are `NULL`). */
  encodeJson(row: RowKey, value: unknown): SqlStorageValue {
    return value === null || value === undefined ? null : this.encodeText(row, JSON.stringify(value));
  }

  decodeJson<T>(row: RowKey, stored: SqlStorageValue | ArrayBufferView | undefined): T | null {
    const text = this.decodeText(row, stored);
    return text === null ? null : (JSON.parse(text) as T);
  }

  /** Whether a stored value is still plaintext (re-encrypting a database rewrites these). */
  static isPlaintext(stored: SqlStorageValue | undefined): stored is string {
    return typeof stored === "string";
  }
}

/**
 * Vector index entries (`_vector_entries.vec_blob`). A plaintext vector is a BLOB too, of exactly
 * `dimensions * 4` bytes; an envelope is always longer (header, nonce and tag), so the length tells
 * the two forms apart.
 */
export class VectorCodec {
  constructor(private readonly codec: DataCodec) {}

  #location(recordPath: string, field: string): string {
    return `${ENCRYPTED_VECTORS.table}\u0000${ENCRYPTED_VECTORS.column}\u0000${recordPath}\u0000${field}`;
  }

  encode(recordPath: string, field: string, vector: Uint8Array): Uint8Array | ArrayBuffer {
    return this.codec.sealSync(this.#location(recordPath, field), vector) ?? vector;
  }

  decode(recordPath: string, field: string, stored: ArrayBuffer | ArrayBufferView, dimensions: number): Uint8Array {
    const bytes = bytesOf(stored);
    if (bytes.byteLength === dimensions * 4) return bytes;
    if (bytes.byteLength < dimensions * 4) {
      throw new FlamingoError("INTERNAL_ERROR", `Vector entry '${recordPath}' (${field}) is truncated.`, { retryable: false });
    }
    return this.codec.openSync(this.#location(recordPath, field), bytes);
  }
}
