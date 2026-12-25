import {
  doNames,
  FlamingoError,
  ORG_MEMBERS_PRINCIPAL_ID,
  OrgDefaultSiteAccessSchema,
  type SiteFolder,
  type InheritedRoleGrant,
  type LogLevel,
  type LogSource,
  type OrgDefaultSiteAccess,
  type Team,
} from "@flamingo/protocol";
import type { Env } from "../../env.ts";
import {
  assertOrgAdmin,
  auditActorFromSession,
  currentMembership,
  orgMemberOnly,
  resolveAuthFromBouncerSession,
} from "../../auth.ts";
import { authorizedCatalog } from "../../site-catalog.ts";
import {
  resolveOrgMembersForSession,
  resolveUserProfilesMap,
  type ResolvedOrgMember,
} from "../console-teams-api.ts";
import { requireApiSession } from "../shared.ts";
import { requireConsoleDbOwner } from "./auth.ts";

export interface ResolvedRoleGrant {
  principalId: string;
  principalType: "user" | "team" | "agent" | "org_members" | "unknown";
  displayName: string;
  secondaryLabel: string | null;
  teamSlug?: string;
  teamColor?: string | null;
  teamExternal?: boolean;
  teamMemberCount?: number;
  roles: string[];
}

export interface ResolvedInheritedRoleGrant extends ResolvedRoleGrant {
  source: "folder" | "org_default";
  folderId?: string;
  folderName?: string;
}

export interface DatabaseShareState {
  databaseId: string;
  grants: ResolvedRoleGrant[];
  inheritedGrants?: ResolvedInheritedRoleGrant[];
  defaultSiteAccess?: OrgDefaultSiteAccess;
  members: ResolvedOrgMember[];
  teams: Team[];
}

export interface FolderShareState {
  folder: SiteFolder;
  grants: ResolvedRoleGrant[];
  members: ResolvedOrgMember[];
  teams: Team[];
  canManage: boolean;
}

const CONSOLE_FOLDER_RE = /^\/api\/console\/folders\/([^/]+)$/;
const CONSOLE_FOLDER_ROLES_RE = /^\/api\/console\/folders\/([^/]+)\/roles$/;
const CONSOLE_FOLDER_ROLE_PRINCIPAL_RE = /^\/api\/console\/folders\/([^/]+)\/roles\/([^/]+)$/;
const CONSOLE_DATABASE_ROLES_RE = /^\/api\/console\/sites\/([^/]+)\/roles$/;
const CONSOLE_DATABASE_ROLE_PRINCIPAL_RE = /^\/api\/console\/sites\/([^/]+)\/roles\/([^/]+)$/;
const CONSOLE_DATABASE_AUDIT_RE = /^\/api\/console\/sites\/([^/]+)\/audit-log$/;
const CONSOLE_DATABASE_LOGS_RE = /^\/api\/console\/sites\/([^/]+)\/logs(\/watch)?$/;

function normalizeRolePrincipalId(raw: string): string {
  const trimmed = raw.trim();
  // Support `team:<teamId>` (e.g. `team:tm_...`) alongside `tm_...` and `team:<slug>`.
  if (trimmed.startsWith("team:tm_")) {
    return trimmed.slice(5);
  }
  return trimmed;
}

function buildResolvedRoleGrant(
  principalId: string,
  roles: string[],
  teamById: Map<string, Team>,
  memberById: Map<string, ResolvedOrgMember>,
  extraProfiles: Map<string, { displayName: string | null; email: string | null }>,
): ResolvedRoleGrant {
  if (principalId === ORG_MEMBERS_PRINCIPAL_ID) {
    return {
      principalId,
      principalType: "org_members",
      displayName: "All org members",
      secondaryLabel: "Everyone in this organization (excludes guests)",
      roles,
    };
  }
  if (principalId.startsWith("tm_")) {
    const team = teamById.get(principalId);
    return {
      principalId,
      principalType: "team",
      displayName: team?.name ?? principalId,
      secondaryLabel: team ? `@${team.slug}` : null,
      teamSlug: team?.slug,
      teamColor: team?.color ?? null,
      teamExternal: team?.external ?? false,
      teamMemberCount: team?.memberCount,
      roles,
    };
  }
  if (principalId.startsWith("usr_")) {
    const member = memberById.get(principalId);
    const profile = extraProfiles.get(principalId);
    const name = member?.displayName ?? profile?.displayName ?? null;
    const email = member?.email ?? profile?.email ?? null;
    return {
      principalId,
      principalType: "user",
      displayName: name || email || principalId,
      secondaryLabel: name && email ? email : null,
      roles,
    };
  }
  if (principalId.startsWith("agt_")) {
    return {
      principalId,
      principalType: "agent",
      displayName: principalId,
      secondaryLabel: "Agent",
      roles,
    };
  }
  return {
    principalId,
    principalType: "unknown",
    displayName: principalId,
    secondaryLabel: null,
    roles,
  };
}

