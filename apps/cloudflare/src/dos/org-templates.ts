import {
  FlamingoError,
  type AuditActor,
  type DatabaseTemplateInfo,
  type OrgThemeRecord,
  type TemplateVisibility,
} from "@flamingo/protocol";
import type { AuditEntryInput, AuditLogStore } from "./audit-log.ts";

export const TEMPLATES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _templates (
    database_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    visibility TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

export const SITE_COLUMN_MIGRATIONS: ReadonlyArray<[table: string, column: string, definition: string]> = [
  ["_databases", "has_site", "INTEGER"],
  ["_databases", "site_route", "TEXT"],
  ["_databases", "site_updated_at", "TEXT"],
  ["_databases", "site_revision", "TEXT"],
  ["_databases", "site_preview_key", "TEXT"],
  ["_databases", "site_preview_key_id", "TEXT"],
  ["_databases", "site_preview_version", "TEXT"],
  ["_databases", "site_preview_updated_at", "TEXT"],
];

export interface DatabaseSitePreviewState {
  id: string;
  orgId: string;
  name: string;
  hasSite: boolean;
  siteRoute: string | null;
  siteUpdatedAt: string | null;
  siteRevision: string | null;
  sitePreviewKey: string | null;
  /** The data key the preview is stored under (`null`: stored without a customer key). */
  sitePreviewKeyId: string | null;
  sitePreviewVersion: string | null;
  sitePreviewUpdatedAt: string | null;
  expectedPreviewVersion: string | null;
  orgThemeVersion: number;
  orgThemeRecord: OrgThemeRecord | null;
}

type DatabaseSiteRow = {
  id: string;
  name: string;
  has_site: number | null;
  site_route: string | null;
  site_updated_at: string | null;
  site_revision: string | null;
  site_preview_key: string | null;
  site_preview_key_id: string | null;
  site_preview_version: string | null;
  site_preview_updated_at: string | null;
};

const DATABASE_SITE_SELECT =
  "id, name, has_site, site_route, site_updated_at, site_revision, site_preview_key, site_preview_key_id, site_preview_version, site_preview_updated_at";

export function computeExpectedPreviewVersion(siteRevision: string | null, orgThemeVersion: number): string | null {
  if (!siteRevision) return null;
  return `member-v1-${siteRevision}-t${orgThemeVersion}`;
}

export interface OrgTemplatesMetaRow {
  org_id: string;
}

export interface OrgTemplatesDependencies {
  /** Durable Object SQLite & transaction primitives only (never full ctx or OrgDO). */
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  /** Audit log sub-store. */
  audit: Pick<AuditLogStore, "recordSync">;
  /** Narrow OrgDO metadata, theme, preview asset cleanup, and cross-DO RPC callbacks. */
  getMetaOrNull(): OrgTemplatesMetaRow | null;
  getMetaOrThrow(): OrgTemplatesMetaRow;
  getOrgThemeState(): Promise<{ record: OrgThemeRecord | null; version: number }>;
  fallbackActor(ownerId: string | null): AuditActor;
  deleteSitePreviewObject(objectKey: string): Promise<void>;
  getDatabaseSiteSummary(
    orgId: string,
    databaseId: string,
  ): Promise<{
    hasSite: boolean;
    siteRoute: string | null;
    siteUpdatedAt: string | null;
    siteRevision: string | null;
  }>;
  recordDatabaseExternalAudit(orgId: string, databaseId: string, entry: AuditEntryInput): Promise<void>;
}

/**
 * Organization database templates (`_templates`) and cached hosted-site / preview state
 * (`_databases` site columns) sub-store for `OrgDO`.
 */
export class OrgTemplatesStore {
  constructor(private readonly deps: OrgTemplatesDependencies) {}

  /* ----------------------------- Site Info & Preview State ----------------------------- */

  async backfillMissingSiteInfo(orgId: string, missingDbIds: string[]): Promise<void> {
    if (missingDbIds.length === 0) return;
    await Promise.all(
      missingDbIds.map(async (dbId) => {
        try {
          const summary = await this.deps.getDatabaseSiteSummary(orgId, dbId);
          this.deps.sql.exec(
            `UPDATE _databases
             SET has_site = ?, site_route = ?, site_updated_at = ?, site_revision = ?
             WHERE id = ? AND has_site IS NULL`,
            summary.hasSite ? 1 : 0,
            summary.siteRoute,
            summary.siteUpdatedAt,
            summary.siteRevision,
            dbId,
          );
        } catch {
          // Leave has_site NULL if an individual DatabaseDO cannot be reached right now.
        }
      }),
    );
  }

  /** Update a database's cached hosted-site status when its `flamingo:pages` collection changes. */
  async setDatabaseSiteInfo(input: {
    databaseId: string;
    hasSite: boolean;
    siteRoute: string | null;
    siteUpdatedAt: string | null;
    siteRevision: string | null;
  }): Promise<void> {
    this.deps.getMetaOrThrow();
    const existing = this.deps.sql
      .exec<{ id: string; site_preview_key: string | null }>(
        "SELECT id, site_preview_key FROM _databases WHERE id = ?",
        input.databaseId,
      )
      .toArray()[0];
    if (!existing) return;

    if (!input.hasSite) {
      this.deps.sql.exec(
        `UPDATE _databases
         SET has_site = 0,
             site_route = NULL,
             site_updated_at = NULL,
             site_revision = NULL,
             site_preview_key = NULL,
             site_preview_key_id = NULL,
             site_preview_version = NULL,
             site_preview_updated_at = NULL
         WHERE id = ?`,
        input.databaseId,
      );
      if (existing.site_preview_key) await this.deps.deleteSitePreviewObject(existing.site_preview_key);
      return;
    }

    this.deps.sql.exec(
      `UPDATE _databases
       SET has_site = 1,
           site_route = ?,
           site_updated_at = ?,
           site_revision = ?
       WHERE id = ?`,
      input.siteRoute,
      input.siteUpdatedAt,
      input.siteRevision,
      input.databaseId,
    );
  }

  /** Clear cached site metadata so the next read lazily re-syncs from DatabaseDO (e.g. after PITR restore). */
  async resetDatabaseSiteInfo(databaseId: string): Promise<void> {
    this.deps.getMetaOrThrow();
    this.deps.sql.exec(
      `UPDATE _databases
       SET has_site = NULL,
           site_preview_version = NULL
       WHERE id = ?`,
      databaseId,
    );
  }

  async getDatabaseSitePreviewState(databaseId: string): Promise<DatabaseSitePreviewState | null> {
    const meta = this.deps.getMetaOrThrow();
    let row = this.deps.sql
      .exec<DatabaseSiteRow>(`SELECT ${DATABASE_SITE_SELECT} FROM _databases WHERE id = ?`, databaseId)
      .toArray()[0];
    if (!row) return null;
    if (row.has_site === null) {
      await this.backfillMissingSiteInfo(meta.org_id, [row.id]);
      row = this.deps.sql
        .exec<DatabaseSiteRow>(`SELECT ${DATABASE_SITE_SELECT} FROM _databases WHERE id = ?`, databaseId)
        .toArray()[0];
      if (!row) return null;
    }
    const themeState = await this.deps.getOrgThemeState();
    const hasSite = row.has_site === 1;
    const expectedPreviewVersion = hasSite
      ? computeExpectedPreviewVersion(row.site_revision, themeState.version)
      : null;
    return {
      id: row.id,
      orgId: meta.org_id,
      name: row.name,
      hasSite,
      siteRoute: hasSite ? row.site_route : null,
      siteUpdatedAt: hasSite ? row.site_updated_at : null,
      siteRevision: hasSite ? row.site_revision : null,
      // Never expose a legacy thumbnail, even to the stale-on-error fallback.
      sitePreviewKey: hasSite && row.site_preview_version?.startsWith("member-v1-") ? row.site_preview_key : null,
      sitePreviewKeyId: hasSite ? row.site_preview_key_id : null,
      sitePreviewVersion: hasSite ? row.site_preview_version : null,
      sitePreviewUpdatedAt: hasSite ? row.site_preview_updated_at : null,
      expectedPreviewVersion,
      orgThemeVersion: themeState.version,
      orgThemeRecord: themeState.record,
    };
  }

  /**
   * Record a database's freshly stored site preview (`keyId`: the data key it is stored under, or
   * `null`). A previous preview stored under another name (another key) is deleted, and so is this
   * one if the database no longer has a site (nothing would ever name it).
   */
  async setDatabaseSitePreview(input: {
    databaseId: string;
    objectKey: string;
    keyId: string | null;
    previewVersion: string;
    updatedAt?: string;
  }): Promise<void> {
    this.deps.getMetaOrThrow();
    const updatedAt = input.updatedAt ?? new Date().toISOString();
    const previous = this.deps.sql
      .exec<{ site_preview_key: string | null }>("SELECT site_preview_key FROM _databases WHERE id = ?", input.databaseId)
      .toArray()[0]?.site_preview_key;
    const written = this.deps.sql.exec(
      `UPDATE _databases
       SET site_preview_key = ?,
           site_preview_key_id = ?,
           site_preview_version = ?,
           site_preview_updated_at = ?
       WHERE id = ? AND has_site = 1`,
      input.objectKey,
      input.keyId,
      input.previewVersion,
      updatedAt,
      input.databaseId,
    ).rowsWritten;
    if (written === 0) await this.deps.deleteSitePreviewObject(input.objectKey);
    else if (previous && previous !== input.objectKey) await this.deps.deleteSitePreviewObject(previous);
  }

  /* ----------------------------- Templates ----------------------------- */

  /**
   * Mark one of this organization's databases as a template (or stop it being one with `null`).
   * Without `visibility` an existing template keeps its own and a new one is shared with the org.
   */
  async setDatabaseTemplate(
    databaseId: string,
    template: { title: string; description: string; visibility?: TemplateVisibility } | null,
    actor?: AuditActor | null,
  ): Promise<DatabaseTemplateInfo | null> {
    const meta = this.deps.getMetaOrThrow();
    const resolvedActor = actor ?? this.deps.fallbackActor(null);
    const exists = this.deps.sql
      .exec<{ id: string; name: string }>("SELECT id, name FROM _databases WHERE id = ?", databaseId)
      .toArray()[0];
    if (!exists) throw new FlamingoError("NOT_FOUND", `Database '${databaseId}' not found.`);
    const now = new Date().toISOString();
    if (!template) {
      this.deps.transactionSync(() => {
        this.deleteDatabaseTemplateSync(databaseId);
        this.deps.audit.recordSync({
          action: "database.template.unset",
          resourceType: "database",
          resourceId: exists.id,
          resourceName: exists.name,
          actor: resolvedActor,
          details: {},
          nowIso: now,
        });
      });
      await this.deps
        .recordDatabaseExternalAudit(meta.org_id, exists.id, {
          action: "database.template.unset",
          resourceType: "database",
          resourceId: exists.id,
          resourceName: exists.name,
          actor: resolvedActor,
          details: {},
          nowIso: now,
        })
        .catch(() => {});
      return null;
    }
    const visibility = template.visibility ?? this.templatesSync(databaseId)[0]?.visibility ?? "org";
    this.deps.transactionSync(() => {
      this.deps.sql.exec(
        `INSERT OR REPLACE INTO _templates (database_id, title, description, visibility, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        databaseId,
        template.title,
        template.description,
        visibility,
        now,
      );
      this.deps.audit.recordSync({
        action: "database.template.set",
        resourceType: "database",
        resourceId: exists.id,
        resourceName: exists.name,
        actor: resolvedActor,
        details: { title: template.title, visibility },
        nowIso: now,
      });
    });
    await this.deps
      .recordDatabaseExternalAudit(meta.org_id, exists.id, {
        action: "database.template.set",
        resourceType: "database",
        resourceId: exists.id,
        resourceName: exists.name,
        actor: resolvedActor,
        details: { title: template.title, visibility },
        nowIso: now,
      })
      .catch(() => {});
    return this.getDatabaseTemplate(databaseId);
  }

  deleteDatabaseTemplateSync(databaseId: string): void {
    this.deps.sql.exec("DELETE FROM _templates WHERE database_id = ?", databaseId);
  }

  getDatabaseTemplateSync(databaseId: string): DatabaseTemplateInfo | null {
    return this.templatesSync(databaseId)[0] ?? null;
  }

  async getDatabaseTemplate(databaseId: string): Promise<DatabaseTemplateInfo | null> {
    return this.getDatabaseTemplateSync(databaseId);
  }

  listSync(): DatabaseTemplateInfo[] {
    return this.templatesSync(null);
  }

  async listTemplates(): Promise<DatabaseTemplateInfo[]> {
    return this.listSync();
  }

  private templatesSync(databaseId: string | null): DatabaseTemplateInfo[] {
    // An organization that was never initialized simply has no templates (e.g. a stale featured entry).
    const meta = this.deps.getMetaOrNull();
    if (!meta) return [];
    const rows = this.deps.sql
      .exec<{ database_id: string; title: string; description: string; visibility: string; updated_at: string }>(
        databaseId === null
          ? "SELECT * FROM _templates ORDER BY title ASC"
          : "SELECT * FROM _templates WHERE database_id = ?",
        ...(databaseId === null ? [] : [databaseId]),
      )
      .toArray();
    return rows.map((r) => ({
      orgId: meta.org_id,
      databaseId: r.database_id,
      title: r.title,
      description: r.description,
      visibility: r.visibility as TemplateVisibility,
      updatedAt: r.updated_at,
    }));
  }
}
