import {
  collectReachableOids,
  type GitObject,
  type GitObjectReader,
  type GitObjectType,
} from "@flamingo/core/git";
import { RESTORE_WINDOW_MS, type StoredObjectRef } from "@flamingo/protocol";
import type { DatabaseObjects } from "./database-objects.ts";
import { INLINE_CONTENT_MAX_BYTES, type StoredContentRow, type StoredContents } from "./stored-contents.ts";

export const GIT_OBJECTS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _git_objects (
    oid TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    size INTEGER NOT NULL,
    inline_body BLOB,
    object_key TEXT,
    object_key_id TEXT,
    created_at TEXT NOT NULL
  );
`;

const MAX_WALKED_OBJECTS = 200_000;
const DELETE_BATCH = 500;

type GitObjectRow = StoredContentRow & { oid: string; type: GitObjectType };

export interface GitObjectsDeps {
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  contents: Pick<StoredContents, "storeAll" | "object" | "read">;
  objects: Pick<DatabaseObjects, "queueDeletesSync">;
  recordStorageFreedSync(bytes: number): void;
}

/**
 * The objects of a site's Git repository: inline in `_git_objects`, or in object storage when large.
 * Blobs the site serves as they are are in object storage whatever their size.
 */
export class GitObjects implements GitObjectReader {
  readonly #deps: GitObjectsDeps;
  /** Writers under way, and how many there have ever been. */
  #writers = 0;
  #writerCount = 0;

  constructor(deps: GitObjectsDeps) {
    this.#deps = deps;
  }

  countSync(): number {
    return Number(this.#deps.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM _git_objects").one().c ?? 0);
  }

  /** The object's type, or `null` when it is not stored. */
  typeSync(oid: string): GitObjectType | null {
    const row = this.#deps.sql
      .exec<{ type: GitObjectType }>("SELECT type FROM _git_objects WHERE oid = ?", oid)
      .toArray()[0];
    return row?.type ?? null;
  }

  async readObject(oid: string): Promise<GitObject | null> {
    return this.#read(this.#rowSync(oid));
  }

  /** The stored size in bytes of each of `oids` that is here. */
  sizesSync(oids: readonly string[]): Map<string, number> {
    const rows = this.#deps.sql
      .exec<{ oid: string; size: number }>(
        "SELECT oid, size FROM _git_objects WHERE oid IN (SELECT value FROM json_each(?))",
        JSON.stringify(oids),
      )
      .toArray();
    return new Map(rows.map((row) => [row.oid, Number(row.size)]));
  }

  /** The object in object storage that holds blob `oid`, for serving it; `null` when there is no such blob. */
  async servedBlob(oid: string): Promise<StoredObjectRef | null> {
    return this.#deps.contents.object({
      objectName: `git/${oid}`,
      rowSync: () => {
        const row = this.#rowSync(oid);
        return row?.type === "blob" ? row : null;
      },
      recordObjectSync: (objectKey, keyId) =>
        this.#deps.sql.exec(
          "UPDATE _git_objects SET object_key = ?, object_key_id = ? WHERE oid = ? AND object_key IS NULL",
          objectKey,
          keyId,
          oid,
        ).rowsWritten > 0,
    });
  }

  /** Run `write`, keeping every object it stores until it ends: until then, no ref may lead to them. */
  async whileWriting<T>(write: () => Promise<T>): Promise<T> {
    this.#writers += 1;
    this.#writerCount += 1;
    try {
      return await write();
    } finally {
      this.#writers -= 1;
    }
  }

  /** Store the objects that are not here yet. Call it in {@link whileWriting}. */
  async put(objects: readonly GitObject[]): Promise<void> {
    const missing = new Map<string, GitObject>();
    for (const object of objects) {
      if (this.typeSync(object.oid) === null) missing.set(object.oid, object);
    }
    if (missing.size === 0) return;
    await this.#deps.contents.storeAll([...missing.values()], {
      inlineMaxBytes: INLINE_CONTENT_MAX_BYTES,
      objectName: ({ oid }) => `git/${oid}`,
      insertSync: ({ oid, type, content }, stored, now) =>
        this.#deps.sql.exec(
          `INSERT OR IGNORE INTO _git_objects (oid, type, size, inline_body, object_key, object_key_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          oid,
          type,
          content.byteLength,
          stored.inline_body,
          stored.object_key,
          stored.object_key_id,
          now,
        ).rowsWritten > 0,
    });
  }

  /**
   * Delete the objects `rootsSync` does not lead to, and give their bytes back. Gives way to a writer
   * or a ref that moves meanwhile, and answers `null` then. Large objects stay in
   * object storage as long as a checkpoint may bring their rows back.
   */
  async collectGarbage(
    rootsSync: () => readonly string[],
  ): Promise<{ deletedObjects: number; freedBytes: number } | null> {
    if (this.#writers > 0) return null;
    const writerCount = this.#writerCount;
    const roots = [...rootsSync()].sort();
    const reachable = await collectReachableOids({ readObject: (oid) => this.#readForWalk(oid) }, roots, {
      maxObjects: MAX_WALKED_OBJECTS,
    });

    return this.#deps.transactionSync(() => {
      if (this.#writerCount !== writerCount) return null;
      if ([...rootsSync()].sort().join() !== roots.join()) return null;
      const { sql, objects } = this.#deps;
      const unreachable = sql
        .exec<{ oid: string; size: number; object_key: string | null }>("SELECT oid, size, object_key FROM _git_objects")
        .toArray()
        .filter(({ oid }) => !reachable.has(oid));
      for (let i = 0; i < unreachable.length; i += DELETE_BATCH) {
        sql.exec(
          "DELETE FROM _git_objects WHERE oid IN (SELECT value FROM json_each(?))",
          JSON.stringify(unreachable.slice(i, i + DELETE_BATCH).map(({ oid }) => oid)),
        );
      }
      objects.queueDeletesSync(
        unreachable.flatMap(({ object_key }) => object_key ?? []),
        Date.now() + RESTORE_WINDOW_MS,
      );
      const freedBytes = unreachable.reduce((total, { size }) => total + Number(size), 0);
      if (freedBytes > 0) this.#deps.recordStorageFreedSync(freedBytes);
      return { deletedObjects: unreachable.length, freedBytes };
    });
  }

  storedBytesSync(): number {
    return Number(
      this.#deps.sql.exec<{ total: number }>("SELECT COALESCE(SUM(size), 0) AS total FROM _git_objects").one().total,
    );
  }

  /** The names of the objects in object storage. */
  objectKeysSync(): string[] {
    return this.#deps.sql
      .exec<{ object_key: string }>("SELECT object_key FROM _git_objects WHERE object_key IS NOT NULL")
      .toArray()
      .map((row) => row.object_key);
  }

  /** As {@link readObject}, but with blobs left empty: they refer to nothing, so a walk need not read them. */
  async #readForWalk(oid: string): Promise<GitObject | null> {
    return this.typeSync(oid) === "blob" ? { oid, type: "blob", content: new Uint8Array(0) } : this.readObject(oid);
  }

  #rowSync(oid: string): GitObjectRow | undefined {
    return this.#deps.sql
      .exec<GitObjectRow>(
        "SELECT oid, type, inline_body, object_key, object_key_id FROM _git_objects WHERE oid = ?",
        oid,
      )
      .toArray()[0];
  }

  async #read(row: GitObjectRow | undefined): Promise<GitObject | null> {
    const content = row ? await this.#deps.contents.read(row) : null;
    return row && content ? { oid: row.oid, type: row.type, content } : null;
  }
}