async function resolveRoleGrants(
  env: Env,
  rawRoles: Array<{ principalId: string; roles: string[] }>,
  teams: Team[],
  members: ResolvedOrgMember[],
  preloadedProfiles?: Map<string, { displayName: string | null; email: string | null }>,
): Promise<ResolvedRoleGrant[]> {
  const active = rawRoles.filter((entry) => entry.roles.length > 0);
  const teamById = new Map(teams.map((t) => [t.id, t]));
  const memberById = new Map(members.map((m) => [m.userId, m]));
  const extraProfiles =
    preloadedProfiles ??
    (await resolveUserProfilesMap(
      env,
      active
        .map((entry) => entry.principalId)
        .filter((id) => id.startsWith("usr_") && !memberById.has(id)),
    ));

  return active
    .map((entry) =>
      buildResolvedRoleGrant(entry.principalId, entry.roles, teamById, memberById, extraProfiles),
    )
    .sort((a, b) => {
      const aOwner = a.roles.includes("owner") ? 0 : 1;
      const bOwner = b.roles.includes("owner") ? 0 : 1;
      if (aOwner !== bOwner) return aOwner - bOwner;
      if (a.principalType !== b.principalType) {
        return a.principalType === "team" ? 1 : b.principalType === "team" ? -1 : 0;
      }
      return a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" });
    });
}

function resolveInheritedRoleGrants(
  rawInherited: InheritedRoleGrant[],
  teams: Team[],
  members: ResolvedOrgMember[],
  extraProfiles: Map<string, { displayName: string | null; email: string | null }>,
): ResolvedInheritedRoleGrant[] {
  const teamById = new Map(teams.map((t) => [t.id, t]));
  const memberById = new Map(members.map((m) => [m.userId, m]));
  return rawInherited
    .filter((entry) => entry.roles.length > 0)
    .map((entry) => ({
      ...buildResolvedRoleGrant(entry.principalId, entry.roles, teamById, memberById, extraProfiles),
      source: entry.source,
      ...(entry.folderId ? { folderId: entry.folderId } : {}),
      ...(entry.folderName ? { folderName: entry.folderName } : {}),
    }));
}

function requireConsoleDbRoleOwner(request: Request, env: Env, databaseId: string) {
  return requireConsoleDbOwner(request, env, databaseId, "manage database access");
}

/** `?minLevel=warn&source=page,api` as a log filter (validated by the database). */
function logFilterFromSearch(params: URLSearchParams): { minLevel?: LogLevel; sources?: LogSource[] } {
  const source = params.get("source");
  return {
    ...(params.get("minLevel") ? { minLevel: params.get("minLevel") as LogLevel } : {}),
    ...(source ? { sources: source.split(",").filter(Boolean) as LogSource[] } : {}),
  };
}

