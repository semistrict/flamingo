import {
  DatabaseSurfaceSchema,
  doNames,
  FlamingoError,
  type CodeExecuteResult,
  type LogLevel,
  type LogSource,
  type Team,
  type TeamDetails,
  type TeamInput,
  type TeamMember,
  type TeamRole,
} from "@flamingo/protocol";
import { bindingModule, type CodeRuntime, type StoredBinding } from "@flamingo/core";
import type { Env } from "../env.ts";
import { isSameOriginRequest, jsonError } from "../http.ts";
import {
  assertOrgAdmin,
  auditActorFromSession,
  currentMembership,
  orgMemberOnly,
  resolveAuthFromBouncerSession,
} from "../auth.ts";
import { deriveUserId, listBouncerOrgMembers, type FlamingoSession } from "../bouncer.ts";
import { databaseCodeRunner, databaseCodeRuntime } from "../code/service.ts";
import { assertDatabaseOwner, authorizedCatalog, createDatabase } from "../templates.ts";
import { cloneDatabase } from "../copies.ts";
import { validateSlugInput } from "../dos/org-slugs.ts";
import { normalizeSubdomainBase, resolveDatabaseSiteUrl } from "../lib/site-url.ts";
import { renderOrServeSitePreview } from "../sites/site-preview.ts";
import {
  handleConsoleDatabasePagesRequest,
  type ConsoleDatabasePagesResponse,
  type ConsolePageSummary,
} from "./console-pages-api.ts";
import { requireApiSession } from "./shared.ts";

export type { ConsoleDatabasePagesResponse, ConsolePageSummary };

export interface ResolvedOrgMember {
  userId: string;
  displayName: string | null;
  email: string | null;
  userSub: string | null;
  roles: string[];
  status: string;
}

export interface ResolvedTeamMember extends TeamMember {
  displayName: string | null;
  email: string | null;
}

export interface ResolvedTeamDetails extends Omit<TeamDetails, "members"> {
  members: ResolvedTeamMember[];
}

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

export interface ConsoleBindingInfo {
  name: string;
  description: string;
  methods: string[];
  types: string;
  typeWarnings: string[];
  source?: string;
  inspectError?: string;
}

export interface ConsoleDatabaseBindingsResponse {
  bindings: ConsoleBindingInfo[];
}

export interface ConsoleCodeExecuteResponse {
  result: CodeExecuteResult;
  durationMs: number;
}

const MAX_CONSOLE_CODE_BYTES = 64 * 1024;
const MAX_CONSOLE_CODE_REQUEST_BYTES = 128 * 1024;

