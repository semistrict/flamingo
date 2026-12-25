import type { OrgThemeRecord } from "@flamingo/protocol";
import type { SitePreviewSource } from "../database-objects.ts";

export const SITE_COLUMN_MIGRATIONS: ReadonlyArray<[table: string, column: string, definition: string]> = [
  ["_databases", "has_site", "INTEGER"],
  ["_databases", "site_route", "TEXT"],
  ["_databases", "site_updated_at", "TEXT"],
  ["_databases", "site_revision", "TEXT"],
  ["_databases", "site_preview_key", "TEXT"],
  ["_databases", "site_preview_key_id", "TEXT"],
  ["_databases", "site_preview_version", "TEXT"],
  ["_databases", "site_preview_updated_at", "TEXT"],
  // NULL: rendered, before clients could submit previews.
  ["_databases", "site_preview_source", "TEXT"],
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
  sitePreviewSource: SitePreviewSource;
  /** What a stored preview's `sitePreviewVersion` has to be for it to show the site as it is now. */
  expectedPreviewVersion: string | null;
  /** Names the image to show now ({@link shownPreviewVersion}). */
  shownPreviewVersion: string | null;
  orgThemeVersion: number;
  orgThemeRecord: OrgThemeRecord | null;
}

/** A preview image just stored, to record for its database. */
export interface SitePreviewRecord {
  databaseId: string;
  objectKey: string;
  /** The data key it is stored under. */
  keyId: string | null;
  previewVersion: string;
  source: SitePreviewSource;
  updatedAt?: string;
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
  site_preview_source: string | null;
};

const DATABASE_SITE_SELECT =
  "id, name, has_site, site_route, site_updated_at, site_revision, site_preview_key, site_preview_key_id, site_preview_version, site_preview_updated_at, site_preview_source";

export function computeExpectedPreviewVersion(siteRevision: string | null, orgThemeVersion: number): string | null {
  if (!siteRevision) return null;
  return `member-v1-${siteRevision}-t${orgThemeVersion}`;
}

/**
 * Names the image to show for a site whose previews are now of version `expected`. Clients can
 * submit another image for the same version, so one of theirs also goes by when it was stored.
 */
export function shownPreviewVersion(
  expected: string | null,
  stored: Pick<DatabaseSiteRow, "site_preview_version" | "site_preview_source" | "site_preview_updated_at">,
): string | null {
  const isSubmitted = stored.site_preview_source === "submitted" && stored.site_preview_version === expected;
  return expected && isSubmitted ? `${expected}-s${Date.parse(stored.site_preview_updated_at ?? "") || 0}` : expected;
}

export interface OrgSiteInfoDependencies {
  sql: SqlStorage;
  getMetaOrThrow(): { org_id: string };
  getOrgThemeState(): Promise<{ record: OrgThemeRecord | null; version: number }>;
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
}

/**
 * Cached hosted-site and site-preview state (`_databases` site columns) for `OrgDO`.
 */
export class OrgSiteInfoStore {
  constructor(private readonly deps: OrgSiteInfoDependencies) {}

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

  /** Update a database's cached hosted-site status when its Git site ref changes. */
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
             site_preview_updated_at = NULL,
             site_preview_source = NULL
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
      sitePreviewKey: hasSite && row.site_preview_version?.startsWith("member-v1-") ? row.site_preview_key : null,
      sitePreviewKeyId: hasSite ? row.site_preview_key_id : null,
      sitePreviewVersion: hasSite ? row.site_preview_version : null,
      sitePreviewUpdatedAt: hasSite ? row.site_preview_updated_at : null,
      sitePreviewSource: row.site_preview_source === "submitted" ? "submitted" : "rendered",
      expectedPreviewVersion,
      shownPreviewVersion: shownPreviewVersion(expectedPreviewVersion, row),
      orgThemeVersion: themeState.version,
      orgThemeRecord: themeState.record,
    };
  }

  /**
   * Record a freshly stored preview, and delete the one it replaces. A rendered preview never
   * replaces one submitted for the same version: it is deleted instead, as is any preview of a
   * database that no longer has a site.
   */
  async setDatabaseSitePreview(input: SitePreviewRecord): Promise<void> {
    this.deps.getMetaOrThrow();
    const updatedAt = input.updatedAt ?? new Date().toISOString();
    const previous = this.deps.sql
      .exec<{ site_preview_key: string | null }>("SELECT site_preview_key FROM _databases WHERE id = ?", input.databaseId)
      .toArray()[0]?.site_preview_key;
    const written = this.deps.sql.exec(
      `UPDATE _databases
       SET site_preview_key = ?1,
           site_preview_key_id = ?2,
           site_preview_version = ?3,
           site_preview_updated_at = ?4,
           site_preview_source = ?5
       WHERE id = ?6 AND has_site = 1
         AND (?5 = 'submitted' OR site_preview_source IS NOT 'submitted' OR site_preview_version IS NOT ?3)`,
      input.objectKey,
      input.keyId,
      input.previewVersion,
      updatedAt,
      input.source,
      input.databaseId,
    ).rowsWritten;
    if (written === 0) await this.deps.deleteSitePreviewObject(input.objectKey);
    else if (previous && previous !== input.objectKey) await this.deps.deleteSitePreviewObject(previous);
  }
}
