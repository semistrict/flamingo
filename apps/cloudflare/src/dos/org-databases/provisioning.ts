import {
  createId,
  databaseCopyAuditDetails,
  FlamingoError,
  type ActorAgentContext,
  type AuditActor,
  type DatabaseCopyOrigin,
  type DatabaseMeta,
} from "@flamingo/protocol";
import { deleteDatabase } from "./mutations.ts";
import {
  COPY_IMPORT_TIMEOUT_MS,
  rowToDatabaseMeta,
  selectProvisionRowSync,
  type OrgDatabasesDependencies,
} from "./types.ts";

/**
 * Like `createDatabase`, but says whether this call created the database (`created: false` =
 * `id` existed for the same owner). With `importToken` the new database stays closed while a copy
 * (template or clone) fills it (`finishImport`); meanwhile the same `id` is refused rather than
 * reported as ready. A copy that stopped without finishing is reconciled: completed ones open,
 * stalled ones are replaced.
 */
export async function provisionDatabase(
  deps: OrgDatabasesDependencies,
  input: {
    name: string;
    ownerId: string | null;
    id?: string;
    slug?: string;
    folderId?: string | null;
    importToken?: string;
    actorAgent?: ActorAgentContext | null;
    actor?: AuditActor | null;
    copiedFrom?: DatabaseCopyOrigin | null;
  },
): Promise<{ database: DatabaseMeta; created: boolean }> {
  const meta = deps.getMetaOrThrow();
  const dbId = input.id ?? createId("database");
  const folderId = input.folderId?.trim() || null;
  const now = new Date().toISOString();

  let existing = selectProvisionRowSync(deps.sql, dbId);

  if (existing && (existing.owner_id === null || input.ownerId === null || existing.owner_id !== input.ownerId)) {
    throw new FlamingoError("VERSION_CONFLICT", `Database '${dbId}' already exists.`, {
      hint: "Omit id to generate a fresh database ID, or use an ID you own.",
    });
  }

  if (existing?.import_token) {
    const token = existing.import_token;
    const state = await deps.getDatabaseImportState(meta.org_id, dbId, token);
    const stalled = Date.now() - (existing.import_started_at ?? 0) >= COPY_IMPORT_TIMEOUT_MS;
    if (state === "completed") {
      // The copy completed (its database recorded it) but was never marked finished here.
      deps.sql.exec(
        "UPDATE _databases SET import_token = NULL, import_started_at = NULL WHERE id = ? AND import_token = ?",
        dbId,
        token,
      );
      existing = { ...existing, import_token: null };
    } else if (
      state === "cancelled" ||
      (state === "pending" && stalled && (await deps.cancelDatabaseImport(meta.org_id, dbId, token)))
    ) {
      // A cancelled or stalled copy never opened, so nothing anyone saved is lost: start over.
      await deleteDatabase(deps, { databaseId: dbId, confirmDatabaseId: dbId });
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
    const assignedSlug = deps.transactionSync(() =>
      deps.slugs.assignForDatabaseSync(existing!.id, existing!.name),
    );
    if (existing.has_site === null) {
      await deps.templates.backfillMissingSiteInfo(meta.org_id, [existing.id]);
      existing = selectProvisionRowSync(deps.sql, dbId) ?? existing;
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
    copiedFrom: input.copiedFrom ?? null,
    ...(input.importToken ? { importToken: input.importToken } : {}),
    ...(input.actorAgent ? { actorAgent: input.actorAgent } : {}),
    actor: resolvedActor,
  });

  // Re-check folder existence after async DatabaseDO init (in case folder was deleted concurrently)
  const finalFolderRow = folderId ? deps.folders.findByIdSync(folderId) : null;
  const finalFolderId = finalFolderRow ? finalFolderRow.id : null;

  const createSummary =
    input.copiedFrom?.kind === "clone"
      ? "Cloned database"
      : input.copiedFrom?.kind === "template"
        ? "Created from template"
        : "Created database";

  const nowMs = Date.now();
  const { assignedSlug, hasInheritedGrants } = deps.transactionSync(() => {
    deps.sql.exec(
      "INSERT INTO _databases (id, name, owner_id, folder_id, created_at, updated_at, last_edited_by, last_edit_summary, import_token, import_started_at, has_site) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      dbId,
      input.name,
      input.ownerId,
      finalFolderId,
      now,
      now,
      JSON.stringify(resolvedActor),
      createSummary,
      input.importToken ?? null,
      input.importToken ? nowMs : null,
      input.importToken ? null : 0,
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
      kind: input.copiedFrom?.kind === "clone" ? "database.clone" : "database.create",
      title: `${createSummary} "${input.name}"`,
      body: finalFolderRow ? `Folder: ${finalFolderRow.name}` : null,
      href: `/databases/${encodeURIComponent(dbId)}`,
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

/** Mark a copy complete (only the provisioning that started it can). */
export async function finishImport(
  deps: OrgDatabasesDependencies,
  databaseId: string,
  importToken: string,
): Promise<void> {
  deps.sql.exec(
    "UPDATE _databases SET import_token = NULL, import_started_at = NULL WHERE id = ? AND import_token = ?",
    databaseId,
    importToken,
  );
}

/**
 * Remove a database whose copy failed: only if it is still that copy here and the
 * database itself agrees to cancel it (if it completed and opened, it is kept).
 */
export async function abortImport(
  deps: OrgDatabasesDependencies,
  databaseId: string,
  importToken: string,
): Promise<void> {
  const meta = deps.getMetaOrThrow();
  const row = deps.sql
    .exec<{ import_token: string | null }>("SELECT import_token FROM _databases WHERE id = ?", databaseId)
    .toArray()[0];
  if (row?.import_token !== importToken) return;
  if (await deps.cancelDatabaseImport(meta.org_id, databaseId, importToken)) {
    await deleteDatabase(deps, { databaseId, confirmDatabaseId: databaseId });
  } else if ((await deps.getDatabaseImportState(meta.org_id, databaseId, importToken)) === "completed") {
    await finishImport(deps, databaseId, importToken);
  }
}
