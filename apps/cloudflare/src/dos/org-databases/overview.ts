import {
  FlamingoError,
  type AuditActor,
  type AuthContext,
  type DatabaseMeta,
  type DatabaseTemplateInfo,
  type OrgOverview,
} from "@flamingo/protocol";
import {
  rowToDatabaseMeta,
  selectAllCatalogRowsSync,
  selectCatalogRowSync,
  type OrgDatabasesDependencies,
} from "./types.ts";

export function getDatabaseMetaSync(
  deps: OrgDatabasesDependencies,
  databaseId: string,
): DatabaseMeta | null {
  const meta = deps.getMetaOrThrow();
  const row = selectCatalogRowSync(deps.sql, databaseId);
  if (!row) return null;
  return rowToDatabaseMeta(meta.org_id, row, deps.getOrgThemeVersionSync());
}

export async function getDatabaseMeta(
  deps: OrgDatabasesDependencies,
  databaseId: string,
): Promise<DatabaseMeta | null> {
  const meta = deps.getMetaOrThrow();
  let row = selectCatalogRowSync(deps.sql, databaseId);
  if (!row) return null;
  if (row.has_site === null) {
    await deps.templates.backfillMissingSiteInfo(meta.org_id, [row.id]);
    row = selectCatalogRowSync(deps.sql, databaseId);
    if (!row) return null;
  }
  return rowToDatabaseMeta(meta.org_id, row, deps.getOrgThemeVersionSync());
}

/** Return this org's slug, a single database's slug, and its template record in one DO roundtrip. */
export function getDatabaseSlugContext(
  deps: OrgDatabasesDependencies,
  databaseId: string,
): {
  orgSlug: string | null;
  databaseSlug: string | null;
  template: DatabaseTemplateInfo | null;
} {
  const meta = deps.getMetaOrNull();
  if (!meta) return { orgSlug: null, databaseSlug: null, template: null };
  return {
    orgSlug: meta.org_slug ?? null,
    databaseSlug: deps.slugs.getForDatabase(databaseId),
    template: deps.templates.getDatabaseTemplateSync(databaseId),
  };
}

export async function getOverview(
  deps: OrgDatabasesDependencies,
  caller: Pick<AuthContext, "uid" | "member" | "isGuest">,
): Promise<OrgOverview> {
  if (!caller) throw new FlamingoError("UNAUTHENTICATED", "A caller is required for organization discovery.");
  return readOverview(deps, caller);
}

/** Only for platform administration after its independent superadmin check. */
export async function getInternalOverview(deps: OrgDatabasesDependencies): Promise<OrgOverview> {
  return readOverview(deps, null);
}

async function readOverview(
  deps: OrgDatabasesDependencies,
  caller: Pick<AuthContext, "uid" | "member" | "isGuest"> | null,
): Promise<OrgOverview> {
  // Capture before any await so mutations committed during backfill wake the watcher.
  const { seq: eventsSeq, epoch: eventsEpoch } = deps.getEventCursor();
  const meta = deps.transactionSync(() => deps.billingMetaSync());
  let dbRows = selectAllCatalogRowsSync(deps.sql);

  const missingSiteIds = dbRows.filter((d) => d.has_site === null).map((d) => d.id);
  if (missingSiteIds.length > 0) {
    await deps.templates.backfillMissingSiteInfo(meta.org_id, missingSiteIds);
    dbRows = selectAllCatalogRowsSync(deps.sql);
  }

  const guest = caller?.isGuest || caller?.member?.isGuest || caller?.member?.roles.includes("guest");
  if (guest && caller) {
    const visible = deps.teams.guestDatabases(caller.uid ?? "", caller.member?.dbGrants ?? []);
    dbRows = dbRows.filter((row) => visible.has(row.id));
  }
  const themeVersion = deps.getOrgThemeVersionSync();
  const databases = dbRows.map((d) => rowToDatabaseMeta(meta.org_id, d, themeVersion));
  const folders = deps.folders.listSync(meta.org_id, guest ? new Set(databases.map((db) => db.folderId)) : null);
  const templates = guest ? [] : deps.templates.listSync();
  const agents = deps.oauth.listAgentSummariesSync();
  const oidcProviders = deps.oauth.listOidcProviderSummariesSync();

  return {
    orgId: meta.org_id,
    name: meta.name,
    orgSlug: meta.org_slug ?? null,
    siteSubdomainBase: deps.siteSubdomainBase(),
    plan: meta.plan,
    ...(guest ? {} : { defaultDbAccess: deps.getDefaultDbAccessSync() }),
    ...(meta.temporary === 1
      ? {
          temporary: true,
          temporaryExpiresAt:
            meta.temporary_expires_at !== null ? new Date(meta.temporary_expires_at).toISOString() : null,
        }
      : {}),
    databases,
    folders,
    templates,
    agents: guest ? [] : agents,
    oidcProviders: guest ? [] : oidcProviders,
    quota: deps.quotas.formatQuotaSummary(meta),
    eventsSeq,
    eventsEpoch,
  };
}

/** Record a database edit timestamp and summary for org-wide "Recently edited" views. */
export async function touchDatabaseActivity(
  deps: OrgDatabasesDependencies,
  input: {
    databaseId: string;
    updatedAt?: string;
    actor?: AuditActor | null;
    summary?: string | null;
  },
): Promise<void> {
  if (!deps.getMetaOrNull()) return;
  const updatedAt = input.updatedAt ?? new Date().toISOString();
  const actorJson = input.actor ? JSON.stringify(input.actor) : null;
  const summary = input.summary ? input.summary.slice(0, 160) : null;
  deps.sql.exec(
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
