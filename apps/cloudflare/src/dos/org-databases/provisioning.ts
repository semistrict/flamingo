import {
  createId,
  FlamingoError,
  type ActorAgentContext,
  type AuditActor,
  type SiteMeta,
} from "@flamingo/protocol";
import {
  rowToDatabaseMeta,
  selectCatalogRowSync,
  type OrgDatabasesDependencies,
} from "./types.ts";

/**
 * Create a new database in this organization, or return the existing one idempotently when
 * `id` already belongs to the same owner (`created: false`).
 */
export async function provisionDatabase(
  deps: OrgDatabasesDependencies,
  input: {
    name: string;
    ownerId: string | null;
    id?: string;
    slug?: string;
    folderId?: string | null;
    /** The template its contents come from, for the audit log. */
    template?: string;
    actorAgent?: ActorAgentContext | null;
    actor?: AuditActor | null;
  },
): Promise<{ database: SiteMeta; created: boolean }> {
  const meta = deps.getMetaOrThrow();
  const dbId = input.id ?? createId("site");
  const folderId = input.folderId?.trim() || null;
  const now = new Date().toISOString();

  let existing = selectCatalogRowSync(deps.sql, dbId);

  if (existing && (existing.owner_id === null || input.ownerId === null || existing.owner_id !== input.ownerId)) {
    throw new FlamingoError("VERSION_CONFLICT", `Database '${dbId}' already exists.`, {
      hint: "Omit id to generate a fresh database ID, or use an ID you own.",
    });
  }

  if (existing) {
    const assignedSlug = deps.transactionSync(() =>
      deps.slugs.assignForDatabaseSync(existing!.id, existing!.name),
    );
    if (existing.has_site === null) {
      await deps.siteInfo.backfillMissingSiteInfo(meta.org_id, [existing.id]);
      existing = selectCatalogRowSync(deps.sql, dbId) ?? existing;
    }
    return {
      database: rowToDatabaseMeta(
        meta.org_id,
        { ...existing, slug: existing.slug ?? assignedSlug },
        deps.getOrgThemeVersionSync(),
      ),
      created: false,
    };
  }

  deps.quotas.assertCanCreateDatabaseSync(meta);

  const folderRow = folderId ? deps.folders.assertExistsSync(folderId) : null;
  if (input.slug !== undefined) {
    deps.slugs.assertRequestedAvailableSync(input.slug, dbId);
  }
  const resolvedActor = input.actor ?? deps.fallbackActor(input.ownerId, input.actorAgent);

  // Initialize DatabaseDO via Workers RPC first (external I/O outside transactionSync)
  await deps.initializeDatabase(meta.org_id, dbId, {
    orgId: meta.org_id,
    databaseId: dbId,
    name: input.name,
    ownerId: input.ownerId,
    folderId: folderRow?.id ?? null,
    folderName: folderRow?.name ?? null,
    ...(input.actorAgent ? { actorAgent: input.actorAgent } : {}),
    actor: resolvedActor,
  });

  // Re-check folder existence after async DatabaseDO init (in case folder was deleted concurrently)
  const finalFolderRow = folderId ? deps.folders.findByIdSync(folderId) : null;
  const finalFolderId = finalFolderRow ? finalFolderRow.id : null;
  const createSummary = "Created site";

  const nowMs = Date.now();
  const { assignedSlug, hasInheritedGrants } = deps.transactionSync(() => {
    deps.sql.exec(
      "INSERT INTO _databases (id, name, owner_id, folder_id, created_at, updated_at, last_edited_by, last_edit_summary, has_site) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)",
      dbId,
      input.name,
      input.ownerId,
      finalFolderId,
      now,
      now,
      JSON.stringify(resolvedActor),
      createSummary,
    );
    const slug = deps.slugs.assignForDatabaseSync(dbId, input.name, input.slug, now);
    if (input.ownerId) deps.teams.syncUserGrant(dbId, input.ownerId, true);
    const inheritedGrants = deps.folders.getEffectiveInheritedRolesForDatabaseSync(
      finalFolderId,
      deps.getDefaultDbAccessSync(),
    );
    if (inheritedGrants.length > 0) {
      deps.sql.exec(
        `INSERT INTO _inherited_role_sync_outbox (database_id, enqueued_at)
         VALUES (?, ?)
         ON CONFLICT(database_id) DO UPDATE
         SET enqueued_at = MAX(excluded.enqueued_at, _inherited_role_sync_outbox.enqueued_at + 1)`,
        dbId,
        nowMs,
      );
    }
    deps.audit.recordSync({
      action: "site.create",
      resourceType: "site",
      resourceId: dbId,
      resourceName: input.name,
      actor: resolvedActor,
      details: {
        ...(finalFolderId ? { folderId: finalFolderId, folderName: finalFolderRow?.name ?? null } : {}),
        ...(input.template ? { template: input.template } : {}),
      },
      nowIso: now,
    });
    return { assignedSlug: slug, hasInheritedGrants: inheritedGrants.length > 0 };
  });

  await Promise.all([
    hasInheritedGrants
      ? deps.syncDatabaseInheritedRoles(meta.org_id, dbId, []).catch(() => {})
      : Promise.resolve(),
    deps.reportDatabaseActivity({
      orgId: meta.org_id,
      databaseId: dbId,
      databaseName: input.name,
      kind: "site.create",
      title: `${createSummary} "${input.name}"`,
      body: finalFolderRow ? `Folder: ${finalFolderRow.name}` : null,
      href: `/console/sites/${encodeURIComponent(dbId)}`,
      actor: resolvedActor,
      recipientUserIds: [input.ownerId],
      touchOrg: false,
      nowIso: now,
    }),
  ]);

  return {
    database: {
      id: dbId,
      orgId: meta.org_id,
      name: input.name,
      slug: assignedSlug,
      ownerId: input.ownerId,
      folderId: finalFolderId,
      createdAt: now,
      updatedAt: now,
      lastEditedBy: resolvedActor,
      lastEditSummary: createSummary,
      hasSite: false,
      siteRoute: null,
      siteUpdatedAt: null,
      sitePreviewVersion: null,
      sitePreviewCached: false,
    },
    created: true,
  };
}
