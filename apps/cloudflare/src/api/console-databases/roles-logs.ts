import { doNames, FlamingoError, type LogLevel, type LogSource, type Team } from "@flamingo/protocol";
import type { Env } from "../../env.ts";
import { auditActorFromSession, resolveAuthFromBouncerSession } from "../../auth.ts";
import { authorizedCatalog } from "../../templates.ts";
import {
  resolveOrgMembersForSession,
  resolveUserProfilesMap,
  type ResolvedOrgMember,
} from "../console-teams-api.ts";
import { requireApiSession } from "../shared.ts";
import { requireConsoleDbOwner } from "./auth.ts";

export interface ResolvedRoleGrant {
  principalId: string;
  principalType: "user" | "team" | "agent" | "unknown";
  displayName: string;
  secondaryLabel: string | null;
  teamSlug?: string;
  teamColor?: string | null;
  teamExternal?: boolean;
  teamMemberCount?: number;
  roles: string[];
}

export interface DatabaseShareState {
  databaseId: string;
  grants: ResolvedRoleGrant[];
  members: ResolvedOrgMember[];
  teams: Team[];
}

const CONSOLE_FOLDER_RE = /^\/api\/console\/folders\/([^/]+)$/;
const CONSOLE_DATABASE_ROLES_RE = /^\/api\/console\/databases\/([^/]+)\/roles$/;
const CONSOLE_DATABASE_ROLE_PRINCIPAL_RE = /^\/api\/console\/databases\/([^/]+)\/roles\/([^/]+)$/;
const CONSOLE_DATABASE_AUDIT_RE = /^\/api\/console\/databases\/([^/]+)\/audit-log$/;
const CONSOLE_DATABASE_LOGS_RE = /^\/api\/console\/databases\/([^/]+)\/logs(\/watch)?$/;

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
): Promise<ResolvedRoleGrant[]> {
  const active = rawRoles.filter((entry) => entry.roles.length > 0);
  const teamById = new Map(teams.map((t) => [t.id, t]));
  const memberById = new Map(members.map((m) => [m.userId, m]));
  const missingUserIds = active
    .map((entry) => entry.principalId)
    .filter((id) => id.startsWith("usr_") && !memberById.has(id));
  const extraProfiles = await resolveUserProfilesMap(env, missingUserIds);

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
    const [rawRoles, teams, members] = await Promise.all([
      db.listPrincipalRoles(auth),
      org.listTeams(),
      resolveOrgMembersForSession(env, url.origin, session),
    ]);
    const grants = await resolveRoleGrants(env, rawRoles, teams, members);
    const payload: DatabaseShareState = { databaseId, grants, members, teams };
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
    const db = env.DATABASE_DO.getByName(doNames.database(session.orgId, databaseId));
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
      doNames.database(session.orgId, databaseId),
    ).queryAuditLog(auth, {
      ...(url.searchParams.get("action") ? { action: url.searchParams.get("action") as never } : {}),
      ...(url.searchParams.get("resourceType")
        ? { resourceType: url.searchParams.get("resourceType") as never }
        : {}),
      ...(url.searchParams.get("resourceId") ? { resourceId: url.searchParams.get("resourceId")! } : {}),
      ...(url.searchParams.get("actorId") ? { actorId: url.searchParams.get("actorId")! } : {}),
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
      ...(limitParam ? { limit: Number(limitParam) } : {}),
      ...(url.searchParams.get("cursor") ? { cursor: url.searchParams.get("cursor")! } : {}),
    });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  }

  if (url.pathname === "/api/console/folders" && request.method === "POST") {
    const session = await requireApiSession(request, env, "create a folder");
    const body = (await request.json().catch(() => null)) as { name?: unknown } | null;
    if (!body || typeof body.name !== "string") {
      throw new FlamingoError("INVALID_QUERY", "Folder 'name' is required.");
    }
    const auth = await resolveAuthFromBouncerSession(env, session);
    const org = await authorizedCatalog(env, auth, "db:manage");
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
    const org = await authorizedCatalog(env, auth, "db:manage");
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
    const org = await authorizedCatalog(env, auth, "db:manage");
    const deleted = await org.deleteFolder({
      folderId,
      actor: auditActorFromSession(session),
    });
    return Response.json(deleted, { headers: { "Cache-Control": "no-store" } });
  }
  return null;
}
