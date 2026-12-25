import {
  doNames,
  FlamingoError,
  siteNotFound,
  type AuditSource,
  type AuthContext,
  type CreateSiteInput,
  type SiteMeta,
  type SiteSummary,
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

/** Create a new isolated site in the caller's organization, blank or from a template. */
export async function createDatabase(
  env: Env,
  caller: AuthContext,
  input: CreateSiteInput,
  source: AuditSource = "api",
): Promise<SiteMeta> {
  requireScope(orgMemberOnly(caller), "site:manage");
  const name = input.name?.trim();
  const org = env.ORG_DO.getByName(doNames.org(caller.orgId));
  const site = {
    id: input.id,
    ownerId: caller.uid,
    folderId: input.folderId ?? null,
    actorAgent: caller.actorAgent ?? null,
    actor: auditActorFromAuth(caller, source),
  };
  if (input.template) {
    return org.createSiteFromTemplate({ ...site, template: input.template, ...(name ? { name } : {}) });
  }
  if (!name) {
    throw new FlamingoError("INVALID_QUERY", "Site 'name' is required.");
  }
  return org.createDatabase({ ...site, name });
}

/** Summarize a site's catalog metadata + collections, deployed routes, APIs, and assets in one call. */
export async function summarizeDatabase(
  env: Env,
  caller: AuthContext,
  siteId: string,
): Promise<SiteSummary> {
  assertDatabaseGrant(caller, siteId);
  const org = env.ORG_DO.getByName(doNames.org(caller.orgId));
  const meta = await org.getDatabaseMeta(siteId);
  if (!meta) {
    throw siteNotFound(siteId);
  }
  const folder = meta.folderId ? await org.getFolder(meta.folderId) : null;
  return env.DATABASE_DO.getByName(doNames.site(caller.orgId, siteId)).summarize(caller, {
    ownerId: meta.ownerId,
    folderId: folder?.id ?? null,
    folderName: folder?.name ?? null,
    createdAt: meta.createdAt,
  });
}

/** Shared catalog mutations target owned sites. Organization-wide actions require an admin. */
export async function authorizedCatalog(
  env: Env,
  auth: AuthContext,
  scope: "site:manage" | "org:read" | "billing:read",
  siteIds?: readonly string[],
) {
  requireScope(orgMemberOnly(auth), scope);
  if (siteIds) {
    if (
      !Array.isArray(siteIds) ||
      !siteIds.length ||
      siteIds.length > 100 ||
      siteIds.some((id) => typeof id !== "string" || !id || id !== id.trim())
    ) {
      throw new FlamingoError("INVALID_QUERY", "Provide between 1 and 100 valid site IDs.");
    }
    const caller = orgMemberOnly(await currentMembership(env, auth));
    await Promise.all([...new Set(siteIds)].map((id) => assertDatabaseOwner(env, caller, id)));
  } else {
    await assertOrgAdmin(env, auth, "manage shared folders or inspect organization-wide logs and usage");
  }
  return env.ORG_DO.getByName(doNames.org(auth.orgId));
}

/**
 * Require the caller to hold a grant for `siteId` and, right now, its owner role
 * (roles live in the DatabaseDO; ones captured when the caller authenticated may be stale).
 */
export async function assertDatabaseOwner(
  env: Env,
  caller: AuthContext,
  siteId: string,
  action = "manage this site's settings",
): Promise<void> {
  const siteRoles = await databaseRoles(env, caller, siteId);
  if (!isDatabaseOwner({ ...caller, siteRoles })) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `Only a site owner can ${action}.`, {
      details: { siteId, requiredRole: "owner" },
      hint: "Ask a site owner to grant you the 'owner' role with roles_manage.",
    });
  }
}
