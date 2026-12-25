import type { GitRef } from "@flamingo/core/git";

export const MAIN_REF = "refs/heads/main";

export const GIT_REFS_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _git_refs (
    name TEXT PRIMARY KEY,
    oid TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS _git_meta (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
  );
`;

/** What a repository records besides refs and objects: `head` here, the deploy record in `site-deploys.ts`. */
export class GitMeta {
  readonly #sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.#sql = sql;
  }

  getSync(key: string): string | null {
    return this.#sql.exec<{ v: string }>("SELECT v FROM _git_meta WHERE k = ?", key).toArray()[0]?.v ?? null;
  }

  /** `null` forgets the key. */
  setSync(key: string, value: string | null): void {
    if (value === null) this.#sql.exec("DELETE FROM _git_meta WHERE k = ?", key);
    else this.#sql.exec("INSERT OR REPLACE INTO _git_meta (k, v) VALUES (?, ?)", key, value);
  }
}

/** The refs of a site's Git repository, and the branch its `HEAD` names. */
export class GitRefs {
  readonly #sql: SqlStorage;
  readonly #meta: GitMeta;

  constructor(sql: SqlStorage) {
    this.#sql = sql;
    this.#meta = new GitMeta(sql);
  }

  /** The branch `HEAD` names, whether or not it exists. */
  headSync(): string {
    return this.#meta.getSync("head") ?? MAIN_REF;
  }

  setHeadSync(name: string): void {
    this.#meta.setSync("head", name);
  }

  listSync(): GitRef[] {
    return this.#sql.exec<{ name: string; oid: string }>("SELECT name, oid FROM _git_refs ORDER BY name ASC").toArray();
  }

  getSync(name: string): { oid: string; updatedAt: string } | null {
    const row = this.#sql
      .exec<{ oid: string; updated_at: string }>("SELECT oid, updated_at FROM _git_refs WHERE name = ?", name)
      .toArray()[0];
    return row ? { oid: row.oid, updatedAt: row.updated_at } : null;
  }

  setSync(name: string, oid: string, nowIso: string): void {
    this.#sql.exec("INSERT OR REPLACE INTO _git_refs (name, oid, updated_at) VALUES (?, ?, ?)", name, oid, nowIso);
  }

  deleteSync(name: string): void {
    this.#sql.exec("DELETE FROM _git_refs WHERE name = ?", name);
  }
}

/** The branch a site is served from while it has no live build: `main`, or `HEAD`'s where there is no `main`. */
export function servedBranch(refNames: ReadonlySet<string>, head: string): string {
  return refNames.has(MAIN_REF) ? MAIN_REF : head;
}
