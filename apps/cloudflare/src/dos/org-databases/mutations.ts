import {
  DatabaseNameSchema,
  FlamingoError,
  type AuditActor,
  type DatabaseMeta,
} from "@flamingo/protocol";
import {
  rowToDatabaseMeta,
  selectCatalogRowSync,
  type OrgDatabasesDependencies,
} from "./types.ts";

export async function deleteDatabase(
  deps: OrgDatabasesDependencies,
  input: {
    databaseId: string;
    confirmDatabaseId: string;
    actor?: AuditActor | null;
  },
): Promise<{ deleted: true; databaseId: string }> {
  const meta = deps.getMetaOrThrow();
  if (input.databaseId !== input.confirmDatabaseId) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "confirmDatabaseId must exactly match databaseId to delete a database.",
    );
  }
  const existing = deps.sql
    .exec<{ id: string; name: string; owner_id: string | null; folder_id: string | null; site_preview_key: string | null }>(
      "SELECT id, name, owner_id, folder_id, site_preview_key FROM _databases WHERE id = ?",
      input.databaseId,
    )
    .toArray()[0];
  if (!existing) throw new FlamingoError("NOT_FOUND", `Database '${input.databaseId}' not found.`);

  const purged = await deps.purgeDatabaseData(meta.org_id, input.databaseId);
  if (existing.site_preview_key) await deps.deleteSitePreviewObject(existing.site_preview_key);

  const resolvedDeleteActor = input.actor ?? deps.fallbackActor(null);
  const deleteNow = new Date().toISOString();
  deps.transactionSync(() => {
    // Operations and storage still leased/used by the database come back to the organization.
    deps.quotas.returnLeasedOpsSync(purged.returnedOps, purged.quotaResetsAt);
    deps.quotas.returnLeasedStorageSync(purged.returnedStorageBytes, purged.freedUsedStorageBytes);
    const prevFolder = existing.folder_id ? deps.folders.findByIdSync(existing.folder_id) : null;
    deps.templates.deleteDatabaseTemplateSync(input.databaseId);
    deps.clearConnectionGrantsSync(input.databaseId);
    deps.teams.clearDatabase(input.databaseId);
    deps.slugs.deleteDatabaseSync(input.databaseId);
    deps.sql.exec("DELETE FROM _inherited_role_sync_outbox WHERE database_id = ?", input.databaseId);
    deps.sql.exec("DELETE FROM _databases WHERE id = ?", input.databaseId);
    deps.audit.recordSync({
      action: "database.delete",
      resourceType: "database",
      resourceId: existing.id,
      resourceName: existing.name,
      actor: resolvedDeleteActor,
      details: existing.folder_id
        ? { previousFolderId: existing.folder_id, previousFolderName: prevFolder?.name ?? null }
        : {},
      nowIso: deleteNow,
    });
  });
  await deps.reportDatabaseActivity({
    orgId: meta.org_id,
    databaseId: existing.id,
    databaseName: existing.name,
    kind: "database.delete",
    title: `Deleted database "${existing.name}"`,
    href: "/databases",
    actor: resolvedDeleteActor,
    recipientUserIds: [existing.owner_id],
    touchOrg: false,
    recordMemberEdit: false,
    nowIso: deleteNow,
  });
  return { deleted: true, databaseId: input.databaseId };
}

export async function updateDatabase(
  deps: OrgDatabasesDependencies,
  input: {
    databaseId: string;
    name?: string;
    slug?: string;
    actor?: AuditActor | null;
  },
): Promise<DatabaseMeta> {
  const meta = deps.getMetaOrThrow();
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

  const resolvedActor = input.actor ?? deps.fallbackActor(null);
  const nowIso = new Date().toISOString();

  const { updated, previousName, previousSlug, nameChanged, slugChanged, ownerId } =
    deps.transactionSync(() => {
      const db = selectCatalogRowSync(deps.sql, input.databaseId);
      if (!db) throw new FlamingoError("NOT_FOUND", `Database '${input.databaseId}' not found.`);

      const effectiveName = nextName ?? db.name;
      const didRename = nextName !== undefined && db.name !== nextName;
      const prevSlug = db.slug ?? null;
      const effectiveSlug = hasSlug
        ? deps.slugs.assignForDatabaseSync(db.id, effectiveName, input.slug, nowIso)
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
        deps.sql.exec(
          "UPDATE _databases SET name = ?, updated_at = ?, last_edited_by = ?, last_edit_summary = ? WHERE id = ?",
          effectiveName,
          nowIso,
          JSON.stringify(resolvedActor),
          summary,
          db.id,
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
        deps.audit.recordSync({
          ...auditBase,
          action: "database.rename",
          details: { previousName: db.name, name: effectiveName },
        });
      }
      if (didChangeSlug) {
        deps.audit.recordSync({
          ...auditBase,
          action: "database.slug",
          details: { previousSlug: prevSlug, slug: effectiveSlug },
        });
      }

      const nextRow =
        didRename || didChangeSlug
          ? {
              ...db,
              name: effectiveName,
              slug: effectiveSlug,
              updated_at: nowIso,
              last_edited_by: JSON.stringify(resolvedActor),
              last_edit_summary: summary,
            }
          : { ...db, slug: effectiveSlug };
      return {
        updated: rowToDatabaseMeta(meta.org_id, nextRow, deps.getOrgThemeVersionSync()),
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
    sideEffects.push(deps.setDatabaseName(meta.org_id, updated.id, updated.name, resolvedActor));
  }
  if (slugChanged) {
    sideEffects.push(
      deps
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
      deps.reportDatabaseActivity({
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

export async function setDatabaseSlug(
  deps: OrgDatabasesDependencies,
  databaseId: string,
  rawSlug: string,
  opts?: { actor?: AuditActor | null },
): Promise<{ databaseId: string; slug: string; orgSlug: string | null; database: DatabaseMeta }> {
  const database = await updateDatabase(deps, { databaseId, slug: rawSlug, actor: opts?.actor });
  const meta = deps.getMetaOrThrow();
  return { databaseId: database.id, slug: database.slug!, orgSlug: meta.org_slug ?? null, database };
}
