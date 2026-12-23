import type {
  ActorAgentContext,
  AuditActor,
  AuthContext,
  DatabaseMeta,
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
} from "./org-databases/site-info.ts";

/**
 * Organization Databases Catalog (`_databases`), provisioning, atomic rename/slug updates,
 * deletion, and overview listing sub-store for `OrgDO`.
 */
export class OrgDatabasesStore {
  constructor(private readonly deps: OrgDatabasesDependencies) {}

  getDatabaseMetaSync(databaseId: string): DatabaseMeta | null {
    return getDatabaseMetaSync(this.deps, databaseId);
  }

  /** Return this org's slug and a single database's slug in one DO roundtrip. */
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
  ): Promise<{ databaseId: string; slug: string; orgSlug: string | null; database: DatabaseMeta }> {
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

  async provisionDatabase(input: {
    name: string;
    ownerId: string | null;
    id?: string;
    slug?: string;
    folderId?: string | null;
    actorAgent?: ActorAgentContext | null;
    actor?: AuditActor | null;
  }): Promise<{ database: DatabaseMeta; created: boolean }> {
    return provisionDatabase(this.deps, input);
  }

  /** Record a database edit timestamp and summary for org-wide "Recently edited" views. */
  async touchDatabaseActivity(input: {
    databaseId: string;
    updatedAt?: string;
    actor?: AuditActor | null;
    summary?: string | null;
  }): Promise<void> {
    return touchDatabaseActivity(this.deps, input);
  }

  async getDatabaseMeta(databaseId: string): Promise<DatabaseMeta | null> {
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
  }): Promise<DatabaseMeta> {
    return updateDatabase(this.deps, input);
  }

  async renameDatabase(input: { databaseId: string; name: string; actor?: AuditActor | null }): Promise<DatabaseMeta> {
    return this.updateDatabase(input);
  }
}
