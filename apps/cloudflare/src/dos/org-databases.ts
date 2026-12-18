import {
  createId,
  databaseCopyAuditDetails,
  DatabaseNameSchema,
  FlamingoError,
  type ActorAgentContext,
  type AuditActor,
  type AuthContext,
  type DatabaseCopyOrigin,
  type DatabaseMeta,
  type DatabaseTemplateInfo,
  type OrgOverview,
} from "@flamingo/protocol";
import type { AuditEntryInput, AuditLogStore } from "./audit-log.ts";
import type { OrgFoldersStore } from "./org-folders.ts";
import type { OrgOAuthStore } from "./org-oauth.ts";
import type { OrgQuotaMetaRow, OrgQuotaStore } from "./org-quota.ts";
import type { OrgSlugStore } from "./org-slugs.ts";
import type { OrgTeamStore } from "./org-teams.ts";
import { computeExpectedPreviewVersion, type OrgTemplatesStore } from "./org-templates.ts";

export const DATABASES_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _databases (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    owner_id TEXT,
    folder_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT,
    last_edited_by TEXT,
    last_edit_summary TEXT,
    has_site INTEGER,
    site_route TEXT,
    site_updated_at TEXT,
    site_revision TEXT,
    site_preview_key TEXT,
    site_preview_key_id TEXT,
    site_preview_version TEXT,
    site_preview_updated_at TEXT
  );
