import type {
  ActorAgentContext,
  AuditActor,
  AuthContext,
  DatabaseCopyOrigin,
  DatabaseMeta,
  DatabaseTemplateInfo,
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
import { abortImport, finishImport, provisionDatabase } from "./org-databases/provisioning.ts";
import type { OrgDatabasesDependencies } from "./org-databases/types.ts";

export {
  DATABASE_COLUMN_MIGRATIONS,
  DATABASES_TABLES_SQL,
  type OrgDatabaseActivityInput,
  type OrgDatabaseInitializeInput,
  type OrgDatabasesDependencies,
  type OrgDatabasesMetaRow,
} from "./org-databases/types.ts";

/**
 * Organization Databases Catalog (`_databases`), provisioning & import finalization,
 * atomic rename/slug updates, deletion, and overview listing sub-store for `OrgDO`.
 */
export class OrgDatabasesStore {
  constructor(private readonly deps: OrgDatabasesDependencies) {}

  getDatabaseMetaSync(databaseId: string): DatabaseMeta | null {
    return getDatabaseMetaSync(this.deps, databaseId);
  }

  /** Return this org's slug, a single database's slug, and its template record in one DO roundtrip. */
  getDatabaseSlugContext(databaseId: string): {
    orgSlug: string | null;
    databaseSlug: string | null;
    template: DatabaseTemplateInfo | null;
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

  /** Mark a copy complete (only the provisioning that started it can). */
  async finishImport(databaseId: string, importToken: string): Promise<void> {
    return finishImport(this.deps, databaseId, importToken);
  }

  /**
   * Remove a database whose copy failed: only if it is still that copy here and the
   * database itself agrees to cancel it (if it completed and opened, it is kept).
   */
  async abortImport(databaseId: string, importToken: string): Promise<void> {
    return abortImport(this.deps, databaseId, importToken);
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
