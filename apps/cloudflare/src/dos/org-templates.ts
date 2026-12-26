import type { TemplateVersion } from "@flamingo/templates";
import {
  createId,
  FlamingoError,
  toFlamingoError,
  type ActorAgentContext,
  type AuditActor,
  type SiteFolder,
  type SiteMeta,
} from "@flamingo/protocol";
import type { GitImportOutcome } from "./database-git.ts";
import { enqueueInheritedRoleSyncSync } from "./folders/inherited-sync.ts";
import type { SiteImportInput } from "./site-import.ts";

/**
 * The templates Flamingo ships, kept in every organization as sites of its own.
 *
 * `_templates` records what was done with each, as a migrations table does: it is compared with the
 * versions the running code bundles whenever the organization's object starts, so a deploy that
 * changed a template is picked up by the first start after it. What is due then runs from the
 * alarm, one template at a time, each retried on its own.
 *
 * Those sites are the organization's own copies, kept up to date. `createSite` makes someone a
 * site of their own from a template, which is theirs from the start: nothing here follows it.
 */
export const TEMPLATES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _templates (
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
type TemplateState = "pending" | "importing" | "imported" | "diverged" | "deleted";

type TemplateRow = {
  name: string;
  site_id: string;
  target_commit: string;
  attempts: number;
  applied_commit: string | null;
  state: TemplateState;
};

/**
 * Templates were called examples: rename the ledger and the folder of organizations made then, once.
 * The folder keeps its new name only if nobody has a "Templates" folder already.
 */
export function renameExamplesSync(sql: SqlStorage): void {
  if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_examples'").toArray().length === 0) return;
  sql.exec("ALTER TABLE _examples RENAME TO _templates");
  const [folder] = sql
    .exec<{ id: string }>(
      `UPDATE _folders SET name = ?
       WHERE name = 'Examples'
         AND id IN (SELECT folder_id FROM _databases WHERE id IN (SELECT site_id FROM _templates))
         AND NOT EXISTS (SELECT 1 FROM _folders WHERE LOWER(name) = LOWER(?))
       RETURNING id`,
      TEMPLATES_FOLDER,
      TEMPLATES_FOLDER,
    )
    .toArray();
  if (!folder) return;
  // Sites show which folder a role of theirs comes from.
  const affected = sql
    .exec<{ id: string }>(
      "SELECT id FROM _databases WHERE folder_id = ? AND EXISTS (SELECT 1 FROM _folder_roles WHERE folder_id = ?)",
      folder.id,
      folder.id,
    )
    .toArray();
  enqueueInheritedRoleSyncSync(sql, affected.map(({ id }) => id));
}

export const TEMPLATES_FOLDER = "Templates";
const TEMPLATES_ACTOR: AuditActor = { id: null, type: "system", name: "Flamingo templates", source: "system" };

const RETRY_BASE_MS = 30_000;
/** After this many failures a template waits for its next version. */
const MAX_ATTEMPTS = 8;

interface NewSiteInput {
  id?: string;
  name: string;
  ownerId: string | null;
  folderId: string | null;
  actorAgent?: ActorAgentContext | null;
  actor: AuditActor;
}

export interface TemplateSiteInput extends Omit<NewSiteInput, "name"> {
  template: string;
  /** Default: the template's title. */
  name?: string;
}

export interface OrgTemplatesDependencies {
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  /** Whether this server gives organizations the templates at all. */
  enabled: boolean;
  /** The templates the running code bundles. */
  templates: readonly TemplateVersion[];
  /** Whether the organization exists and is here to stay (a temporary one gets no templates). */
  isPermanentSync(): boolean;
  getSiteSync(siteId: string): SiteMeta | null;
  createFolder(input: { name: string; actor: AuditActor }): Promise<SiteFolder>;
  provisionSite(input: NewSiteInput & { template: string }): Promise<{ database: SiteMeta; created: boolean }>;
  deleteSite(siteId: string, actor: AuditActor): Promise<unknown>;
  importSite(siteId: string, input: SiteImportInput): Promise<GitImportOutcome>;
}

export class OrgTemplatesStore {
  constructor(private readonly deps: OrgTemplatesDependencies) {}

  /**
   * A new site holding the project and seed records of a template. As for any new site, an `id` that
   * is already one of the owner's sites returns that site unchanged.
   */
  async createSite({ template: name, ...input }: TemplateSiteInput): Promise<SiteMeta> {
    const template = this.deps.templates.find((candidate) => candidate.name === name);
    if (!template) {
      const names = this.deps.templates.map((candidate) => candidate.name);
      throw new FlamingoError("NOT_FOUND", `There is no template '${name}'.`, {
        details: { template: name, templates: names },
        hint: names.length > 0 ? `The templates are: ${names.join(", ")}.` : "This server was built without templates.",
      });
    }
    const { database, created } = await this.deps.provisionSite({ ...input, name: input.name ?? template.title, template: name });
    if (!created) return database;
    try {
      await this.importVersion(database.id, template, { replaces: null, actor: input.actor });
    } catch (err) {
      // Half a site would look like a finished one.
      await this.deps.deleteSite(database.id, input.actor).catch((error: unknown) => {
        console.error(`Could not delete site '${database.id}', left unfinished by the template '${name}':`, error);
      });
      throw err;
    }
    return this.deps.getSiteSync(database.id) ?? database;
  }

  /** Note every bundled version not seen before, and return when work is next due (`null`: none is). */
  planSync(now: number): number | null {
    if (!this.deps.enabled || !this.deps.isPermanentSync()) return null;
    const known = new Map(this.rows().map((row) => [row.name, row]));
    const unseen = this.deps.templates.filter(({ name, commit }) => known.get(name)?.target_commit !== commit);
    if (unseen.length > 0) {
      this.deps.transactionSync(() => {
        for (const { name, commit } of unseen) {
          this.deps.sql.exec(
            `INSERT INTO _templates (name, site_id, target_commit, due_at, state, updated_at)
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

  /** Bring every template that is due to its bundled version. Returns when to run again, if at all. */
  async run(now = Date.now()): Promise<number | null> {
    if (this.planSync(now) === null) return null;
    const due = new Set(
      this.deps.sql.exec<{ name: string }>("SELECT name FROM _templates WHERE due_at <= ?", now).toArray().map((r) => r.name),
    );
    for (const template of this.deps.templates) {
      if (due.has(template.name)) await this.bringUpToDate(template);
    }
    return this.nextDueSync();
  }

  private async bringUpToDate(template: TemplateVersion): Promise<void> {
    const row = this.rows().find(({ name }) => name === template.name)!;
    try {
      const exists = this.deps.getSiteSync(row.site_id) !== null;
      if (!exists && row.state !== "pending") return this.settleSync(row, "deleted", row.applied_commit);
      if (!exists) await this.provisionOwnSite(template, row.site_id);
      if (row.state === "pending") {
        this.deps.sql.exec("UPDATE _templates SET state = 'importing' WHERE name = ?", row.name);
      }

      const outcome = await this.importVersion(row.site_id, template, {
        replaces: row.applied_commit,
        actor: TEMPLATES_ACTOR,
      });
      if (outcome === "diverged") this.settleSync(row, "diverged", row.applied_commit);
      else this.settleSync(row, "imported", template.commit);
    } catch (err) {
      this.retryLaterSync(row, err);
    }
  }

  private async provisionOwnSite(template: TemplateVersion, siteId: string): Promise<void> {
    await this.deps.provisionSite({
      id: siteId,
      name: template.title,
      ownerId: null,
      folderId: await this.templatesFolder(),
      actor: TEMPLATES_ACTOR,
      template: template.name,
    });
  }

  /** The seed records come with the first version only: after that they are people's own. */
  private async importVersion(
    siteId: string,
    template: TemplateVersion,
    { replaces, actor }: Pick<SiteImportInput, "replaces" | "actor">,
  ): Promise<GitImportOutcome> {
    const [pack, build] = await Promise.all([template.pack(), template.build()]);
    return this.deps.importSite(siteId, {
      commit: template.commit,
      pack,
      build,
      replaces,
      seed: replaces === null,
      actor,
    });
  }

  private async templatesFolder(): Promise<string> {
    try {
      return (await this.deps.createFolder({ name: TEMPLATES_FOLDER, actor: TEMPLATES_ACTOR })).id;
    } catch (err) {
      const existing = toFlamingoError(err).details?.existingFolderId;
      if (typeof existing === "string") return existing;
      throw err;
    }
  }

  private settleSync(row: TemplateRow, state: TemplateState, appliedCommit: string | null): void {
    this.deps.sql.exec(
      `UPDATE _templates SET state = ?, applied_commit = ?, due_at = NULL, attempts = 0, error = NULL, updated_at = ?
       WHERE name = ?`,
      state,
      appliedCommit,
      new Date().toISOString(),
      row.name,
    );
  }

  private retryLaterSync(row: TemplateRow, err: unknown): void {
    const attempts = row.attempts + 1;
    const now = Date.now();
    const { message } = toFlamingoError(err);
    console.error(`Could not import the template '${row.name}' (attempt ${attempts} of ${MAX_ATTEMPTS}): ${message}`);
    this.deps.sql.exec(
      "UPDATE _templates SET attempts = ?, due_at = ?, error = ?, updated_at = ? WHERE name = ?",
      attempts,
      attempts < MAX_ATTEMPTS ? now + RETRY_BASE_MS * 2 ** (attempts - 1) : null,
      message,
      new Date(now).toISOString(),
      row.name,
    );
  }

  private rows(): TemplateRow[] {
    return this.deps.sql
      .exec<TemplateRow>("SELECT name, site_id, target_commit, attempts, applied_commit, state FROM _templates")
      .toArray();
  }

  private nextDueSync(): number | null {
    return this.deps.sql.exec<{ at: number | null }>("SELECT MIN(due_at) AS at FROM _templates").one().at;
  }
}
