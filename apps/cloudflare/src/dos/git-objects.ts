import type { GitObject, GitObjectReader, GitObjectType } from "@flamingo/core/git";
import type { DatabaseObjects } from "./database-objects.ts";

type GitObjectRow = {
  oid: string;
  type: GitObjectType;
  /** At runtime a `Uint8Array` in the emulator, whose SQLite returns blobs as views. */
  inline_body: ArrayBuffer | null;
  object_key: string | null;
  object_key_id: string | null;
};

export interface GitObjectRowsDeps {
  sql: SqlStorage;
  objects: Pick<DatabaseObjects, "store" | "ref">;
}

/** Reads of the Git objects a site stores: inline in `_git_objects`, or in R2 when large. */
export class GitObjectRows implements GitObjectReader {
  readonly #deps: GitObjectRowsDeps;

  constructor(deps: GitObjectRowsDeps) {
    this.#deps = deps;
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

  /** As {@link readObject}, but with blobs left empty: they refer to nothing, so graph walks need no R2 reads for them. */
  async readGraphObject(oid: string): Promise<GitObject | null> {
    const row = this.#rowSync(oid);
    return row?.type === "blob" ? { oid: row.oid, type: "blob", content: new Uint8Array(0) } : this.#read(row);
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

  #rowSync(oid: string): GitObjectRow | undefined {
    return this.#deps.sql
      .exec<GitObjectRow>(
        "SELECT oid, type, inline_body, object_key, object_key_id FROM _git_objects WHERE oid = ?",
        oid,
      )
      .toArray()[0];
  }

  async #read(row: GitObjectRow | undefined): Promise<GitObject | null> {
    if (!row) return null;
    if (row.inline_body !== null) {
      return { oid: row.oid, type: row.type, content: new Uint8Array(row.inline_body) };
    }
    if (!row.object_key) return null;
    const ref = await this.#deps.objects.ref({ object_key: row.object_key, object_key_id: row.object_key_id });
    const stored = await this.#deps.objects.store.get(ref);
    if (!stored?.body) return null;
    return { oid: row.oid, type: row.type, content: new Uint8Array(await new Response(stored.body).arrayBuffer()) };
  }
}
