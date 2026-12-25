import { createHash } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import type { LocalWebSocket, LocalWebSocketRequestResponsePair } from "./websockets.ts";

/**
 * Node.js `node:sqlite` implementation of Cloudflare's `SqlStorage`, `DurableObjectStorage`,
 * `DurableObjectState`, and `DurableObjectNamespace`.
 *
 * Each Durable Object instance maps deterministically by name (`org:<orgId>`, `usr:<userId>`,
 * `mem:<orgId>:<uid>`, `db:<orgId>:<dbId>`) to a persistent SQLite file inside `<dataDir>/do/`.
 */

export type LocalSqlStorageValue = ArrayBuffer | string | number | null;

export interface LocalDurableObjectId {
  readonly name?: string;
  toString(): string;
  equals(other: LocalDurableObjectId): boolean;
}

/**
 * What an empty binary value is bound as. Node 22 binds bytes whose memory is a null pointer, as an
 * empty `ArrayBuffer`'s is, as SQL `NULL`; an empty view of a buffer that holds something has a
 * real pointer, and stays an empty blob as on Cloudflare.
 */
const EMPTY_BLOB = new Uint8Array(new ArrayBuffer(1), 0, 0);

function toSqlBlob(bytes: Uint8Array): Uint8Array {
  return bytes.byteLength === 0 ? EMPTY_BLOB : bytes;
}

function toSqlInput(value: unknown): SQLInputValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof ArrayBuffer) return toSqlBlob(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) {
    return toSqlBlob(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  return String(value);
}

function fromSqlOutput(value: SQLOutputValue): LocalSqlStorageValue {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Uint8Array) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  }
  return String(value);
}

function normalizeRow<T extends Record<string, LocalSqlStorageValue>>(raw: Record<string, SQLOutputValue>): T {
  const out: Record<string, LocalSqlStorageValue> = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = fromSqlOutput(v);
  }
  return out as T;
}

class NodeSqlCursor<T extends Record<string, LocalSqlStorageValue>> {
  readonly columnNames: string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
  readonly #rows: T[];
  #index = 0;

  constructor(rows: T[], columnNames: string[], rowsWritten: number) {
    this.#rows = rows;
    this.columnNames = columnNames;
    this.rowsRead = rows.length;
    this.rowsWritten = rowsWritten;
  }

  toArray(): T[] {
    const rest = this.#rows.slice(this.#index);
    this.#index = this.#rows.length;
    return rest;
  }

  one(): T {
    if (this.#rows.length !== 1) {
      throw new Error(`Expected exactly one row from SQL query, got ${this.#rows.length}.`);
    }
    this.#index = 1;
    return this.#rows[0]!;
  }

  raw<U extends LocalSqlStorageValue[] = LocalSqlStorageValue[]>(): IterableIterator<U> {
    const cols = this.columnNames;
    const rows = this.#rows;
    let i = this.#index;
    const cursor = this;
    return {
      [Symbol.iterator]() {
        return this;
      },
      next(): IteratorResult<U> {
        if (i >= rows.length) {
          cursor.#index = rows.length;
          return { done: true, value: undefined };
        }
        const row = rows[i++]!;
        cursor.#index = i;
        return { done: false, value: cols.map((c) => row[c] ?? null) as U };
      },
    };
  }

  next(): IteratorResult<T> {
    if (this.#index >= this.#rows.length) {
      return { done: true, value: undefined };
    }
    return { done: false, value: this.#rows[this.#index++]! };
  }

  [Symbol.iterator](): IterableIterator<T> {
    return this;
  }
}

export class NodeSqlStorage {
  readonly #db: DatabaseSync;
  readonly #filePath: string;

  constructor(db: DatabaseSync, filePath: string) {
    this.#db = db;
    this.#filePath = filePath;
  }

  get databaseSize(): number {
    try {
      return statSync(this.#filePath).size;
    } catch {
      return 0;
    }
  }

  exec<T extends Record<string, LocalSqlStorageValue> = Record<string, LocalSqlStorageValue>>(
    query: string,
    ...bindings: unknown[]
  ): NodeSqlCursor<T> {
    if (bindings.length === 0 && looksLikeMultiStatement(query)) {
      this.#db.exec(query);
      return new NodeSqlCursor<T>([], [], 0);
    }

    const stmt = this.#db.prepare(query);
    const params = bindings.map(toSqlInput);
    const cols = stmt.columns();
    if (cols.length > 0) {
      const rawRows = stmt.all(...params) as Array<Record<string, SQLOutputValue>>;
      const rows = rawRows.map((row) => normalizeRow<T>(row));
      return new NodeSqlCursor<T>(
        rows,
        cols.map((c) => c.name),
        0,
      );
    }

    const result = stmt.run(...params);
    return new NodeSqlCursor<T>([], [], Number(result.changes ?? 0));
  }
}

/**
 * Detect multi-statement SQL scripts (typically schema DDL with `;`) outside string literals
 * and SQL comments so we can execute them via `DatabaseSync.exec()`.
 */
function looksLikeMultiStatement(sql: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  let semicolons = 0;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'" && next === "'") {
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"' && next === '"') {
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "-" && next === "-") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === ";") {
      semicolons++;
      if (semicolons > 1) return true;
      // Check if any non-whitespace/non-comment token follows the first semicolon.
      const tail = sql.slice(i + 1).trim();
      if (tail.length > 0 && !tail.startsWith("--")) return true;
    }
  }
  return false;
}

