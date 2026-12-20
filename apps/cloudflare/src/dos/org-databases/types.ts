import type {
  ActorAgentContext,
  AuditActor,
  DatabaseCopyOrigin,
  DatabaseMeta,
  InheritedRoleGrant,
  OrgDefaultDbAccess,
} from "@flamingo/protocol";
import type { AuditEntryInput, AuditLogStore } from "../audit-log.ts";
import type { OrgFoldersStore } from "../org-folders.ts";
import type { AgentSummary } from "../org-oauth/types.ts";
import type { OrgQuotaMetaRow, OrgQuotaStore } from "../org-quota.ts";
import type { OrgSlugStore } from "../org-slugs.ts";
import type { OrgTeamStore } from "../org-teams.ts";
import { computeExpectedPreviewVersion, type OrgTemplatesStore } from "../org-templates.ts";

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

export type DatabaseCatalogRow = {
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

export type DatabaseProvisionRow = DatabaseCatalogRow & {
  import_token: string | null;
  import_started_at: number | null;
};

export const DATABASE_CATALOG_SELECT =
  "d.id, d.name, s.slug AS slug, d.owner_id, d.folder_id, d.created_at, d.updated_at, d.last_edited_by, d.last_edit_summary, d.has_site, d.site_route, d.site_updated_at, d.site_revision, d.site_preview_key, d.site_preview_key_id, d.site_preview_version, d.site_preview_updated_at";
export const DATABASE_CATALOG_FROM =
  "_databases d LEFT JOIN _database_slugs s ON s.database_id = d.id";

/** How long a copy (template or clone) may run before a retry treats it as stalled and starts over. */
export const COPY_IMPORT_TIMEOUT_MS = 10 * 60 * 1000;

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
  folders: Pick<
    OrgFoldersStore,
    "findByIdSync" | "assertExistsSync" | "listSync" | "getEffectiveInheritedRolesForDatabaseSync"
  >;
  teams: Pick<OrgTeamStore, "guestDatabases" | "syncUserGrant" | "clearDatabase">;
  quotas: Pick<
    OrgQuotaStore,
    "assertCanCreateDatabaseSync" | "returnLeasedOpsSync" | "returnLeasedStorageSync" | "formatQuotaSummary"
  >;
  oauth: {
    listAgentSummariesSync(): AgentSummary[];
    listOidcProviderSummariesSync(): Array<{ id: string; issuer: string }>;
  };
  templates: Pick<
    OrgTemplatesStore,
    "getDatabaseTemplateSync" | "deleteDatabaseTemplateSync" | "backfillMissingSiteInfo" | "listSync"
  >;
  audit: Pick<AuditLogStore, "recordSync">;
  /** Narrow OrgDO metadata, theme, connection cleanup, asset cleanup, and cross-DO RPC callbacks. */
  getMetaOrNull(): OrgDatabasesMetaRow | null;
  getMetaOrThrow(): OrgDatabasesMetaRow;
  billingMetaSync(): OrgDatabasesMetaRow;
  getOrgThemeVersionSync(): number;
  getDefaultDbAccessSync(): OrgDefaultDbAccess;
  getEventCursor(): { seq: number; epoch: string };
  siteSubdomainBase(): string | null;
  fallbackActor(ownerId: string | null, actorAgent?: ActorAgentContext | null): AuditActor;
  clearConnectionGrantsSync(databaseId: string): void;
  deleteSitePreviewObject(objectKey: string): Promise<void>;
  getDatabaseImportState(orgId: string, databaseId: string, token: string): Promise<"pending" | "completed" | "cancelled" | "unknown">;
  cancelDatabaseImport(orgId: string, databaseId: string, token: string): Promise<boolean>;
  initializeDatabase(orgId: string, databaseId: string, input: OrgDatabaseInitializeInput): Promise<{ initialized: true; databaseId: string }>;
  syncDatabaseInheritedRoles(orgId: string, databaseId: string, grants: InheritedRoleGrant[]): Promise<void>;
  purgeDatabaseData(
    orgId: string,
    databaseId: string,
  ): Promise<{
    purged: true;
    returnedOps: number;
    returnedStorageBytes: number;
    freedUsedStorageBytes: number;
    quotaResetsAt: string | null;
  }>;
  setDatabaseName(orgId: string, databaseId: string, name: string, actor?: AuditActor | null): Promise<void>;
  recordDatabaseExternalAudit(orgId: string, databaseId: string, entry: AuditEntryInput): Promise<void>;
  reportDatabaseActivity(input: OrgDatabaseActivityInput): Promise<void>;
}

function parseStoredActor(raw: string | null): AuditActor | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as AuditActor;
  } catch {
    return null;
  }
}

export function rowToDatabaseMeta(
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

export function selectCatalogRowSync(sql: SqlStorage, databaseId: string): DatabaseCatalogRow | null {
  return (
    sql
      .exec<DatabaseCatalogRow>(
        `SELECT ${DATABASE_CATALOG_SELECT} FROM ${DATABASE_CATALOG_FROM} WHERE d.id = ?`,
        databaseId,
      )
      .toArray()[0] ?? null
  );
}

export function selectAllCatalogRowsSync(sql: SqlStorage): DatabaseCatalogRow[] {
  return sql
    .exec<DatabaseCatalogRow>(
      `SELECT ${DATABASE_CATALOG_SELECT} FROM ${DATABASE_CATALOG_FROM} ORDER BY d.created_at ASC`,
    )
    .toArray();
}

export function selectProvisionRowSync(
  sql: SqlStorage,
  databaseId: string,
): DatabaseProvisionRow | undefined {
  return sql
    .exec<DatabaseProvisionRow>(
      `SELECT ${DATABASE_CATALOG_SELECT}, d.import_token, d.import_started_at FROM ${DATABASE_CATALOG_FROM} WHERE d.id = ?`,
      databaseId,
    )
    .toArray()[0];
}
