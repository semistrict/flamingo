import {
  doNames,
  FlamingoError,
  type AuditSource,
  type AuthContext,
  type CreateDatabaseInput,
  type DatabaseMeta,
  type DatabaseSummary,
} from "@flamingo/protocol";
import { isDatabaseOwner } from "@flamingo/core";
import type { Env } from "./env.ts";
import {
  assertDatabaseGrant,
  assertOrgAdmin,
  auditActorFromAuth,
  currentMembership,
  databaseRoles,
  orgMemberOnly,
  requireScope,
} from "./auth.ts";

/** Create a new isolated database in the caller's organization. */
export async function createDatabase(
  env: Env,
  caller: AuthContext,
  input: CreateDatabaseInput,
  source: AuditSource = "api",
): Promise<DatabaseMeta> {
  requireScope(orgMemberOnly(caller), "db:manage");
  const name = input.name?.trim();
  if (!name) {
    throw new FlamingoError("INVALID_QUERY", "Database 'name' is required.");
  }
  return env.ORG_DO.getByName(doNames.org(caller.orgId)).createDatabase({
    name,
    id: input.id,
    ownerId: caller.uid,
    folderId: input.folderId ?? null,
    actorAgent: caller.actorAgent ?? null,
    actor: auditActorFromAuth(caller, source),
  });
}

/** Summarize a database's catalog metadata + collections, pages, APIs, and assets in one call. */
export async function summarizeDatabase(
  env: Env,
  caller: AuthContext,
  databaseId: string,
): Promise<DatabaseSummary> {
  assertDatabaseGrant(caller, databaseId);
  const org = env.ORG_DO.getByName(doNames.org(caller.orgId));
  const meta = await org.getDatabaseMeta(databaseId);
  if (!meta) {
    throw new FlamingoError("NOT_FOUND", `Database '${databaseId}' not found.`);
  }
  const folder = meta.folderId ? await org.getFolder(meta.folderId) : null;
  return env.DATABASE_DO.getByName(doNames.database(caller.orgId, databaseId)).summarize(caller, {
    ownerId: meta.ownerId,
    folderId: folder?.id ?? null,
    folderName: folder?.name ?? null,
    createdAt: meta.createdAt,
  });
}

/** Shared catalog mutations target owned databases. Organization-wide actions require an admin. */
export async function authorizedCatalog(
  env: Env,
  auth: AuthContext,
  scope: "db:manage" | "org:read" | "billing:read",
  databaseIds?: readonly string[],
) {
  requireScope(orgMemberOnly(auth), scope);
  if (databaseIds) {
    if (
      !Array.isArray(databaseIds) ||
      !databaseIds.length ||
      databaseIds.length > 100 ||
      databaseIds.some((id) => typeof id !== "string" || !id || id !== id.trim())
    ) {
      throw new FlamingoError("INVALID_QUERY", "Provide between 1 and 100 valid database IDs.");
    }
    const caller = orgMemberOnly(await currentMembership(env, auth));
    await Promise.all([...new Set(databaseIds)].map((id) => assertDatabaseOwner(env, caller, id)));
  } else {
    await assertOrgAdmin(env, auth, "manage shared folders or inspect organization-wide logs and usage");
  }
  return env.ORG_DO.getByName(doNames.org(auth.orgId));
}

/**
 * Require the caller to hold a grant for `databaseId` and, right now, its owner role
 * (roles live in the DatabaseDO; ones captured when the caller authenticated may be stale).
 */
export async function assertDatabaseOwner(
  env: Env,
  caller: AuthContext,
  databaseId: string,
  action = "manage this database's settings",
): Promise<void> {
  const dbRoles = await databaseRoles(env, caller, databaseId);
  if (!isDatabaseOwner({ ...caller, dbRoles })) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `Only a database owner can ${action}.`, {
      details: { databaseId, requiredRole: "owner" },
      hint: "Ask a database owner to grant you the 'owner' role with roles_set.",
    });
  }
}