export interface NodeDurableObjectInstance {
  fetch?(request: Request): Response | Promise<Response>;
  alarm?(): void | Promise<void>;
  webSocketMessage?(ws: WebSocket, message: string | ArrayBuffer): void | Promise<void>;
  webSocketClose?(ws: WebSocket, code: number, reason: string, wasClean: boolean): void | Promise<void>;
  webSocketError?(ws: WebSocket, error: unknown): void | Promise<void>;
  [method: string]: unknown;
}

export class NodeDurableObjectContext {
  readonly id: LocalDurableObjectId;
  readonly storage: Record<string, unknown>;
  readonly exports: Record<string, unknown>;
  readonly #db: DatabaseSync;
  readonly #sockets = new Map<LocalWebSocket, string[]>();
  #autoResponse: LocalWebSocketRequestResponsePair | null = null;
  #alarmTime: number | null = null;
  #alarmTimer: ReturnType<typeof setTimeout> | null = null;
  #txDepth = 0;
  #setupPromise: Promise<unknown> = Promise.resolve();
  #instance: NodeDurableObjectInstance | null = null;
  #closed = false;
  readonly #onAbort?: () => void;

  constructor(
    name: string,
    filePath: string,
    exportsMap: Record<string, unknown>,
    onAbort?: () => void,
  ) {
    this.#onAbort = onAbort;
    this.exports = exportsMap;
    const hexId = createHash("sha256").update(name).digest("hex");
    this.id = {
      name,
      toString: () => hexId,
      equals: (other: LocalDurableObjectId) => other.toString() === hexId,
    };

    // Loaded only now: Node 22 prints a warning on loading it, and the CLI bundles this module
    // though only `flamingo dev` opens a database.
    const sqlite = process.getBuiltinModule("node:sqlite");
    this.#db = new sqlite.DatabaseSync(filePath);
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = OFF;");
    const sql = new NodeSqlStorage(this.#db, filePath);

    // Internal key-value table for the rare DO `storage.get/put/delete/list` calls.
    this.#db.exec(
      "CREATE TABLE IF NOT EXISTS _flamingo_emulator_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
    );

    const self = this;
    this.storage = {
      sql,
      transactionSync<T>(closure: () => T): T {
        const sp = `sp_${self.#txDepth}`;
        const isRoot = self.#txDepth === 0;
        self.#txDepth++;
        if (isRoot) {
          self.#db.exec("BEGIN IMMEDIATE");
        } else {
          self.#db.exec(`SAVEPOINT ${sp}`);
        }
        try {
          const result = closure();
          if (isRoot) {
            self.#db.exec("COMMIT");
          } else {
            self.#db.exec(`RELEASE SAVEPOINT ${sp}`);
          }
          return result;
        } catch (err) {
          try {
            if (isRoot) {
              self.#db.exec("ROLLBACK");
            } else {
              self.#db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
              self.#db.exec(`RELEASE SAVEPOINT ${sp}`);
            }
          } catch {
            // Best-effort rollback if SQLite already rolled back.
          }
          throw err;
        } finally {
          self.#txDepth--;
        }
      },
      async get<T = unknown>(keyOrKeys: string | string[]): Promise<T | Map<string, T> | undefined> {
        if (Array.isArray(keyOrKeys)) {
          const out = new Map<string, T>();
          const stmt = self.#db.prepare("SELECT k, v FROM _flamingo_emulator_kv WHERE k = ?");
          for (const k of keyOrKeys) {
            const row = stmt.get(k) as { k: string; v: string } | undefined;
            if (row) out.set(row.k, JSON.parse(row.v) as T);
          }
          return out;
        }
        const row = self.#db
          .prepare("SELECT v FROM _flamingo_emulator_kv WHERE k = ?")
          .get(keyOrKeys) as { v: string } | undefined;
        return row ? (JSON.parse(row.v) as T) : undefined;
      },
      async put(keyOrEntries: string | Record<string, unknown>, value?: unknown): Promise<void> {
        const stmt = self.#db.prepare("INSERT OR REPLACE INTO _flamingo_emulator_kv (k, v) VALUES (?, ?)");
        if (typeof keyOrEntries === "string") {
          stmt.run(keyOrEntries, JSON.stringify(value));
        } else {
          for (const [k, v] of Object.entries(keyOrEntries)) {
            stmt.run(k, JSON.stringify(v));
          }
        }
      },
      async delete(keyOrKeys: string | string[]): Promise<boolean | number> {
        const stmt = self.#db.prepare("DELETE FROM _flamingo_emulator_kv WHERE k = ?");
        if (Array.isArray(keyOrKeys)) {
          let count = 0;
          for (const k of keyOrKeys) count += Number(stmt.run(k).changes ?? 0);
          return count;
        }
        return Number(stmt.run(keyOrKeys).changes ?? 0) > 0;
      },
      async deleteAll(): Promise<void> {
        self.#db.exec("DELETE FROM _flamingo_emulator_kv");
      },
      async list<T = unknown>(opts?: { prefix?: string; limit?: number }): Promise<Map<string, T>> {
        const rows = self.#db
          .prepare("SELECT k, v FROM _flamingo_emulator_kv ORDER BY k ASC")
          .all() as Array<{ k: string; v: string }>;
        const out = new Map<string, T>();
        for (const row of rows) {
          if (opts?.prefix && !row.k.startsWith(opts.prefix)) continue;
          out.set(row.k, JSON.parse(row.v) as T);
          if (opts?.limit !== undefined && out.size >= opts.limit) break;
        }
        return out;
      },
      async getAlarm(): Promise<number | null> {
        return self.#alarmTime;
      },
      async setAlarm(scheduledTime: number | Date): Promise<void> {
        const ts = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
        self.#scheduleAlarm(ts);
      },
      async deleteAlarm(): Promise<void> {
        self.#clearAlarm();
      },
      async getCurrentBookmark(): Promise<string> {
        throw new Error("PITR bookmarks are not supported in the local SQLite emulator.");
      },
      async onNextSessionRestoreBookmark(): Promise<string> {
        throw new Error("PITR bookmark restore is not supported in the local SQLite emulator.");
      },
      async sync(): Promise<void> {},
    };
  }