`;

export const DATABASE_COLUMN_MIGRATIONS: ReadonlyArray<[table: string, column: string, definition: string]> = [
  ["_databases", "import_token", "TEXT"],
  ["_databases", "import_started_at", "INTEGER"],
  ["_databases", "folder_id", "TEXT"],
  ["_databases", "updated_at", "TEXT"],
  ["_databases", "last_edited_by", "TEXT"],
  ["_databases", "last_edit_summary", "TEXT"],
];

type DatabaseCatalogRow = {
  id: string;
  name: string;
  slug?: string | null;
  owner_id: string | null;
  folder_id: string | null;
  created_at: string;
  updated_at: string | null;
  last_edited_by: string | null;
  last_edit_summary: string | null;
  has_site: number | null;
  site_route: string | null;
  site_updated_at: string | null;
  site_revision: string | null;
  site_preview_key: string | null;
  site_preview_key_id: string | null;
  site_preview_version: string | null;
  site_preview_updated_at: string | null;
};

type DatabaseProvisionRow = DatabaseCatalogRow & {
  import_token: string | null;
  import_started_at: number | null;
};

const DATABASE_CATALOG_SELECT =
  "d.id, d.name, s.slug AS slug, d.owner_id, d.folder_id, d.created_at, d.updated_at, d.last_edited_by, d.last_edit_summary, d.has_site, d.site_route, d.site_updated_at, d.site_revision, d.site_preview_key, d.site_preview_key_id, d.site_preview_version, d.site_preview_updated_at";
const DATABASE_CATALOG_FROM =
  "_databases d LEFT JOIN _database_slugs s ON s.database_id = d.id";

/** How long a copy (template or clone) may run before a retry treats it as stalled and starts over. */
const COPY_IMPORT_TIMEOUT_MS = 10 * 60 * 1000;

function parseStoredActor(raw: string | null): AuditActor | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as AuditActor;
  } catch {
    return null;
  }
}

function rowToDatabaseMeta(
  orgId: string,
  row: DatabaseCatalogRow,
  orgThemeVersion: number,
): DatabaseMeta {
  const hasSite = row.has_site === 1;
  const expectedPreviewVersion = hasSite
    ? computeExpectedPreviewVersion(row.site_revision, orgThemeVersion)
    : null;
  const sitePreviewCached = Boolean(
    hasSite &&
      row.site_preview_key &&
      expectedPreviewVersion &&
      row.site_preview_version === expectedPreviewVersion,
  );
  return {
    id: row.id,
    orgId,
    name: row.name,
    slug: row.slug ?? null,
    ownerId: row.owner_id,
    folderId: row.folder_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? (hasSite ? row.site_updated_at : null) ?? row.created_at,
    lastEditedBy: parseStoredActor(row.last_edited_by),
    lastEditSummary: row.last_edit_summary ?? null,
    hasSite,
    siteRoute: hasSite ? row.site_route : null,
    siteUpdatedAt: hasSite ? row.site_updated_at : null,
    sitePreviewVersion: expectedPreviewVersion,
    sitePreviewCached,
  };
}

export interface OrgDatabasesMetaRow extends OrgQuotaMetaRow {
  name: string;
  temporary_expires_at: number | null;
  org_slug: string | null;
}

export interface OrgDatabaseActivityInput {
  orgId: string;
  databaseId: string;
  databaseName: string;
  kind: "database.create" | "database.clone" | "database.delete" | "database.rename";
  title: string;
  body?: string | null;
  href: string;
  actor: AuditActor;
  recipientUserIds: Array<string | null | undefined>;
  touchOrg: false;
  recordMemberEdit?: boolean;
  nowIso: string;
}

export interface OrgDatabaseInitializeInput {
  orgId: string;
  databaseId: string;
  name: string;
  ownerId: string | null;
  folderId?: string | null;
  folderName?: string | null;
  copiedFrom?: DatabaseCopyOrigin | null;
  importToken?: string;
  actorAgent?: ActorAgentContext | null;
  actor?: AuditActor | null;
}

export interface OrgDatabasesDependencies {
  /** Durable Object SQLite & transaction primitives only (never full ctx or OrgDO). */
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  /** Sibling OrgDO sub-stores (narrow Pick surfaces only). */
  slugs: Pick<OrgSlugStore, "getForDatabase" | "assertRequestedAvailableSync" | "assignForDatabaseSync" | "deleteDatabaseSync">;
  folders: Pick<OrgFoldersStore, "findByIdSync" | "assertExistsSync" | "listSync">;
  teams: Pick<OrgTeamStore, "guestDatabases" | "syncUserGrant" | "clearDatabase">;
  quotas: Pick<OrgQuotaStore, "assertCanCreateDatabaseSync" | "returnLeasedOpsSync" | "formatQuotaSummary">;
  oauth: Pick<OrgOAuthStore, "listAgentSummariesSync" | "listOidcProviderSummariesSync">;
  templates: Pick<OrgTemplatesStore, "getDatabaseTemplateSync" | "deleteDatabaseTemplateSync" | "backfillMissingSiteInfo">;
  audit: Pick<AuditLogStore, "recordSync">;
  /** Narrow OrgDO metadata, theme, connection cleanup, asset cleanup, and cross-DO RPC callbacks. */
  getMetaOrNull(): OrgDatabasesMetaRow | null;
  getMetaOrThrow(): OrgDatabasesMetaRow;
  billingMetaSync(): OrgDatabasesMetaRow;
  getOrgThemeVersionSync(): number;
  siteSubdomainBase(): string | null;
  fallbackActor(ownerId: string | null, actorAgent?: ActorAgentContext | null): AuditActor;
  clearConnectionGrantsSync(databaseId: string): void;
  deleteSitePreviewObject(objectKey: string): Promise<void>;
  getDatabaseImportState(orgId: string, databaseId: string, token: string): Promise<"pending" | "completed" | "cancelled" | "unknown">;
  cancelDatabaseImport(orgId: string, databaseId: string, token: string): Promise<boolean>;
  initializeDatabase(orgId: string, databaseId: string, input: OrgDatabaseInitializeInput): Promise<{ initialized: true; databaseId: string }>;
  purgeDatabaseData(orgId: string, databaseId: string): Promise<{ purged: true; returnedOps: number; quotaResetsAt: string | null }>;
  setDatabaseName(orgId: string, databaseId: string, name: string, actor?: AuditActor | null): Promise<void>;
  recordDatabaseExternalAudit(orgId: string, databaseId: string, entry: AuditEntryInput): Promise<void>;
  reportDatabaseActivity(input: OrgDatabaseActivityInput): Promise<void>;
}

/**
 * Organization Databases Catalog (`_databases`), provisioning & import finalization,
 * atomic rename/slug updates, deletion, and overview listing sub-store for `OrgDO`.
 */
export class OrgDatabasesStore {
  constructor(private readonly deps: OrgDatabasesDependencies) {}

  /* ----------------------------- Catalog Lookups ----------------------------- */

  private selectCatalogRowSync(databaseId: string): DatabaseCatalogRow | null {
    return this.deps.sql
      .exec<DatabaseCatalogRow>(`SELECT ${DATABASE_CATALOG_SELECT} FROM ${DATABASE_CATALOG_FROM} WHERE d.id = ?`, databaseId)
      .toArray()[0] ?? null;
  }

  private selectAllCatalogRowsSync(): DatabaseCatalogRow[] {
    return this.deps.sql
      .exec<DatabaseCatalogRow>(`SELECT ${DATABASE_CATALOG_SELECT} FROM ${DATABASE_CATALOG_FROM} ORDER BY d.created_at ASC`)
      .toArray();
  }

  private selectProvisionRowSync(databaseId: string): DatabaseProvisionRow | undefined {
    return this.deps.sql
      .exec<DatabaseProvisionRow>(
        `SELECT ${DATABASE_CATALOG_SELECT}, d.import_token, d.import_started_at FROM ${DATABASE_CATALOG_FROM} WHERE d.id = ?`,
        databaseId,
      )
      .toArray()[0];
  }

  getDatabaseMetaSync(databaseId: string): DatabaseMeta | null {
    const meta = this.deps.getMetaOrThrow();
    const row = this.selectCatalogRowSync(databaseId);
    if (!row) return null;
    return rowToDatabaseMeta(meta.org_id, row, this.deps.getOrgThemeVersionSync());
  }

  /* ----------------------------- Slug Context & Overview ----------------------------- */

  /** Return this org's slug, a single database's slug, and its template record in one DO roundtrip. */
  getDatabaseSlugContext(databaseId: string): {
    orgSlug: string | null;
    databaseSlug: string | null;
    template: DatabaseTemplateInfo | null;
  } {
    const meta = this.deps.getMetaOrNull();
    if (!meta) return { orgSlug: null, databaseSlug: null, template: null };
    return {
      orgSlug: meta.org_slug ?? null,
      databaseSlug: this.deps.slugs.getForDatabase(databaseId),
      template: this.deps.templates.getDatabaseTemplateSync(databaseId),
    };
  }

  async setDatabaseSlug(
    databaseId: string,
    rawSlug: string,
    opts?: { actor?: AuditActor | null },
  ): Promise<{ databaseId: string; slug: string; orgSlug: string | null; database: DatabaseMeta }> {
    const database = await this.updateDatabase({ databaseId, slug: rawSlug, actor: opts?.actor });
    const meta = this.deps.getMetaOrThrow();
    return { databaseId: database.id, slug: database.slug!, orgSlug: meta.org_slug ?? null, database };
  }

  async getOverview(caller: Pick<AuthContext, "uid" | "member" | "isGuest">): Promise<OrgOverview> {
    if (!caller) throw new FlamingoError("UNAUTHENTICATED", "A caller is required for organization discovery.");
    return this.readOverview(caller);
  }

  /** Only for platform administration after its independent superadmin check. */
  async getInternalOverview(): Promise<OrgOverview> {
    return this.readOverview(null);
  }

  private async readOverview(caller: Pick<AuthContext, "uid" | "member" | "isGuest"> | null): Promise<OrgOverview> {
    const meta = this.deps.transactionSync(() => this.deps.billingMetaSync());
    let dbRows = this.selectAllCatalogRowsSync();

    const missingSiteIds = dbRows.filter((d) => d.has_site === null).map((d) => d.id);
    if (missingSiteIds.length > 0) {
      await this.deps.templates.backfillMissingSiteInfo(meta.org_id, missingSiteIds);
      dbRows = this.selectAllCatalogRowsSync();
    }

    const guest = caller?.isGuest || caller?.member?.isGuest || caller?.member?.roles.includes("guest");
    if (guest && caller) {
      const visible = this.deps.teams.guestDatabases(caller.uid ?? "", caller.member?.dbGrants ?? []);
      dbRows = dbRows.filter((row) => visible.has(row.id));
    }
    const themeVersion = this.deps.getOrgThemeVersionSync();
    const databases = dbRows.map((d) => rowToDatabaseMeta(meta.org_id, d, themeVersion));
    const folders = this.deps.folders.listSync(meta.org_id, guest ? new Set(databases.map((db) => db.folderId)) : null);
    const agents = this.deps.oauth.listAgentSummariesSync();
    const oidcProviders = this.deps.oauth.listOidcProviderSummariesSync();

    return {
      orgId: meta.org_id,
      name: meta.name,
      orgSlug: meta.org_slug ?? null,
      siteSubdomainBase: this.deps.siteSubdomainBase(),
      plan: meta.plan,
      ...(meta.temporary === 1
        ? {
            temporary: true,
            temporaryExpiresAt:
              meta.temporary_expires_at !== null ? new Date(meta.temporary_expires_at).toISOString() : null,
          }
        : {}),
      databases,
      folders,
      agents: guest ? [] : agents,
      oidcProviders: guest ? [] : oidcProviders,
      quota: this.deps.quotas.formatQuotaSummary(meta),
    };
  }

  /* ----------------------------- Provisioning & Imports ----------------------------- */

  /**
   * Create a new Database within this Org.
   * Initializes the corresponding DatabaseDO via Workers RPC and automatically grants
   * the creating user/principal the database-scoped `owner` role.
   * Returns the existing database when `id` is already taken.
   */
  async createDatabase(input: {
    name: string;
    ownerId: string | null;
    id?: string;
    slug?: string;
    folderId?: string | null;
    actorAgent?: ActorAgentContext | null;
    actor?: AuditActor | null;
  }): Promise<DatabaseMeta> {
    return (await this.provisionDatabase(input)).database;
  }

  /**
   * Like `createDatabase`, but says whether this call created the database (`created: false` =
   * `id` existed). With `importToken` the new database stays closed while a copy (template or clone)
   * fills it (`finishImport`); meanwhile the same `id` is refused rather than reported as ready. A copy
   * that stopped without finishing is reconciled: completed ones open, stalled ones are replaced.
   */
  async provisionDatabase(input: {
    name: string;
    ownerId: string | null;
    id?: string;
    slug?: string;
    folderId?: string | null;
    importToken?: string;
    actorAgent?: ActorAgentContext | null;
    actor?: AuditActor | null;
    copiedFrom?: DatabaseCopyOrigin | null;
  }): Promise<{ database: DatabaseMeta; created: boolean }> {
    const meta = this.deps.getMetaOrThrow();
    const dbId = input.id ?? createId("database");
    const folderId = input.folderId?.trim() || null;
    const now = new Date().toISOString();

    let existing = this.selectProvisionRowSync(dbId);

    if (existing?.import_token) {
      const token = existing.import_token;
      const state = await this.deps.getDatabaseImportState(meta.org_id, dbId, token);
      const stalled = Date.now() - (existing.import_started_at ?? 0) >= COPY_IMPORT_TIMEOUT_MS;
      if (state === "completed") {
        // The copy completed (its database recorded it) but was never marked finished here.
        this.deps.sql.exec(
          "UPDATE _databases SET import_token = NULL, import_started_at = NULL WHERE id = ? AND import_token = ?",
          dbId,
          token,
        );
        existing = { ...existing, import_token: null };
      } else if (
        state === "cancelled" ||
        (state === "pending" && stalled && (await this.deps.cancelDatabaseImport(meta.org_id, dbId, token)))
      ) {
        // A cancelled or stalled copy never opened, so nothing anyone saved is lost: start over.
        await this.deleteDatabase({ databaseId: dbId, confirmDatabaseId: dbId });
        existing = undefined;
      } else {
        throw new FlamingoError(
          "VERSION_CONFLICT",
          state === "unknown"
            ? `Database '${dbId}' has an unfinished copy whose state is unknown.`
            : `Database '${dbId}' is still being filled with a copy.`,
          {
            hint:
              state === "unknown"
                ? "Delete the database and copy it again under a new id."
                : "Wait a moment and retry with the same id: you'll get the database once the copy is complete.",
          },
        );
      }
    }
    if (existing) {
      const assignedSlug = this.deps.transactionSync(() =>
        this.deps.slugs.assignForDatabaseSync(existing!.id, existing!.name),
      );
      if (existing.has_site === null) {
        await this.deps.templates.backfillMissingSiteInfo(meta.org_id, [existing.id]);
        existing = this.selectProvisionRowSync(dbId) ?? existing;
      }
      return {
        database: rowToDatabaseMeta(
          meta.org_id,
          { ...existing, slug: existing.slug ?? assignedSlug },
          this.deps.getOrgThemeVersionSync(),
        ),
        created: false,
      };
    }

    this.deps.quotas.assertCanCreateDatabaseSync(meta);

    const folderRow = folderId ? this.deps.folders.assertExistsSync(folderId) : null;
    if (input.slug !== undefined) {
      this.deps.slugs.assertRequestedAvailableSync(input.slug, dbId);
    }
    const resolvedActor = input.actor ?? this.deps.fallbackActor(input.ownerId, input.actorAgent);

    // Initialize DatabaseDO via Workers RPC first (external I/O outside transactionSync)
    await this.deps.initializeDatabase(meta.org_id, dbId, {
      orgId: meta.org_id,
      databaseId: dbId,
      name: input.name,
      ownerId: input.ownerId,
      folderId: folderRow?.id ?? null,
      folderName: folderRow?.name ?? null,
      copiedFrom: input.copiedFrom ?? null,
      ...(input.importToken ? { importToken: input.importToken } : {}),
      ...(input.actorAgent ? { actorAgent: input.actorAgent } : {}),
      actor: resolvedActor,
    });

    // Re-check folder existence after async DatabaseDO init (in case folder was deleted concurrently)
    const finalFolderRow = folderId ? this.deps.folders.findByIdSync(folderId) : null;
    const finalFolderId = finalFolderRow ? finalFolderRow.id : null;

    const createSummary =
      input.copiedFrom?.kind === "clone"
        ? "Cloned database"
        : input.copiedFrom?.kind === "template"
          ? "Created from template"
          : "Created database";

    const assignedSlug = this.deps.transactionSync(() => {
      this.deps.sql.exec(
        "INSERT INTO _databases (id, name, owner_id, folder_id, created_at, updated_at, last_edited_by, last_edit_summary, import_token, import_started_at, has_site) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        dbId, input.name, input.ownerId, finalFolderId, now, now, JSON.stringify(resolvedActor), createSummary,
        input.importToken ?? null, input.importToken ? Date.now() : null, input.importToken ? null : 0,
      );
      const slug = this.deps.slugs.assignForDatabaseSync(dbId, input.name, input.slug, now);
      if (input.ownerId) this.deps.teams.syncUserGrant(dbId, input.ownerId, true);
      this.deps.audit.recordSync({
        action: "database.create",
        resourceType: "database",
        resourceId: dbId,
        resourceName: input.name,
        actor: resolvedActor,
        details: {
          ...(finalFolderId ? { folderId: finalFolderId, folderName: finalFolderRow?.name ?? null } : {}),
          ...databaseCopyAuditDetails(input.copiedFrom),
        },
        nowIso: now,
      });
      return slug;
    });

    await this.deps.reportDatabaseActivity({
      orgId: meta.org_id,
      databaseId: dbId,
      databaseName: input.name,
      kind: input.copiedFrom?.kind === "clone" ? "database.clone" : "database.create",
      title: `${createSummary} "${input.name}"`,
      body: finalFolderRow ? `Folder: ${finalFolderRow.name}` : null,
      href: `/databases/${encodeURIComponent(dbId)}`,
      actor: resolvedActor,
      recipientUserIds: [input.ownerId],
      touchOrg: false,
      nowIso: now,
    });

    return {
      database: {
        id: dbId, orgId: meta.org_id, name: input.name, slug: assignedSlug,
        ownerId: input.ownerId, folderId: finalFolderId, createdAt: now, updatedAt: now,
        lastEditedBy: resolvedActor, lastEditSummary: createSummary,
        hasSite: false, siteRoute: null, siteUpdatedAt: null, sitePreviewVersion: null, sitePreviewCached: false,
      },
      created: true,
    };
  }

  /** Record a database edit timestamp and summary for org-wide "Recently edited" views. */
  async touchDatabaseActivity(input: {
    databaseId: string;
    updatedAt?: string;
    actor?: AuditActor | null;
    summary?: string | null;
  }): Promise<void> {
    if (!this.deps.getMetaOrNull()) return;
    const updatedAt = input.updatedAt ?? new Date().toISOString();
    const actorJson = input.actor ? JSON.stringify(input.actor) : null;
    const summary = input.summary ? input.summary.slice(0, 160) : null;
    this.deps.sql.exec(
      `UPDATE _databases
       SET updated_at = CASE WHEN updated_at IS NULL OR updated_at < ? THEN ? ELSE updated_at END,
           last_edited_by = COALESCE(?, last_edited_by),
           last_edit_summary = COALESCE(?, last_edit_summary)
       WHERE id = ?`,
      updatedAt,
      updatedAt,
      actorJson,
      summary,
      input.databaseId,
    );
  }

  async getDatabaseMeta(databaseId: string): Promise<DatabaseMeta | null> {
    const meta = this.deps.getMetaOrThrow();
    let row = this.selectCatalogRowSync(databaseId);
    if (!row) return null;
    if (row.has_site === null) {
      await this.deps.templates.backfillMissingSiteInfo(meta.org_id, [row.id]);
      row = this.selectCatalogRowSync(databaseId);
      if (!row) return null;
    }
    return rowToDatabaseMeta(meta.org_id, row, this.deps.getOrgThemeVersionSync());
  }

  /** Mark a copy complete (only the provisioning that started it can). */
  async finishImport(databaseId: string, importToken: string): Promise<void> {
    this.deps.sql.exec(
      "UPDATE _databases SET import_token = NULL, import_started_at = NULL WHERE id = ? AND import_token = ?",
      databaseId,
      importToken,
    );
  }

  /**
   * Remove a database whose copy failed: only if it is still that copy here and the
   * database itself agrees to cancel it (if it completed and opened, it is kept).
   */
  async abortImport(databaseId: string, importToken: string): Promise<void> {
    const meta = this.deps.getMetaOrThrow();
    const row = this.deps.sql
      .exec<{ import_token: string | null }>("SELECT import_token FROM _databases WHERE id = ?", databaseId)
      .toArray()[0];
    if (row?.import_token !== importToken) return;
    if (await this.deps.cancelDatabaseImport(meta.org_id, databaseId, importToken)) {
      await this.deleteDatabase({ databaseId, confirmDatabaseId: databaseId });
    } else if ((await this.deps.getDatabaseImportState(meta.org_id, databaseId, importToken)) === "completed") {
      await this.finishImport(databaseId, importToken);
    }
  }

  /* ----------------------------- Delete & Atomic Rename/Slug Update ----------------------------- */

  async deleteDatabase(input: {
    databaseId: string;
    confirmDatabaseId: string;
    actor?: AuditActor | null;
  }): Promise<{ deleted: true; databaseId: string }> {
    const meta = this.deps.getMetaOrThrow();
    if (input.databaseId !== input.confirmDatabaseId) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "confirmDatabaseId must exactly match databaseId to delete a database.",
      );
    }
    const existing = this.deps.sql
      .exec<{ id: string; name: string; owner_id: string | null; folder_id: string | null; site_preview_key: string | null }>(
        "SELECT id, name, owner_id, folder_id, site_preview_key FROM _databases WHERE id = ?",
        input.databaseId,
      )
      .toArray()[0];
    if (!existing) throw new FlamingoError("NOT_FOUND", `Database '${input.databaseId}' not found.`);

    const purged = await this.deps.purgeDatabaseData(meta.org_id, input.databaseId);
    if (existing.site_preview_key) await this.deps.deleteSitePreviewObject(existing.site_preview_key);

    const resolvedDeleteActor = input.actor ?? this.deps.fallbackActor(null);
    const deleteNow = new Date().toISOString();
    this.deps.transactionSync(() => {
      // Operations still leased to the database come back to the organization (this period's only).
      this.deps.quotas.returnLeasedOpsSync(purged.returnedOps, purged.quotaResetsAt);
      const prevFolder = existing.folder_id ? this.deps.folders.findByIdSync(existing.folder_id) : null;
      this.deps.templates.deleteDatabaseTemplateSync(input.databaseId);
      this.deps.clearConnectionGrantsSync(input.databaseId);
      this.deps.teams.clearDatabase(input.databaseId);
      this.deps.slugs.deleteDatabaseSync(input.databaseId);
      this.deps.sql.exec("DELETE FROM _databases WHERE id = ?", input.databaseId);
      this.deps.audit.recordSync({
        action: "database.delete", resourceType: "database", resourceId: existing.id, resourceName: existing.name,
        actor: resolvedDeleteActor,
        details: existing.folder_id ? { previousFolderId: existing.folder_id, previousFolderName: prevFolder?.name ?? null } : {},
        nowIso: deleteNow,
      });
    });
    await this.deps.reportDatabaseActivity({
      orgId: meta.org_id, databaseId: existing.id, databaseName: existing.name,
      kind: "database.delete", title: `Deleted database "${existing.name}"`, href: "/databases",
      actor: resolvedDeleteActor, recipientUserIds: [existing.owner_id],
      touchOrg: false, recordMemberEdit: false, nowIso: deleteNow,
    });
    return { deleted: true, databaseId: input.databaseId };
  }

  async updateDatabase(input: {
    databaseId: string;
    name?: string;
    slug?: string;
    actor?: AuditActor | null;
  }): Promise<DatabaseMeta> {
    const meta = this.deps.getMetaOrThrow();
    const hasName = input.name !== undefined;
    const hasSlug = input.slug !== undefined;
    if (!hasName && !hasSlug) {
      throw new FlamingoError("INVALID_QUERY", "Provide database 'name' and/or 'slug'.");
    }

    let nextName: string | undefined;
    if (hasName) {
      const parsed = DatabaseNameSchema.safeParse(input.name);
      if (!parsed.success) {
        throw new FlamingoError(
          "INVALID_QUERY",
          "Database 'name' must be between 1 and 64 non-whitespace characters.",
        );
      }
      nextName = parsed.data;
    }

    const resolvedActor = input.actor ?? this.deps.fallbackActor(null);
    const nowIso = new Date().toISOString();

    const { updated, previousName, previousSlug, nameChanged, slugChanged, ownerId } =
      this.deps.transactionSync(() => {
        const db = this.selectCatalogRowSync(input.databaseId);
        if (!db) throw new FlamingoError("NOT_FOUND", `Database '${input.databaseId}' not found.`);

        const effectiveName = nextName ?? db.name;
        const didRename = nextName !== undefined && db.name !== nextName;
        const prevSlug = db.slug ?? null;
        const effectiveSlug = hasSlug
          ? this.deps.slugs.assignForDatabaseSync(db.id, effectiveName, input.slug, nowIso)
          : prevSlug;
        const didChangeSlug = hasSlug && prevSlug !== effectiveSlug;

        const summary =
          didRename && didChangeSlug
            ? `Renamed to "${effectiveName}" and updated URL slug to "${effectiveSlug}"`
            : didRename
              ? `Renamed to "${effectiveName}"`
              : didChangeSlug
                ? `Updated URL slug to "${effectiveSlug}"`
                : db.last_edit_summary;

        if (didRename || didChangeSlug) {
          this.deps.sql.exec(
            "UPDATE _databases SET name = ?, updated_at = ?, last_edited_by = ?, last_edit_summary = ? WHERE id = ?",
            effectiveName, nowIso, JSON.stringify(resolvedActor), summary, db.id,
          );
        }

        const auditBase = {
          resourceType: "database" as const,
          resourceId: db.id,
          resourceName: effectiveName,
          actor: resolvedActor,
          nowIso,
        };
        if (didRename) {
          this.deps.audit.recordSync({ ...auditBase, action: "database.rename", details: { previousName: db.name, name: effectiveName } });
        }
        if (didChangeSlug) {
          this.deps.audit.recordSync({ ...auditBase, action: "database.slug", details: { previousSlug: prevSlug, slug: effectiveSlug } });
        }

        const nextRow = didRename || didChangeSlug
          ? { ...db, name: effectiveName, slug: effectiveSlug, updated_at: nowIso, last_edited_by: JSON.stringify(resolvedActor), last_edit_summary: summary }
          : { ...db, slug: effectiveSlug };
        return {
          updated: rowToDatabaseMeta(meta.org_id, nextRow, this.deps.getOrgThemeVersionSync()),
          previousName: db.name,
          previousSlug: prevSlug,
          nameChanged: didRename,
          slugChanged: didChangeSlug,
          ownerId: db.owner_id,
        };
      });

    const sideEffects: Promise<unknown>[] = [];
    if (hasName) {
      // Keep DatabaseDO's internal display name and per-DB rename audit log in sync (outside transactionSync).
      sideEffects.push(this.deps.setDatabaseName(meta.org_id, updated.id, updated.name, resolvedActor));
    }
    if (slugChanged) {
      sideEffects.push(
        this.deps
          .recordDatabaseExternalAudit(meta.org_id, updated.id, {
            action: "database.slug",
            resourceType: "database",
            resourceId: updated.id,
            resourceName: updated.name,
            actor: resolvedActor,
            details: { previousSlug, slug: updated.slug },
            nowIso,
          })
          .catch(() => {}),
      );
    }
    if (nameChanged || slugChanged) {
      const activityTitle =
        nameChanged && slugChanged
          ? `Renamed "${previousName}" to "${updated.name}" and updated URL slug to "${updated.slug}"`
          : nameChanged
            ? `Renamed "${previousName}" to "${updated.name}"`
            : `Updated URL slug for "${updated.name}" to "${updated.slug}"`;
      sideEffects.push(
        this.deps.reportDatabaseActivity({
          orgId: meta.org_id,
          databaseId: updated.id,
          databaseName: updated.name,
          kind: "database.rename",
          title: activityTitle,
          href: `/databases/${encodeURIComponent(updated.id)}`,
          actor: resolvedActor,
          recipientUserIds: [ownerId],
          touchOrg: false,
          nowIso,
        }),
      );
    }
    if (sideEffects.length > 0) await Promise.all(sideEffects);
    return updated;
  }

  async renameDatabase(input: { databaseId: string; name: string; actor?: AuditActor | null }): Promise<DatabaseMeta> {
    return this.updateDatabase(input);
  }
}
