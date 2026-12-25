import type { ExampleVersion } from "@flamingo/examples";
import {
  createId,
  toFlamingoError,
  type AuditActor,
  type SiteFolder,
  type SiteMeta,
} from "@flamingo/protocol";
import type { GitImportOutcome } from "./database-git.ts";
import type { SiteImportInput } from "./site-import.ts";

/**
 * The examples Flamingo ships, kept in every organization as sites of its own.
 *
 * `_examples` records what was done with each, as a migrations table does: it is compared with the
 * versions the running code bundles whenever the organization's object starts, so a deploy that
 * changed an example is picked up by the first start after it. What is due then runs from the
 * alarm, one example at a time, each retried on its own.
 */
export const EXAMPLES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _examples (
    name TEXT PRIMARY KEY,
    -- Chosen before the site is created, so an import cut short continues with the same site.
    site_id TEXT NOT NULL,
    -- The bundled version last seen, and whether anything is left to do for it (null: nothing).
    target_commit TEXT NOT NULL,
    due_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    -- The version the last import left the site's code at (null: not imported yet).
    applied_commit TEXT,
    state TEXT NOT NULL,
    error TEXT,
    updated_at TEXT NOT NULL
  );
`;

/**
 * - `pending`: its site has not been created yet.
 * - `importing`: its site exists, with nothing in it yet.
 * - `imported`: the site is at a version we imported.
 * - `diverged`: someone changed the site's code, so it is theirs: new versions leave it alone.
 * - `deleted`: someone deleted the site: it does not come back.
 */
type ExampleState = "pending" | "importing" | "imported" | "diverged" | "deleted";

type ExampleRow = {
  name: string;
  site_id: string;
  target_commit: string;
  attempts: number;
  applied_commit: string | null;
  state: ExampleState;
};

export const EXAMPLES_FOLDER = "Examples";
const EXAMPLES_ACTOR: AuditActor = { id: null, type: "system", name: "Flamingo examples", source: "system" };

const RETRY_BASE_MS = 30_000;
/** After this many failures an example waits for its next version. */
const MAX_ATTEMPTS = 8;

export interface OrgExamplesDependencies {
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  /** Whether this server gives organizations the examples at all. */
  enabled: boolean;
  /** The examples the running code bundles. */
  examples: readonly ExampleVersion[];
  /** Whether the organization exists and is here to stay (a temporary one gets no examples). */
  isPermanentSync(): boolean;
  siteExistsSync(siteId: string): boolean;
  createFolder(input: { name: string; actor: AuditActor }): Promise<SiteFolder>;
  provisionSite(input: {
    id: string;
    name: string;
    ownerId: null;
    folderId: string;
    actor: AuditActor;
  }): Promise<{ database: SiteMeta; created: boolean }>;
  importSite(siteId: string, input: SiteImportInput): Promise<GitImportOutcome>;
}

export class OrgExamplesStore {
  constructor(private readonly deps: OrgExamplesDependencies) {}

  /** Note every bundled version not seen before, and return when work is next due (`null`: none is). */
  planSync(now: number): number | null {
    if (!this.deps.enabled || !this.deps.isPermanentSync()) return null;
    const known = new Map(this.rows().map((row) => [row.name, row]));
    const unseen = this.deps.examples.filter(({ name, commit }) => known.get(name)?.target_commit !== commit);
    if (unseen.length > 0) {
      this.deps.transactionSync(() => {
        for (const { name, commit } of unseen) {
          this.deps.sql.exec(
            `INSERT INTO _examples (name, site_id, target_commit, due_at, state, updated_at)
             VALUES (?, ?, ?, ?, 'pending', ?)
             ON CONFLICT (name) DO UPDATE SET
               target_commit = excluded.target_commit,
               due_at = CASE WHEN state = 'deleted' THEN NULL ELSE excluded.due_at END,
               attempts = 0,
               error = NULL,
               updated_at = excluded.updated_at`,
            name,
            createId("site"),
            commit,
            now,
            new Date(now).toISOString(),
          );
        }
      });
    }
    return this.nextDueSync();
  }

  /** Bring every example that is due to its bundled version. Returns when to run again, if at all. */
  async run(now = Date.now()): Promise<number | null> {
    if (this.planSync(now) === null) return null;
    const due = new Set(
      this.deps.sql.exec<{ name: string }>("SELECT name FROM _examples WHERE due_at <= ?", now).toArray().map((r) => r.name),
    );
    for (const example of this.deps.examples) {
      if (due.has(example.name)) await this.bringUpToDate(example);
    }
    return this.nextDueSync();
  }

  private async bringUpToDate(example: ExampleVersion): Promise<void> {
    const row = this.rows().find(({ name }) => name === example.name)!;
    try {
      const exists = this.deps.siteExistsSync(row.site_id);
      if (!exists && row.state !== "pending") return this.settleSync(row, "deleted", row.applied_commit);
      if (!exists) await this.createSite(example, row.site_id);
      if (row.state === "pending") {
        this.deps.sql.exec("UPDATE _examples SET state = 'importing' WHERE name = ?", row.name);
      }

      const outcome = await this.deps.importSite(row.site_id, {
        commit: example.commit,
        pack: await example.pack(),
        replaces: row.applied_commit,
        seed: row.applied_commit === null,
        actor: EXAMPLES_ACTOR,
      });
      if (outcome === "diverged") this.settleSync(row, "diverged", row.applied_commit);
      else this.settleSync(row, "imported", example.commit);
    } catch (err) {
      this.retryLaterSync(row, err);
    }
  }

  private async createSite(example: ExampleVersion, siteId: string): Promise<void> {
    await this.deps.provisionSite({
      id: siteId,
      name: example.title,
      ownerId: null,
      folderId: await this.examplesFolder(),
      actor: EXAMPLES_ACTOR,
    });
  }

  private async examplesFolder(): Promise<string> {
    try {
      return (await this.deps.createFolder({ name: EXAMPLES_FOLDER, actor: EXAMPLES_ACTOR })).id;
    } catch (err) {
      const existing = toFlamingoError(err).details?.existingFolderId;
      if (typeof existing === "string") return existing;
      throw err;
    }
  }

  private settleSync(row: ExampleRow, state: ExampleState, appliedCommit: string | null): void {
    this.deps.sql.exec(
      `UPDATE _examples SET state = ?, applied_commit = ?, due_at = NULL, attempts = 0, error = NULL, updated_at = ?
       WHERE name = ?`,
      state,
      appliedCommit,
      new Date().toISOString(),
      row.name,
    );
  }

  private retryLaterSync(row: ExampleRow, err: unknown): void {
    const attempts = row.attempts + 1;
    const now = Date.now();
    const { message } = toFlamingoError(err);
    console.error(`Could not import the example '${row.name}' (attempt ${attempts} of ${MAX_ATTEMPTS}): ${message}`);
    this.deps.sql.exec(
      "UPDATE _examples SET attempts = ?, due_at = ?, error = ?, updated_at = ? WHERE name = ?",
      attempts,
      attempts < MAX_ATTEMPTS ? now + RETRY_BASE_MS * 2 ** (attempts - 1) : null,
      message,
      new Date(now).toISOString(),
      row.name,
    );
  }

  private rows(): ExampleRow[] {
    return this.deps.sql
      .exec<ExampleRow>("SELECT name, site_id, target_commit, attempts, applied_commit, state FROM _examples")
      .toArray();
  }

  private nextDueSync(): number | null {
    return this.deps.sql.exec<{ at: number | null }>("SELECT MIN(due_at) AS at FROM _examples").one().at;
  }
}