  attachInstance(instance: NodeDurableObjectInstance): void {
    this.#instance = instance;
  }

  waitForSetup(): Promise<unknown> {
    return this.#setupPromise;
  }

  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    const next = this.#setupPromise.then(() => callback());
    this.#setupPromise = next.catch(() => {});
    return next;
  }

  waitUntil(promise: Promise<unknown>): void {
    void promise.catch(() => {});
  }

  abort(reason?: string): never {
    this.#onAbort?.();
    throw new Error(reason ?? "Durable Object aborted");
  }

  setWebSocketAutoResponse(pair?: LocalWebSocketRequestResponsePair): void {
    this.#autoResponse = pair ?? null;
  }

  getWebSocketAutoResponse(): LocalWebSocketRequestResponsePair | null {
    return this.#autoResponse;
  }

  acceptWebSocket(ws: WebSocket, tags: string[] = []): void {
    const localWs = ws as unknown as LocalWebSocket;
    localWs.accept();
    this.#sockets.set(localWs, [...tags]);
    let messageChain: Promise<unknown> = Promise.resolve();

    localWs.addEventListener("message", (event) => {
      if (this.#closed) return;
      const data = event.data;
      if (
        this.#autoResponse &&
        typeof data === "string" &&
        data === this.#autoResponse.request
      ) {
        try {
          localWs.send(this.#autoResponse.response);
        } catch {
          // Ignore send failures on closing sockets.
        }
        return;
      }
      const instance = this.#instance;
      if (instance?.webSocketMessage) {
        messageChain = messageChain
          .then(() => this.waitForSetup())
          .then(() => instance.webSocketMessage!(ws, data as string | ArrayBuffer))
          .catch(() => {});
      }
    });

    localWs.addEventListener("close", (event) => {
      this.#sockets.delete(localWs);
      if (this.#closed) return;
      const instance = this.#instance;
      if (instance?.webSocketClose) {
        void Promise.resolve(this.waitForSetup())
          .then(() => instance.webSocketClose!(ws, event.code, event.reason, event.wasClean))
          .catch(() => {});
      }
    });

    localWs.addEventListener("error", (event) => {
      this.#sockets.delete(localWs);
      if (this.#closed) return;
      const instance = this.#instance;
      if (instance?.webSocketError) {
        void Promise.resolve(this.waitForSetup())
          .then(() => instance.webSocketError!(ws, event))
          .catch(() => {});
      }
    });
  }

  getWebSockets(tag?: string): WebSocket[] {
    const out: WebSocket[] = [];
    for (const [ws, tags] of this.#sockets.entries()) {
      if (ws.readyState === 3 /* CLOSED */) {
        this.#sockets.delete(ws);
        continue;
      }
      if (!tag || tags.includes(tag)) {
        out.push(ws as unknown as WebSocket);
      }
    }
    return out;
  }

  getTags(ws: WebSocket): string[] {
    return [...(this.#sockets.get(ws as unknown as LocalWebSocket) ?? [])];
  }

  #scheduleAlarm(ts: number): void {
    this.#clearAlarm();
    if (this.#closed) return;
    this.#alarmTime = ts;
    const delay = Math.max(0, Math.min(ts - Date.now(), 2_147_483_647));
    this.#alarmTimer = setTimeout(() => {
      this.#alarmTimer = null;
      this.#alarmTime = null;
      if (this.#closed || !this.#instance?.alarm) return;
      void Promise.resolve(this.waitForSetup())
        .then(() => this.#instance!.alarm!())
        .catch(() => {});
    }, delay);
    this.#alarmTimer.unref?.();
  }

  #clearAlarm(): void {
    this.#alarmTime = null;
    if (this.#alarmTimer !== null) {
      clearTimeout(this.#alarmTimer);
      this.#alarmTimer = null;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearAlarm();
    for (const ws of this.#sockets.keys()) {
      try {
        ws.close(1001, "Emulator shutting down");
      } catch {
        // Ignore
      }
    }
    this.#sockets.clear();
    try {
      this.#db.close();
    } catch {
      // Ignore already-closed DB.
    }
  }
}

function safeDoFilename(className: string, doName: string): string {
  const safePrefix = doName.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 64);
  const hash = createHash("sha256").update(`${className}:${doName}`).digest("hex").slice(0, 16);
  return `${className}_${safePrefix}_${hash}.sqlite`;
}

export type DurableObjectConstructor<T extends NodeDurableObjectInstance = NodeDurableObjectInstance> = new (
  ctx: unknown,
  bindings: unknown,
) => T;

export class NodeDurableObjectNamespace<T extends NodeDurableObjectInstance = NodeDurableObjectInstance> {
  readonly #instances = new Map<string, { ctx: NodeDurableObjectContext; instance: T }>();
  readonly #dir: string;
  readonly #className: string;
  readonly #Ctor: DurableObjectConstructor<T>;
  readonly #getBindings: () => unknown;
  readonly #exportsMap: Record<string, unknown>;

  constructor(
    className: string,
    Ctor: DurableObjectConstructor<T>,
    dataDir: string,
    getBindings: () => unknown,
    exportsMap: Record<string, unknown>,
  ) {
    this.#className = className;
    this.#Ctor = Ctor;
    this.#getBindings = getBindings;
    this.#exportsMap = exportsMap;
    this.#dir = join(dataDir, "do");
    mkdirSync(this.#dir, { recursive: true });
  }

  idFromName(name: string): LocalDurableObjectId {
    const hexId = createHash("sha256").update(name).digest("hex");
    return {
      name,
      toString: () => hexId,
      equals: (other: LocalDurableObjectId) => other.toString() === hexId,
    };
  }

  getByName(name: string): T {
    let entry = this.#instances.get(name);
    if (!entry) {
      const filePath = join(this.#dir, safeDoFilename(this.#className, name));
      const ctx = new NodeDurableObjectContext(name, filePath, this.#exportsMap, () => {
        const current = this.#instances.get(name);
        if (current) {
          current.ctx.close();
          this.#instances.delete(name);
        }
      });
      const instance = new this.#Ctor(ctx, this.#getBindings());
      ctx.attachInstance(instance);
      entry = { ctx, instance };
      this.#instances.set(name, entry);
    }

    const { ctx, instance } = entry;
    // Wrap RPC methods so every call awaits one-time constructor setup (`blockConcurrencyWhile`).
    return new Proxy(instance, {
      get(target, prop, receiver) {
        if (prop === "then" || typeof prop === "symbol") {
          return Reflect.get(target, prop, receiver);
        }
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          await ctx.waitForSetup();
          return await value.apply(target, args);
        };
      },
    });
  }

  get(id: LocalDurableObjectId): T {
    return this.getByName(id.name ?? id.toString());
  }

  closeAll(): void {
    for (const { ctx } of this.#instances.values()) {
      ctx.close();
    }
    this.#instances.clear();
  }
}
