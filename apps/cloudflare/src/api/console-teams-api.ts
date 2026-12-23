import {
  doNames,
  FlamingoError,
  type TeamDetails,
  type TeamInput,
  type TeamMember,
  type TeamRole,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import {
  assertOrgAdmin,
  currentMembership,
  orgMemberOnly,
  resolveAuthFromBouncerSession,
} from "../auth.ts";
import { deriveUserId, listBouncerOrgMembers, type FlamingoSession } from "../bouncer.ts";
import { getSignInProvider } from "../sign-in/index.ts";
import { requireApiSession } from "./shared.ts";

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

const CONSOLE_TEAM_RE = /^\/api\/console\/teams\/([^/]+)$/;
const CONSOLE_TEAM_MEMBERS_RE = /^\/api\/console\/teams\/([^/]+)\/members$/;
const CONSOLE_TEAM_MEMBER_RE = /^\/api\/console\/teams\/([^/]+)\/members\/([^/]+)$/;

/** Resolve organization members from the sign-in provider (when supported) + Flamingo UserDO profiles. */
export async function resolveOrgMembersForSession(
  env: Env,
  origin: string,
  session: FlamingoSession,
): Promise<ResolvedOrgMember[]> {
  const rawMembers = getSignInProvider(env).capabilities.manageOrgs
    ? (await listBouncerOrgMembers(env, origin, session)).members
    : [];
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

export async function resolveUserProfilesMap(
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

async function requireConsoleTeamAdmin(request: Request, env: Env) {
  const session = await requireApiSession(request, env, "manage organization teams");
  const auth = await resolveAuthFromBouncerSession(env, session);
  await assertOrgAdmin(env, auth, "manage organization teams");
  return { session, auth, org: env.ORG_DO.getByName(doNames.org(session.orgId)) };
}

/**
 * Organization Teams management routes (`/api/console/teams*`).
 * Non-guest members can view; org admins can mutate.
 */
export async function handleConsoleTeamsRequest(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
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