async function readBoundedJsonObject(
  request: Request,
  maxBytes: number,
): Promise<Record<string, unknown> | null> {
  const rawContentLength = request.headers.get("Content-Length");
  if (rawContentLength !== null) {
    const contentLength = Number(rawContentLength);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Request body exceeds the ${Math.floor(maxBytes / 1024)} KiB limit.`,
        {
          details: { maxBytes, contentLength },
          hint: "Keep interactive runner requests under 128 KiB (and code under 64 KiB).",
        },
      );
    }
  }
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new FlamingoError(
          "INVALID_QUERY",
          `Request body exceeds the ${Math.floor(maxBytes / 1024)} KiB limit.`,
          {
            details: { maxBytes },
            hint: "Keep interactive runner requests under 128 KiB (and code under 64 KiB).",
          },
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Inspect each stored binding once in parallel, isolating compilation/load failures per binding
 * so a single broken module never takes down the Bindings inspector endpoint.
 */
export async function inspectStoredBindings(
  storedBindings: readonly StoredBinding[],
  inspect: CodeRuntime["inspect"],
): Promise<ConsoleBindingInfo[]> {
  const sorted = [...storedBindings].sort((a, b) => a.name.localeCompare(b.name));
  const settled = await Promise.allSettled(
    sorted.map(async (stored) => inspect(await bindingModule(stored.definition.source))),
  );
  return settled.map((result, index) => {
    const stored = sorted[index]!;
    const base = {
      name: stored.name,
      description: stored.definition.description,
      source: stored.definition.source,
    };
    if (result.status === "rejected") {
      const reason = result.reason;
      const message = reason instanceof Error ? reason.message : String(reason);
      return {
        ...base,
        methods: [],
        types: "",
        typeWarnings: [],
        inspectError: message || "Binding inspection failed.",
      };
    }
    const inspected = result.value;
    if ("thrown" in inspected) {
      return {
        ...base,
        methods: [],
        types: "",
        typeWarnings: [],
        inspectError: inspected.thrown.message || "Binding inspection failed.",
      };
    }
    return {
      ...base,
      methods: inspected.methods,
      types: inspected.types,
      typeWarnings: inspected.typeWarnings,
    };
  });
}

const CONSOLE_FOLDER_RE = /^\/api\/console\/folders\/([^/]+)$/;
const CONSOLE_DATABASE_RE = /^\/api\/console\/databases\/([^/]+)$/;
const CONSOLE_DATABASE_FOLDER_RE = /^\/api\/console\/databases\/([^/]+)\/folder$/;
const CONSOLE_DATABASE_CLONE_RE = /^\/api\/console\/databases\/([^/]+)\/clone$/;
const CONSOLE_DATABASE_ROLES_RE = /^\/api\/console\/databases\/([^/]+)\/roles$/;
const CONSOLE_DATABASE_ROLE_PRINCIPAL_RE = /^\/api\/console\/databases\/([^/]+)\/roles\/([^/]+)$/;
const CONSOLE_DATABASE_BINDINGS_RE = /^\/api\/console\/databases\/([^/]+)\/bindings$/;
const CONSOLE_DATABASE_CODE_EXECUTE_RE = /^\/api\/console\/databases\/([^/]+)\/code\/execute$/;
const CONSOLE_DATABASE_STAR_RE = /^\/api\/console\/databases\/([^/]+)\/star$/;
const CONSOLE_DATABASE_MUTE_RE = /^\/api\/console\/databases\/([^/]+)\/mute$/;
const CONSOLE_DATABASE_OPEN_RE = /^\/api\/console\/databases\/([^/]+)\/open$/;
const CONSOLE_DATABASE_AUDIT_RE = /^\/api\/console\/databases\/([^/]+)\/audit-log$/;
const CONSOLE_DATABASE_LOGS_RE = /^\/api\/console\/databases\/([^/]+)\/logs(\/watch)?$/;
const CONSOLE_DATABASE_SITE_PREVIEW_RE = /^\/api\/console\/databases\/([^/]+)\/site-preview$/;
const CONSOLE_TEAM_RE = /^\/api\/console\/teams\/([^/]+)$/;
const CONSOLE_TEAM_MEMBERS_RE = /^\/api\/console\/teams\/([^/]+)\/members$/;
const CONSOLE_TEAM_MEMBER_RE = /^\/api\/console\/teams\/([^/]+)\/members\/([^/]+)$/;

/** Resolve organization members from Bouncer + Flamingo UserDO profiles in parallel. */
export async function resolveOrgMembersForSession(
  env: Env,
  origin: string,
  session: FlamingoSession,
): Promise<ResolvedOrgMember[]> {
  const { members: rawMembers } = await listBouncerOrgMembers(env, origin, session);
  const resolved = await Promise.all(
    rawMembers.map(async (m): Promise<ResolvedOrgMember | null> => {
      if (!m.user_sub) return null;
      const userId = await deriveUserId(session.issuer, m.user_sub);
      const profile = await env.USER_DO.getByName(doNames.user(userId))
        .getUser()
        .catch(() => null);
      return {
        userId,
        displayName: profile?.displayName ?? (userId === session.userId ? session.name : null),
        email: profile?.email ?? null,
        userSub: m.user_sub,
        roles: m.roles,
        status: m.status,
      };
    }),
  );

  const byUserId = new Map<string, ResolvedOrgMember>();
  for (const item of resolved) {
    if (item) byUserId.set(item.userId, item);
  }
  if (!byUserId.has(session.userId)) {
    const selfProfile = await env.USER_DO.getByName(doNames.user(session.userId))
      .getUser()
      .catch(() => null);
    byUserId.set(session.userId, {
      userId: session.userId,
      displayName: selfProfile?.displayName ?? session.name,
      email: selfProfile?.email ?? null,
      userSub: session.bouncerSub,
      roles: session.roles,
      status: "active",
    });
  }

  return [...byUserId.values()].sort((a, b) => {
    const aLabel = a.displayName || a.email || a.userSub || a.userId;
    const bLabel = b.displayName || b.email || b.userSub || b.userId;
    return aLabel.localeCompare(bLabel, undefined, { sensitivity: "base" });
  });
}

async function resolveUserProfilesMap(
  env: Env,
  userIds: Iterable<string>,
): Promise<Map<string, { displayName: string | null; email: string | null }>> {
  const unique = [...new Set([...userIds].filter((id) => id.startsWith("usr_")))];
  const entries = await Promise.all(
    unique.map(async (userId) => {
      const profile = await env.USER_DO.getByName(doNames.user(userId))
        .getUser()
        .catch(() => null);
      return [
        userId,
        { displayName: profile?.displayName ?? null, email: profile?.email ?? null },
      ] as const;
    }),
  );
  return new Map(entries);
}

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

async function requireConsoleTeamAdmin(request: Request, env: Env) {
  const session = await requireApiSession(request, env, "manage organization teams");
  const auth = await resolveAuthFromBouncerSession(env, session);
  await assertOrgAdmin(env, auth, "manage organization teams");
  return { session, auth, org: env.ORG_DO.getByName(doNames.org(session.orgId)) };
}

async function requireConsoleDbOwner(
  request: Request,
  env: Env,
  databaseId: string,
  action = "manage database access",
) {
  const session = await requireApiSession(request, env, action);
  const auth = await resolveAuthFromBouncerSession(env, session, { databaseId });
  const caller = orgMemberOnly(await currentMembership(env, auth));
  await assertDatabaseOwner(env, caller, databaseId, action);
  return {
    session,
    auth: caller,
    org: env.ORG_DO.getByName(doNames.org(session.orgId)),
    db: env.DATABASE_DO.getByName(doNames.database(session.orgId, databaseId)),
  };
}

function requireConsoleDbRoleOwner(request: Request, env: Env, databaseId: string) {
  return requireConsoleDbOwner(request, env, databaseId, "manage database access");
}

export async function handleConsoleDatabasesRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname === "/api/console/databases" && request.method === "POST") {
    const session = await requireApiSession(request, env, "create a database");
    const body = (await request.json()) as {
      name?: string;
      id?: string;
      template?: string;
      folderId?: string | null;
    };
    const dbMeta = await createDatabase(
      env,
      await resolveAuthFromBouncerSession(env, session),
      {
        name: body.name,
        id: body.id,
        template: body.template,
        folderId: body.folderId,
      },
      "console",
    );
    return Response.json(dbMeta, { status: 201, headers: { "Cache-Control": "no-store" } });
  }

  const dbSitePreviewMatch = CONSOLE_DATABASE_SITE_PREVIEW_RE.exec(url.pathname);
  if (dbSitePreviewMatch && request.method === "GET") {
    if (request.headers.get("Sec-Fetch-Site") === "cross-site" || !isSameOriginRequest(request, url)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Site previews are only served to Flamingo's own pages.");
    }
    const session = await requireApiSession(request, env, "view a database site preview");
    const databaseId = decodeURIComponent(dbSitePreviewMatch[1]!);
    const auth = await resolveAuthFromBouncerSession(env, session, {
      orgId: session.orgId,
      databaseId,
    });
    return renderOrServeSitePreview({
      env,
      origin: url.origin,
      auth,
      databaseId,
      ifNoneMatch: request.headers.get("If-None-Match"),
      forceRefresh: url.searchParams.get("refresh") === "1",
    });
  }

  const dbRenameMatch = CONSOLE_DATABASE_RE.exec(url.pathname);
  if (dbRenameMatch && request.method === "PATCH") {
    const databaseId = decodeURIComponent(dbRenameMatch[1]!);
    const body = (await request.json().catch(() => null)) as {
      name?: unknown;
      slug?: unknown;
    } | null;
    const hasName = body !== null && body.name !== undefined;
    const hasSlug = body !== null && body.slug !== undefined;
    if (!hasName && !hasSlug) {
      throw new FlamingoError("INVALID_QUERY", "Provide database 'name' and/or 'slug'.");
    }
    if (hasName && typeof body.name !== "string") {
      throw new FlamingoError("INVALID_QUERY", "Database 'name' must be a string.");
    }
    if (hasSlug && typeof body.slug !== "string") {
      throw new FlamingoError("INVALID_QUERY", "Database 'slug' must be a string.");
    }
    const normalizedSlug = hasSlug ? validateSlugInput(body.slug as string, "database") : null;

    const session = await requireApiSession(
      request,
      env,
      hasSlug && !hasName ? "update a database URL slug" : "rename a database",
    );
    const auth = await resolveAuthFromBouncerSession(env, session, { databaseId });
    const org = await authorizedCatalog(env, auth, "db:manage", [databaseId]);
    const actor = auditActorFromSession(session);

    const [updated, orgSlug] = await Promise.all([
      org.updateDatabase({
        databaseId,
        ...(hasName ? { name: body!.name as string } : {}),
        ...(normalizedSlug !== null ? { slug: normalizedSlug } : {}),
        actor,
      }),
      org.getOrgSlug().catch(() => null),
    ]);

    const siteSubdomainBase = normalizeSubdomainBase(env.SITE_SUBDOMAIN_BASE);
    const siteUrl = resolveDatabaseSiteUrl({
      origin: url.origin,
      subdomainBase: siteSubdomainBase,
      orgId: session.orgId,
      orgSlug,
      databaseId: updated.id,
      databaseSlug: updated.slug,
      siteRoute: updated.siteRoute,
      hasSite: Boolean(updated.hasSite) || normalizedSlug !== null,
    });
    return Response.json(
      { ...updated, siteUrl },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  if (dbRenameMatch && request.method === "DELETE") {
    const session = await requireApiSession(request, env, "delete a database");
    const databaseId = decodeURIComponent(dbRenameMatch[1]!);
    const body = (await request.json().catch(() => null)) as { confirmDatabaseId?: unknown } | null;
    if (body && body.confirmDatabaseId !== undefined && body.confirmDatabaseId !== databaseId) {
      throw new FlamingoError("INVALID_QUERY", "confirmDatabaseId must match databaseId.");
    }
    const auth = await resolveAuthFromBouncerSession(env, session);
    const org = await authorizedCatalog(env, auth, "db:manage", [databaseId]);
    const deleted = await org.deleteDatabase({
      databaseId,
      confirmDatabaseId: databaseId,
      actor: auditActorFromSession(session),
    });
    return Response.json(deleted, { headers: { "Cache-Control": "no-store" } });
  }

  const dbPagesResponse = await handleConsoleDatabasePagesRequest(
    request,
    env,
    url,
    requireConsoleDbOwner,
  );
  if (dbPagesResponse) return dbPagesResponse;

  const dbCodeExecuteMatch = CONSOLE_DATABASE_CODE_EXECUTE_RE.exec(url.pathname);
  if (dbCodeExecuteMatch && request.method === "POST") {
    try {
      const databaseId = decodeURIComponent(dbCodeExecuteMatch[1]!);
      const { session, auth } = await requireConsoleDbOwner(
        request,
        env,
        databaseId,
        "execute code",
      );
      const body = (await readBoundedJsonObject(request, MAX_CONSOLE_CODE_REQUEST_BYTES)) as {
        code?: unknown;
      } | null;
      if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.code !== "string") {
        throw new FlamingoError("INVALID_QUERY", "Request body must include string 'code'.", {
          hint: "Pass TypeScript or JavaScript module source: export default async function (env) { ... }",
        });
      }
      if (!body.code.trim()) {
        throw new FlamingoError("INVALID_QUERY", "Code must not be empty.", {
          hint: "Export a default async function accepting env, e.g. export default async function (env) { return env.CALLER; }",
        });
      }
      if (new TextEncoder().encode(body.code).byteLength > MAX_CONSOLE_CODE_BYTES) {
        throw new FlamingoError("INVALID_QUERY", "Code exceeds the 64 KiB runner limit.", {
          details: { maxBytes: MAX_CONSOLE_CODE_BYTES },
          hint: "Keep interactive runner scripts under 64 KiB, or move larger logic into a stored binding.",
        });
      }
      const startedAt = Date.now();
      const result = await databaseCodeRunner(env, url.origin, {
        orgId: session.orgId,
        databaseId,
      }).execute(auth, body.code);
      const durationMs = Math.max(0, Date.now() - startedAt);
      const payload: ConsoleCodeExecuteResponse = { result, durationMs };
      return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      return jsonError(err, { "Cache-Control": "no-store" });
    }
  }

  const dbBindingsMatch = CONSOLE_DATABASE_BINDINGS_RE.exec(url.pathname);
  if (dbBindingsMatch && request.method === "GET") {
    const databaseId = decodeURIComponent(dbBindingsMatch[1]!);
    const { session, auth, db } = await requireConsoleDbOwner(
      request,
      env,
      databaseId,
      "inspect database bindings",
    );
    const scope = { orgId: session.orgId, databaseId };
    const runtime = databaseCodeRuntime(env, scope);

    const storedBindings = await db.listCodeBindings(auth);
    const bindings = await inspectStoredBindings(storedBindings, (mod) => runtime.inspect(mod));

    const payload: ConsoleDatabaseBindingsResponse = { bindings };
    return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
  }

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

  const dbCloneMatch = CONSOLE_DATABASE_CLONE_RE.exec(url.pathname);
  if (dbCloneMatch && request.method === "POST") {
    const session = await requireApiSession(request, env, "clone a database");
    const databaseId = decodeURIComponent(dbCloneMatch[1]!);
    const body = ((await request.json().catch(() => null)) ?? {}) as { name?: string; id?: string; folderId?: string | null };
    const cloned = await cloneDatabase(
      env,
      orgMemberOnly(await resolveAuthFromBouncerSession(env, session, { databaseId })),
      { databaseId, name: body.name, id: body.id, folderId: body.folderId },
      "console",
    );
    return Response.json(cloned, { status: 201, headers: { "Cache-Control": "no-store" } });
  }

  const dbFolderMatch = CONSOLE_DATABASE_FOLDER_RE.exec(url.pathname);
  if (dbFolderMatch && request.method === "PATCH") {
    const session = await requireApiSession(request, env, "move a database");
    const databaseId = decodeURIComponent(dbFolderMatch[1]!);
    const body = (await request.json().catch(() => null)) as { folderId?: string | null } | null;
    if (body === null || !("folderId" in body)) {
      throw new FlamingoError("INVALID_QUERY", "Request body must be JSON with a 'folderId' string or null.");
    }
    if (body.folderId !== null && typeof body.folderId !== "string") {
      throw new FlamingoError("INVALID_QUERY", "'folderId' must be a string or null.");
    }
    const auth = await resolveAuthFromBouncerSession(env, session);
    const org = await authorizedCatalog(env, auth, "db:manage", [databaseId]);
    const updated = await org.moveDatabase({
      databaseId,
      folderId: body.folderId,
      actor: auditActorFromSession(session),
    });
    return Response.json(updated, { headers: { "Cache-Control": "no-store" } });
  }

  const dbStarMatch = CONSOLE_DATABASE_STAR_RE.exec(url.pathname);
  if (dbStarMatch && request.method === "POST") {
    const session = await requireApiSession(request, env, "star a database");
    const databaseId = decodeURIComponent(dbStarMatch[1]!);
    const body = (await request.json().catch(() => null)) as { starred?: unknown } | null;
    if (!body || typeof body.starred !== "boolean") {
      throw new FlamingoError("INVALID_QUERY", "Request body must include boolean 'starred'.");
    }
    const state = await env.MEMBER_DO.getByName(
      doNames.member(session.orgId, session.userId),
    ).setDatabaseStarred(databaseId, body.starred);
    return Response.json(state, { headers: { "Cache-Control": "no-store" } });
  }

  const dbMuteMatch = CONSOLE_DATABASE_MUTE_RE.exec(url.pathname);
  if (dbMuteMatch && request.method === "POST") {
    const session = await requireApiSession(request, env, "mute database notifications");
    const databaseId = decodeURIComponent(dbMuteMatch[1]!);
    const body = (await request.json().catch(() => null)) as { muted?: unknown } | null;
    if (!body || typeof body.muted !== "boolean") {
      throw new FlamingoError("INVALID_QUERY", "Request body must include boolean 'muted'.");
    }
    const state = await env.MEMBER_DO.getByName(
      doNames.member(session.orgId, session.userId),
    ).setDatabaseMuted(databaseId, body.muted);
    return Response.json(state, { headers: { "Cache-Control": "no-store" } });
  }

  const dbOpenMatch = CONSOLE_DATABASE_OPEN_RE.exec(url.pathname);
  if (dbOpenMatch && request.method === "POST") {
    const session = await requireApiSession(request, env, "record database open");
    const databaseId = decodeURIComponent(dbOpenMatch[1]!);
    const body = ((await request.json().catch(() => null)) ?? {}) as { surface?: unknown };
    const parsedSurface = DatabaseSurfaceSchema.safeParse(body.surface ?? "inspector");
    if (!parsedSurface.success) {
      throw new FlamingoError("INVALID_QUERY", "'surface' must be 'inspector' or 'site'.");
    }
    if (session.impersonating) {
      return Response.json({ skipped: true }, { headers: { "Cache-Control": "no-store" } });
    }
    const state = await env.MEMBER_DO.getByName(
      doNames.member(session.orgId, session.userId),
    ).recordDatabaseOpen({ databaseId, surface: parsedSurface.data });
    return Response.json(state, { headers: { "Cache-Control": "no-store" } });
  }

  // Organization Teams management (non-guest members can view; org admins can mutate)
  if (url.pathname === "/api/console/teams" && request.method === "GET") {
    const session = await requireApiSession(request, env, "view organization teams");
    const auth = orgMemberOnly(
      await currentMembership(env, await resolveAuthFromBouncerSession(env, session)),
    );
    const org = env.ORG_DO.getByName(doNames.org(auth.orgId));
    const [teams, members] = await Promise.all([
      org.listTeams(),
      resolveOrgMembersForSession(env, url.origin, session),
    ]);
    return Response.json({ teams, members }, { headers: { "Cache-Control": "no-store" } });
  }

  if (url.pathname === "/api/console/teams" && request.method === "POST") {
    const { org } = await requireConsoleTeamAdmin(request, env);
    const body = (await request.json().catch(() => null)) as Partial<TeamInput> | null;
    if (!body || typeof body !== "object") {
      throw new FlamingoError("INVALID_QUERY", "Team JSON body is required.");
    }
    const created = await org.createTeam({
      name: typeof body.name === "string" ? body.name : "",
      slug: typeof body.slug === "string" ? body.slug : "",
      description: body.description ?? null,
      color: body.color ?? null,
      external: Boolean(body.external),
    });
    return Response.json(created, { status: 201, headers: { "Cache-Control": "no-store" } });
  }

  const teamMemberMatch = CONSOLE_TEAM_MEMBER_RE.exec(url.pathname);
  if (teamMemberMatch && request.method === "PATCH") {
    const teamId = decodeURIComponent(teamMemberMatch[1]!);
    const userId = decodeURIComponent(teamMemberMatch[2]!);
    const { org } = await requireConsoleTeamAdmin(request, env);
    const body = (await request.json().catch(() => null)) as { role?: unknown } | null;
    if (!body || (body.role !== "member" && body.role !== "lead")) {
      throw new FlamingoError("INVALID_QUERY", "Request body must include 'role' ('member' or 'lead').");
    }
    const updated = await org.setTeamMemberRole({
      teamId,
      userId,
      role: body.role as TeamRole,
    });
    const profiles = await resolveUserProfilesMap(env, [updated.userId]);
    const profile = profiles.get(updated.userId);
    const resolvedMember: ResolvedTeamMember = {
      ...updated,
      displayName: profile?.displayName ?? null,
      email: profile?.email ?? null,
    };
    return Response.json(resolvedMember, { headers: { "Cache-Control": "no-store" } });
  }

  if (teamMemberMatch && request.method === "DELETE") {
    const teamId = decodeURIComponent(teamMemberMatch[1]!);
    const userId = decodeURIComponent(teamMemberMatch[2]!);
    const { org } = await requireConsoleTeamAdmin(request, env);
    const removed = await org.removeTeamMember({ teamId, userId });
    return Response.json(removed, { headers: { "Cache-Control": "no-store" } });
  }

  const teamMembersMatch = CONSOLE_TEAM_MEMBERS_RE.exec(url.pathname);
  if (teamMembersMatch && request.method === "POST") {
    const teamId = decodeURIComponent(teamMembersMatch[1]!);
    const { org } = await requireConsoleTeamAdmin(request, env);
    const body = (await request.json().catch(() => null)) as {
      userId?: unknown;
      role?: unknown;
    } | null;
    if (!body || typeof body.userId !== "string" || !body.userId.trim()) {
      throw new FlamingoError("INVALID_QUERY", "Request body must include 'userId'.");
    }
    if (body.role !== undefined && body.role !== "member" && body.role !== "lead") {
      throw new FlamingoError("INVALID_QUERY", "'role' must be 'member' or 'lead'.");
    }
    const added = await org.addTeamMember({
      teamId,
      userId: body.userId.trim(),
      role: (body.role as TeamRole | undefined) ?? "member",
    });
    const profiles = await resolveUserProfilesMap(env, [added.userId]);
    const profile = profiles.get(added.userId);
    const resolvedMember: ResolvedTeamMember = {
      ...added,
      displayName: profile?.displayName ?? null,
      email: profile?.email ?? null,
    };
    return Response.json(resolvedMember, { status: 201, headers: { "Cache-Control": "no-store" } });
  }

  const teamMatch = CONSOLE_TEAM_RE.exec(url.pathname);
  if (teamMatch && request.method === "GET") {
    const session = await requireApiSession(request, env, "view organization teams");
    const auth = orgMemberOnly(
      await currentMembership(env, await resolveAuthFromBouncerSession(env, session)),
    );
    const teamId = decodeURIComponent(teamMatch[1]!);
    const org = env.ORG_DO.getByName(doNames.org(auth.orgId));
    const details = await org.getTeam(teamId);
    const profiles = await resolveUserProfilesMap(
      env,
      details.members.map((m) => m.userId),
    );
    const resolved: ResolvedTeamDetails = {
      ...details,
      members: details.members.map((m) => {
        const profile = profiles.get(m.userId);
        return {
          ...m,
          displayName: profile?.displayName ?? null,
          email: profile?.email ?? null,
        };
      }),
    };
    return Response.json({ team: resolved }, { headers: { "Cache-Control": "no-store" } });
  }

  if (teamMatch && request.method === "PATCH") {
    const teamId = decodeURIComponent(teamMatch[1]!);
    const { org } = await requireConsoleTeamAdmin(request, env);
    const body = (await request.json().catch(() => null)) as Partial<TeamInput> | null;
    if (!body || typeof body !== "object") {
      throw new FlamingoError("INVALID_QUERY", "Team update JSON body is required.");
    }
    const patch: Partial<TeamInput> = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.slug !== undefined) patch.slug = body.slug;
    if (body.description !== undefined) patch.description = body.description;
    if (body.color !== undefined) patch.color = body.color;
    if (body.external !== undefined) patch.external = Boolean(body.external);
    const updated = await org.updateTeam({ teamId, ...patch });
    return Response.json(updated, { headers: { "Cache-Control": "no-store" } });
  }

  if (teamMatch && request.method === "DELETE") {
    const teamId = decodeURIComponent(teamMatch[1]!);
    const { org } = await requireConsoleTeamAdmin(request, env);
    const deleted = await org.deleteTeam(teamId);
    return Response.json(deleted, { headers: { "Cache-Control": "no-store" } });
  }

  return null;
}

export async function handleConsoleLogsAndFoldersRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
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

/** `?minLevel=warn&source=page,api` as a log filter (validated by the database). */
function logFilterFromSearch(params: URLSearchParams): { minLevel?: LogLevel; sources?: LogSource[] } {
  const source = params.get("source");
  return {
    ...(params.get("minLevel") ? { minLevel: params.get("minLevel") as LogLevel } : {}),
    ...(source ? { sources: source.split(",").filter(Boolean) as LogSource[] } : {}),
  };
}