export async function handleConsoleRolesRequest(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  const dbRolesMatch = CONSOLE_DATABASE_ROLES_RE.exec(url.pathname);
  if (dbRolesMatch && request.method === "GET") {
    const databaseId = decodeURIComponent(dbRolesMatch[1]!);
    const { session, auth, org, db } = await requireConsoleDbRoleOwner(request, env, databaseId);
    const [rawRoles, rawInherited, defaultDbAccess, teams, members] = await Promise.all([
      db.listPrincipalRoles(auth),
      db.listInheritedRoles(auth),
      org.getDefaultDbAccess(),
      org.listTeams(),
      resolveOrgMembersForSession(env, url.origin, session),
    ]);
    const memberIds = new Set(members.map((m) => m.userId));
    const missingUserIds = [...rawRoles, ...rawInherited]
      .filter((entry) => entry.roles.length > 0)
      .map((entry) => entry.principalId)
      .filter((id) => id.startsWith("usr_") && !memberIds.has(id));
    const extraProfiles = await resolveUserProfilesMap(env, missingUserIds);
    const grants = await resolveRoleGrants(env, rawRoles, teams, members, extraProfiles);
    const inheritedGrants = resolveInheritedRoleGrants(rawInherited, teams, members, extraProfiles);
    const payload: DatabaseShareState = {
      databaseId,
      grants,
      inheritedGrants,
      defaultSiteAccess: defaultDbAccess,
      members,
      teams,
    };
    return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
  }

  if (dbRolesMatch && (request.method === "PUT" || request.method === "POST")) {
    const databaseId = decodeURIComponent(dbRolesMatch[1]!);
    const body = (await request.json().catch(() => null)) as {
      principalId?: unknown;
      roles?: unknown;
    } | null;
    if (!body || typeof body.principalId !== "string" || !body.principalId.trim()) {
      throw new FlamingoError("INVALID_QUERY", "Request body must include non-empty 'principalId'.");
    }
    if (!Array.isArray(body.roles) || body.roles.some((r) => typeof r !== "string")) {
      throw new FlamingoError("INVALID_QUERY", "Request body must include string array 'roles'.");
    }
    const { session, auth, org, db } = await requireConsoleDbRoleOwner(request, env, databaseId);
    const normalizedPrincipalId = normalizeRolePrincipalId(body.principalId);
    const result = await db.setPrincipalRoles(auth, normalizedPrincipalId, body.roles as string[]);
    const [teams, members] = await Promise.all([
      result.principalId.startsWith("tm_") ? org.listTeams() : Promise.resolve([] as Team[]),
      result.principalId.startsWith("usr_")
        ? resolveOrgMembersForSession(env, url.origin, session)
        : Promise.resolve([] as ResolvedOrgMember[]),
    ]);
    const [grant] =
      result.roles.length > 0
        ? await resolveRoleGrants(env, [result], teams, members)
        : [null];
    return Response.json(
      { principalId: result.principalId, roles: result.roles, grant },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  const dbRolePrincipalMatch = CONSOLE_DATABASE_ROLE_PRINCIPAL_RE.exec(url.pathname);
  if (dbRolePrincipalMatch && request.method === "DELETE") {
    const databaseId = decodeURIComponent(dbRolePrincipalMatch[1]!);
    const rawPrincipalId = decodeURIComponent(dbRolePrincipalMatch[2]!);
    const { auth, db } = await requireConsoleDbRoleOwner(request, env, databaseId);
    const normalizedPrincipalId = normalizeRolePrincipalId(rawPrincipalId);
    const result = await db.setPrincipalRoles(auth, normalizedPrincipalId, []);
    return Response.json(
      { revoked: true, principalId: result.principalId, roles: result.roles },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  return null;
}

export async function handleConsoleLogsAndFoldersRequest(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  const dbLogsMatch = CONSOLE_DATABASE_LOGS_RE.exec(url.pathname);
  if (dbLogsMatch && request.method === "GET") {
    const session = await requireApiSession(request, env, "read database logs");
    const databaseId = decodeURIComponent(dbLogsMatch[1]!);
    const auth = await resolveAuthFromBouncerSession(env, session, { databaseId });
    const db = env.DATABASE_DO.getByName(doNames.site(session.orgId, databaseId));
    const filter = logFilterFromSearch(url.searchParams);
    const number = (name: string) => (url.searchParams.has(name) ? Number(url.searchParams.get(name)) : undefined);
    const result =
      dbLogsMatch[2] === "/watch"
        ? await db.watchLogs(auth, { ...filter, afterSeq: number("afterSeq"), timeoutMs: number("timeoutMs") })
        : await db.queryLogs(auth, {
            ...filter,
            search: url.searchParams.get("search") || undefined,
            beforeSeq: number("beforeSeq"),
            limit: number("limit"),
          });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  }

  const dbAuditMatch = CONSOLE_DATABASE_AUDIT_RE.exec(url.pathname);
  if (dbAuditMatch && request.method === "GET") {
    const session = await requireApiSession(request, env, "view database audit log");
    const databaseId = decodeURIComponent(dbAuditMatch[1]!);
    const auth = await resolveAuthFromBouncerSession(env, session, { databaseId });
    const limitParam = url.searchParams.get("limit");
    const result = await env.DATABASE_DO.getByName(
      doNames.site(session.orgId, databaseId),
    ).queryAuditLog(auth, {
      ...(url.searchParams.get("action") ? { action: url.searchParams.get("action") as never } : {}),
      ...(url.searchParams.get("resourceType")
        ? { resourceType: url.searchParams.get("resourceType") as never }
        : {}),
      ...(url.searchParams.get("resourceId") ? { resourceId: url.searchParams.get("resourceId")! } : {}),
      ...(url.searchParams.get("actorId") ? { actorId: url.searchParams.get("actorId")! } : {}),
      ...(url.searchParams.get("since") ? { since: url.searchParams.get("since")! } : {}),
      ...(url.searchParams.get("until") ? { until: url.searchParams.get("until")! } : {}),
      ...(limitParam ? { limit: Number(limitParam) } : {}),
      ...(url.searchParams.get("cursor") ? { cursor: url.searchParams.get("cursor")! } : {}),
    });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  }

  if (url.pathname === "/api/console/audit-log" && request.method === "GET") {
    const session = await requireApiSession(request, env, "view organization audit log");
    const limitParam = url.searchParams.get("limit");
    const auth = await resolveAuthFromBouncerSession(env, session);
    const org = await authorizedCatalog(env, auth, "org:read");
    const result = await org.queryAuditLog({
      ...(url.searchParams.get("action") ? { action: url.searchParams.get("action") as never } : {}),
      ...(url.searchParams.get("resourceType")
        ? { resourceType: url.searchParams.get("resourceType") as never }
        : {}),
      ...(url.searchParams.get("resourceId") ? { resourceId: url.searchParams.get("resourceId")! } : {}),
      ...(url.searchParams.get("actorId") ? { actorId: url.searchParams.get("actorId")! } : {}),
      ...(url.searchParams.get("since") ? { since: url.searchParams.get("since")! } : {}),
      ...(url.searchParams.get("until") ? { until: url.searchParams.get("until")! } : {}),
      ...(limitParam ? { limit: Number(limitParam) } : {}),
      ...(url.searchParams.get("cursor") ? { cursor: url.searchParams.get("cursor")! } : {}),
    });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  }

  if (url.pathname === "/api/console/org/default-access" && request.method === "GET") {
    const session = await requireApiSession(request, env, "view default site access");
    const auth = await resolveAuthFromBouncerSession(env, session);
    orgMemberOnly(await currentMembership(env, auth));
    const org = env.ORG_DO.getByName(doNames.org(session.orgId));
    const defaultSiteAccess = await org.getDefaultDbAccess();
    return Response.json({ defaultSiteAccess }, { headers: { "Cache-Control": "no-store" } });
  }

  if (url.pathname === "/api/console/org/default-access" && request.method === "PUT") {
    const session = await requireApiSession(request, env, "update default site access");
    const body = (await request.json().catch(() => null)) as { defaultSiteAccess?: unknown } | null;
    const parsed = OrgDefaultSiteAccessSchema.safeParse(body?.defaultSiteAccess);
    if (!parsed.success) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "Request body must include defaultSiteAccess of 'none', 'viewer', or 'editor'.",
      );
    }
    const auth = await resolveAuthFromBouncerSession(env, session);
    await assertOrgAdmin(env, auth, "update default site access");
    const org = env.ORG_DO.getByName(doNames.org(session.orgId));
    const result = await org.setDefaultDbAccess(parsed.data, auditActorFromSession(session));
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  }

  const folderRolesMatch = CONSOLE_FOLDER_ROLES_RE.exec(url.pathname);
  if (folderRolesMatch && request.method === "GET") {
    const folderId = decodeURIComponent(folderRolesMatch[1]!);
    const session = await requireApiSession(request, env, "view folder access");
    const auth = await resolveAuthFromBouncerSession(env, session);
    const caller = orgMemberOnly(await currentMembership(env, auth));
    const canManage =
      caller.principalType === "service" || Boolean(caller.member?.roles.includes("admin"));
    const org = env.ORG_DO.getByName(doNames.org(session.orgId));
    const [folder, rawRoles, teams, members] = await Promise.all([
      org.getFolder(folderId),
      org.listFolderRoles(folderId),
      org.listTeams(),
      resolveOrgMembersForSession(env, url.origin, session),
    ]);
    if (!folder) {
      throw new FlamingoError("NOT_FOUND", `Folder '${folderId}' not found.`);
    }
    const grants = await resolveRoleGrants(env, rawRoles, teams, members);
    const payload: FolderShareState = { folder, grants, members, teams, canManage };
    return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
  }

  if (folderRolesMatch && (request.method === "PUT" || request.method === "POST")) {
    const folderId = decodeURIComponent(folderRolesMatch[1]!);
    const session = await requireApiSession(request, env, "manage folder access");
    const body = (await request.json().catch(() => null)) as {
      principalId?: unknown;
      roles?: unknown;
    } | null;
    if (!body || typeof body.principalId !== "string" || !body.principalId.trim()) {
      throw new FlamingoError("INVALID_QUERY", "Request body must include non-empty 'principalId'.");
    }
    if (!Array.isArray(body.roles) || body.roles.some((r) => typeof r !== "string")) {
      throw new FlamingoError("INVALID_QUERY", "Request body must include string array 'roles'.");
    }
    const auth = await resolveAuthFromBouncerSession(env, session);
    await assertOrgAdmin(env, auth, "manage folder access");
    const org = env.ORG_DO.getByName(doNames.org(session.orgId));
    const normalizedPrincipalId = normalizeRolePrincipalId(body.principalId);
    const result = await org.setFolderRole({
      folderId,
      principalId: normalizedPrincipalId,
      roles: body.roles as string[],
      actor: auditActorFromSession(session),
    });
    const [teams, members] = await Promise.all([
      result.principalId.startsWith("tm_") ? org.listTeams() : Promise.resolve([] as Team[]),
      result.principalId.startsWith("usr_")
        ? resolveOrgMembersForSession(env, url.origin, session)
        : Promise.resolve([] as ResolvedOrgMember[]),
    ]);
    const [grant] =
      result.roles.length > 0
        ? await resolveRoleGrants(env, [result], teams, members)
        : [null];
    return Response.json(
      { folderId: result.folderId, principalId: result.principalId, roles: result.roles, grant },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  const folderRolePrincipalMatch = CONSOLE_FOLDER_ROLE_PRINCIPAL_RE.exec(url.pathname);
  if (folderRolePrincipalMatch && request.method === "DELETE") {
    const folderId = decodeURIComponent(folderRolePrincipalMatch[1]!);
    const rawPrincipalId = decodeURIComponent(folderRolePrincipalMatch[2]!);
    const session = await requireApiSession(request, env, "manage folder access");
    const auth = await resolveAuthFromBouncerSession(env, session);
    await assertOrgAdmin(env, auth, "manage folder access");
    const org = env.ORG_DO.getByName(doNames.org(session.orgId));
    const normalizedPrincipalId = normalizeRolePrincipalId(rawPrincipalId);
    const result = await org.setFolderRole({
      folderId,
      principalId: normalizedPrincipalId,
      roles: [],
      actor: auditActorFromSession(session),
    });
    return Response.json(
      { revoked: true, folderId: result.folderId, principalId: result.principalId, roles: result.roles },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  if (url.pathname === "/api/console/folders" && request.method === "POST") {
    const session = await requireApiSession(request, env, "create a folder");
    const body = (await request.json().catch(() => null)) as { name?: unknown } | null;
    if (!body || typeof body.name !== "string") {
      throw new FlamingoError("INVALID_QUERY", "Folder 'name' is required.");
    }
    const auth = await resolveAuthFromBouncerSession(env, session);
    const org = await authorizedCatalog(env, auth, "site:manage");
    const folder = await org.createFolder({
      name: body.name,
      actor: auditActorFromSession(session),
    });
    return Response.json(folder, { status: 201, headers: { "Cache-Control": "no-store" } });
  }

  const folderMatch = CONSOLE_FOLDER_RE.exec(url.pathname);
  if (folderMatch && request.method === "PATCH") {
    const session = await requireApiSession(request, env, "rename a folder");
    const folderId = decodeURIComponent(folderMatch[1]!);
    const body = (await request.json().catch(() => null)) as { name?: unknown } | null;
    if (!body || typeof body.name !== "string") {
      throw new FlamingoError("INVALID_QUERY", "Folder 'name' is required.");
    }
    const auth = await resolveAuthFromBouncerSession(env, session);
    const org = await authorizedCatalog(env, auth, "site:manage");
    const folder = await org.renameFolder({
      folderId,
      name: body.name,
      actor: auditActorFromSession(session),
    });
    return Response.json(folder, { headers: { "Cache-Control": "no-store" } });
  }

  if (folderMatch && request.method === "DELETE") {
    const session = await requireApiSession(request, env, "delete a folder");
    const folderId = decodeURIComponent(folderMatch[1]!);
    const auth = await resolveAuthFromBouncerSession(env, session);
    const org = await authorizedCatalog(env, auth, "site:manage");
    const deleted = await org.deleteFolder({
      folderId,
      actor: auditActorFromSession(session),
    });
    return Response.json(deleted, { headers: { "Cache-Control": "no-store" } });
  }
  return null;
}
