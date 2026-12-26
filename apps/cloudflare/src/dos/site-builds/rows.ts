import { createId, type SiteBuildFile, type SiteBuildSettings } from "@flamingo/protocol";
import type { StoredContentRow } from "../stored-contents.ts";

export const SITE_BUILD_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _site_builds (
    id TEXT PRIMARY KEY,
    -- NULL: nobody said which commit it was made from.
    source_commit TEXT,
    force INTEGER NOT NULL,
    settings_json TEXT NOT NULL,
    file_count INTEGER NOT NULL,
    size_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    created_by TEXT,
    -- When it last went live. NULL: never yet, and perhaps with contents missing.
    published_at TEXT,
    -- Orders builds by when they last went live, however close together.
    published_seq INTEGER,
    -- 1: nothing uncommitted is in it. NULL: whoever made it did not say so.
    clean INTEGER
  );

  CREATE TABLE IF NOT EXISTS _site_build_files (
    build_id TEXT NOT NULL,
    path TEXT NOT NULL,
    hash TEXT NOT NULL,
    size INTEGER NOT NULL,
    PRIMARY KEY (build_id, path)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS _site_build_files_by_hash ON _site_build_files (hash, build_id);

  CREATE TABLE IF NOT EXISTS _site_build_contents (
    hash TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    -- Small contents of builds from before all of them went to object storage.
    inline_body BLOB,
    object_key TEXT,
    object_key_id TEXT,
    created_at TEXT NOT NULL
  );
`;

export const SITE_BUILD_COLUMN_MIGRATIONS = [["_site_builds", "clean", "INTEGER"]] as const;

/** Rows per statement, whose parameter is one JSON text of at most 2 MB. */
const INSERT_BATCH = 500;

export interface NewSiteBuild {
  /** `null`: not known. Such a build has no history to compare with. */
  sourceCommit: string | null;
  /** Go live whatever is live. */
  force: boolean;
  settings: SiteBuildSettings;
  /** Made of the source commit, with nothing uncommitted in it. */
  clean?: boolean;
  files: readonly SiteBuildFile[];
  createdBy: string | null;
}

export interface SiteBuildRow {
  id: string;
  sourceCommit: string | null;
  force: boolean;
  settings: SiteBuildSettings;
  clean: boolean;
  fileCount: number;
  sizeBytes: number;
  createdAt: string;
  createdBy: string | null;
  publishedAt: string | null;
}

type BuildColumns = {
  id: string;
  source_commit: string | null;
  force: number;
  settings_json: string;
  clean: number | null;
  file_count: number;
  size_bytes: number;
  created_at: string;
  created_by: string | null;
  published_at: string | null;
};

function toBuild(row: BuildColumns): SiteBuildRow {
  return {
    id: row.id,
    sourceCommit: row.source_commit,
    force: row.force === 1,
    settings: JSON.parse(row.settings_json) as SiteBuildSettings,
    clean: row.clean === 1,
    fileCount: Number(row.file_count),
    sizeBytes: Number(row.size_bytes),
    createdAt: row.created_at,
    createdBy: row.created_by,
    publishedAt: row.published_at,
  };
}

/**
 * The stored builds, their files, and the contents of those, each kept once per SHA-256.
 * A build lists its files from the start, so contents it counts on are never unused, uploaded or not.
 * Methods that write several rows are called in a transaction.
 */
export class SiteBuildRows {
  readonly #sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.#sql = sql;
  }

  createSync(build: NewSiteBuild, nowIso: string): string {
    const id = createId("build");
    this.#sql.exec(
      `INSERT INTO _site_builds (id, source_commit, force, settings_json, clean, file_count, size_bytes, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      build.sourceCommit,
      build.force ? 1 : 0,
      JSON.stringify(build.settings),
      build.clean ? 1 : null,
      build.files.length,
      build.files.reduce((total, { size }) => total + size, 0),
      nowIso,
      build.createdBy,
    );
    for (let i = 0; i < build.files.length; i += INSERT_BATCH) {
      this.#sql.exec(
        `INSERT INTO _site_build_files (build_id, path, hash, size)
         SELECT ?, value ->> 'path', value ->> 'hash', value ->> 'size' FROM json_each(?)`,
        id,
        JSON.stringify(build.files.slice(i, i + INSERT_BATCH)),
      );
    }
    return id;
  }

  getSync(id: string): SiteBuildRow | null {
    const row = this.#sql.exec<BuildColumns>("SELECT * FROM _site_builds WHERE id = ?", id).toArray()[0];
    return row ? toBuild(row) : null;
  }

  /** The builds made of `commit`, newest first. */
  ofCommitSync(commit: string): string[] {
    return this.#sql
      .exec<{ id: string }>("SELECT id FROM _site_builds WHERE source_commit = ? ORDER BY rowid DESC", commit)
      .toArray()
      .map(({ id }) => id);
  }

  /** Another build with the files and settings of `id` that has been live and is still kept. */
  publishedLikeSync(id: string): string | null {
    const like = this.#sql
      .exec<{ id: string }>(
        `SELECT other.id FROM _site_builds AS other JOIN _site_builds AS this ON this.id = ?
         WHERE other.id <> this.id AND other.published_at IS NOT NULL
           AND other.settings_json = this.settings_json AND other.file_count = this.file_count AND other.size_bytes = this.size_bytes
         ORDER BY other.published_seq DESC`,
        id,
      )
      .toArray();
    if (like.length === 0) return null;
    const files = JSON.stringify(this.filesSync(id));
    return like.find((other) => JSON.stringify(this.filesSync(other.id)) === files)?.id ?? null;
  }

  setSourceCommitSync(id: string, commit: string): void {
    this.#sql.exec("UPDATE _site_builds SET source_commit = ? WHERE id = ?", commit, id);
  }

  /** Builds that have been live, newest first. */
  listPublishedSync(): SiteBuildRow[] {
    return this.#sql
      .exec<BuildColumns>("SELECT * FROM _site_builds WHERE published_at IS NOT NULL ORDER BY created_at DESC, rowid DESC")
      .toArray()
      .map(toBuild);
  }

  filesSync(id: string): SiteBuildFile[] {
    return this.#sql
      .exec<{ path: string; hash: string; size: number }>(
        "SELECT path, hash, size FROM _site_build_files WHERE build_id = ? ORDER BY path",
        id,
      )
      .toArray()
      .map(({ path, hash, size }) => ({ path, hash, size: Number(size) }));
  }

  /** Hashes of the build's contents that are not stored, each once. */
  missingSync(id: string): string[] {
    return this.#sql
      .exec<{ hash: string }>(
        `SELECT DISTINCT hash FROM _site_build_files
         WHERE build_id = ? AND hash NOT IN (SELECT hash FROM _site_build_contents)`,
        id,
      )
      .toArray()
      .map(({ hash }) => hash);
  }

  /** The size the build lists for each of `hashes` it has. */
  listedSizesSync(id: string, hashes: readonly string[]): Map<string, number> {
    const rows = this.#sql
      .exec<{ hash: string; size: number }>(
        "SELECT hash, size FROM _site_build_files WHERE hash IN (SELECT value FROM json_each(?)) AND build_id = ?",
        JSON.stringify(hashes),
        id,
      )
      .toArray();
    return new Map(rows.map(({ hash, size }) => [hash, Number(size)]));
  }

  hasContentSync(hash: string): boolean {
    return this.#sql.exec("SELECT 1 FROM _site_build_contents WHERE hash = ?", hash).toArray().length > 0;
  }

  contentSync(hash: string): StoredContentRow | null {
    return (
      this.#sql
        .exec<StoredContentRow>(
          "SELECT inline_body, object_key, object_key_id FROM _site_build_contents WHERE hash = ?",
          hash,
        )
        .toArray()[0] ?? null
    );
  }

  /** `false` when the content is there already. */
  insertContentSync(hash: string, size: number, stored: StoredContentRow, nowIso: string): boolean {
    return (
      this.#sql.exec(
        `INSERT OR IGNORE INTO _site_build_contents (hash, size, inline_body, object_key, object_key_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        hash,
        size,
        stored.inline_body,
        stored.object_key,
        stored.object_key_id,
        nowIso,
      ).rowsWritten > 0
    );
  }

  /** `false` when the content is gone, or has an object already. */
  recordObjectSync(hash: string, objectKey: string, keyId: string): boolean {
    return (
      this.#sql.exec(
        "UPDATE _site_build_contents SET object_key = ?, object_key_id = ? WHERE hash = ? AND object_key IS NULL",
        objectKey,
        keyId,
        hash,
      ).rowsWritten > 0
    );
  }

  markPublishedSync(id: string, atIso: string): void {
    this.#sql.exec(
      `UPDATE _site_builds
       SET published_at = ?, published_seq = (SELECT COALESCE(MAX(published_seq), 0) + 1 FROM _site_builds)
       WHERE id = ?`,
      atIso,
      id,
    );
  }

  /** Builds that have been live, except `liveId` and the `kept` others that were live last. */
  supersededSync(liveId: string, kept: number): string[] {
    return this.#sql
      .exec<{ id: string }>(
        `SELECT id FROM _site_builds WHERE published_at IS NOT NULL AND id <> ?
         ORDER BY published_seq DESC LIMIT -1 OFFSET ?`,
        liveId,
        kept,
      )
      .toArray()
      .map(({ id }) => id);
  }

  /** Builds created before `beforeIso` that never went live. */
  unpublishedSync(beforeIso: string): string[] {
    return this.#sql
      .exec<{ id: string }>("SELECT id FROM _site_builds WHERE published_at IS NULL AND created_at < ?", beforeIso)
      .toArray()
      .map(({ id }) => id);
  }

  /** The builds that never went live, except the `kept` created last. */
  excessUnpublishedSync(kept: number): string[] {
    return this.#sql
      .exec<{ id: string }>(
        "SELECT id FROM _site_builds WHERE published_at IS NULL ORDER BY rowid DESC LIMIT -1 OFFSET ?",
        kept,
      )
      .toArray()
      .map(({ id }) => id);
  }

  /** A build like `build` that never went live. */
  findUnpublishedSync(build: NewSiteBuild): string | null {
    const files = JSON.stringify(inPathOrder(build.files));
    const like = this.#sql
      .exec<{ id: string }>(
        `SELECT id FROM _site_builds
         WHERE published_at IS NULL AND source_commit IS ? AND force = ? AND settings_json = ? AND created_by IS ?
           AND file_count = ?
         ORDER BY rowid DESC`,
        build.sourceCommit,
        build.force ? 1 : 0,
        JSON.stringify(build.settings),
        build.createdBy,
        build.files.length,
      )
      .toArray();
    return like.find(({ id }) => JSON.stringify(inPathOrder(this.filesSync(id))) === files)?.id ?? null;
  }

  oldestUnpublishedAtSync(): string | null {
    return this.#sql
      .exec<{ at: string | null }>("SELECT MIN(created_at) AS at FROM _site_builds WHERE published_at IS NULL")
      .one().at;
  }

  /** Delete builds, and the contents no other build lists. Answers what those took. */
  removeSync(ids: readonly string[]): { freedBytes: number; objectKeys: string[] } {
    const removed = JSON.stringify(ids);
    const unused = this.#sql
      .exec<{ hash: string; size: number; object_key: string | null }>(
        `SELECT hash, size, object_key FROM _site_build_contents
         WHERE hash IN (SELECT hash FROM _site_build_files WHERE build_id IN (SELECT value FROM json_each(?1)))
           AND hash NOT IN (SELECT hash FROM _site_build_files WHERE build_id NOT IN (SELECT value FROM json_each(?1)))`,
        removed,
      )
      .toArray();
    this.#sql.exec("DELETE FROM _site_build_files WHERE build_id IN (SELECT value FROM json_each(?))", removed);
    this.#sql.exec("DELETE FROM _site_builds WHERE id IN (SELECT value FROM json_each(?))", removed);
    for (let i = 0; i < unused.length; i += INSERT_BATCH) {
      this.#sql.exec(
        "DELETE FROM _site_build_contents WHERE hash IN (SELECT value FROM json_each(?))",
        JSON.stringify(unused.slice(i, i + INSERT_BATCH).map(({ hash }) => hash)),
      );
    }
    return {
      freedBytes: unused.reduce((total, { size }) => total + Number(size), 0),
      objectKeys: unused.flatMap(({ object_key }) => object_key ?? []),
    };
  }

  storedBytesSync(): number {
    return Number(
      this.#sql.exec<{ total: number }>("SELECT COALESCE(SUM(size), 0) AS total FROM _site_build_contents").one().total,
    );
  }

  objectKeysSync(): string[] {
    return this.#sql
      .exec<{ object_key: string }>("SELECT object_key FROM _site_build_contents WHERE object_key IS NOT NULL")
      .toArray()
      .map((row) => row.object_key);
  }

  purgeSync(): void {
    this.#sql.exec(`
      DELETE FROM _site_builds;
      DELETE FROM _site_build_files;
      DELETE FROM _site_build_contents;
    `);
  }
}

function inPathOrder(files: readonly SiteBuildFile[]): SiteBuildFile[] {
  return files
    .map(({ path, hash, size }) => ({ path, hash, size }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
