import type {
  ActorAgentContext,
  AuditActor,
  AuthContext,
  SiteMeta,
  OrgOverview,
} from "@flamingo/protocol";
import { deleteDatabase, setDatabaseSlug, updateDatabase } from "./org-databases/mutations.ts";
import {
  getDatabaseMeta,
  getDatabaseMetaSync,
  getDatabaseSlugContext,
  getInternalOverview,
  getOverview,
  touchDatabaseActivity,
} from "./org-databases/overview.ts";
import { provisionDatabase } from "./org-databases/provisioning.ts";
import type { OrgDatabasesDependencies } from "./org-databases/types.ts";

export {
  DATABASE_COLUMN_MIGRATIONS,
  DATABASES_TABLES_SQL,
  type OrgDatabaseActivityInput,
  type OrgDatabaseInitializeInput,
  type OrgDatabasesDependencies,
  type OrgDatabasesMetaRow,
} from "./org-databases/types.ts";

export {
  OrgSiteInfoStore,
  SITE_COLUMN_MIGRATIONS,
  type DatabaseSitePreviewState,
  type SitePreviewRecord,
} from "./org-databases/site-info.ts";

/**
 * Organization Databases Catalog (`_databases`), provisioning, atomic rename/slug updates,
 * deletion, and overview listing sub-store for `OrgDO`.
 */
export class OrgDatabasesStore {
  constructor(private readonly deps: OrgDatabasesDependencies) {}

  getDatabaseMetaSync(databaseId: string): SiteMeta | null {
    return getDatabaseMetaSync(this.deps, databaseId);
  }

  /** Return this org's slug and a single site's slug in one DO roundtrip. */
  getDatabaseSlugContext(databaseId: string): {
    orgSlug: string | null;
    databaseSlug: string | null;
  } {
    return getDatabaseSlugContext(this.deps, databaseId);
  }

  async setDatabaseSlug(
    databaseId: string,
    rawSlug: string,
    opts?: { actor?: AuditActor | null },
  ): Promise<{ databaseId: string; slug: string; orgSlug: string | null; database: SiteMeta }> {
    return setDatabaseSlug(this.deps, databaseId, rawSlug, opts);
  }

  async getOverview(caller: Pick<AuthContext, "uid" | "member" | "isGuest">): Promise<OrgOverview> {
    return getOverview(this.deps, caller);
  }

  /** Only for platform administration after its independent superadmin check. */
  async getInternalOverview(): Promise<OrgOverview> {
    return getInternalOverview(this.deps);
  }

  /**
   * Create a new Site within this Org.
   * Initializes the corresponding DatabaseDO via Workers RPC and automatically grants
   * the creating user/principal the site-scoped `owner` role.
   * Returns the existing site when `id` is already taken.
   */
  async createDatabase(input: {
    name: string;
    ownerId: string | null;
    id?: string;
    slug?: string;
    folderId?: string | null;
    actorAgent?: ActorAgentContext | null;
    actor?: AuditActor | null;
  }): Promise<SiteMeta> {
    return (await this.provisionDatabase(input)).database;
  }

  async provisionDatabase(input: {
    name: string;
    ownerId: string | null;
    id?: string;
    slug?: string;
    folderId?: string | null;
    template?: string;
    actorAgent?: ActorAgentContext | null;
    actor?: AuditActor | null;
  }): Promise<{ database: SiteMeta; created: boolean }> {
    return provisionDatabase(this.deps, input);
  }

  /** Record a site edit timestamp and summary for org-wide "Recently edited" views. */
  async touchDatabaseActivity(input: {
    databaseId: string;
    updatedAt?: string;
    actor?: AuditActor | null;
    summary?: string | null;
  }): Promise<void> {
    return touchDatabaseActivity(this.deps, input);
  }

  async getDatabaseMeta(databaseId: string): Promise<SiteMeta | null> {
    return getDatabaseMeta(this.deps, databaseId);
  }

  async deleteDatabase(input: {
    databaseId: string;
    confirmDatabaseId: string;
    actor?: AuditActor | null;
  }): Promise<{ deleted: true; databaseId: string }> {
    return deleteDatabase(this.deps, input);
  }

  async updateDatabase(input: {
    databaseId: string;
    name?: string;
    slug?: string;
    actor?: AuditActor | null;
  }): Promise<SiteMeta> {
    return updateDatabase(this.deps, input);
  }

  async renameDatabase(input: { databaseId: string; name: string; actor?: AuditActor | null }): Promise<SiteMeta> {
    return this.updateDatabase(input);
  }
}
