import {
  doNames,
  FlamingoError,
  hasScope,
  type AuthContext,
  type MemberContext,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { isEligibleForOrgMemberRoles } from "../dos/database-roles.ts";

export { isEligibleForOrgMemberRoles };

/** Read team authority at its source, even while a MemberDO update is pending retry. */
export async function currentMember(env: Env, orgId: string, uid: string): Promise<MemberContext | null> {
  const [member, teams] = await Promise.all([
    env.MEMBER_DO.getByName(doNames.member(orgId, uid)).getMemberContext(),
    env.ORG_DO.getByName(doNames.org(orgId)).memberTeams(uid),
  ]);
  return member && { ...member, teams };
}

/** A thread only correlates calls within this authenticated principal and database. */
export function threadAuth(env: Env, auth: AuthContext, thread: string | null) {
  if (!thread) return undefined;
  return async (databaseId: string): Promise<AuthContext> => {
    assertDatabaseGrant(auth, databaseId);
    const db = env.DATABASE_DO.getByName(doNames.database(auth.orgId, databaseId));
    const session = await db.threadSession(auth, thread);
    if (auth.session && auth.session.id !== session?.id) {
      throw new FlamingoError("SESSION_FORBIDDEN", "This credential is bound to another session.");
    }
    return session ? { ...auth, session } : auth;
  };
}

export function requireScope(auth: AuthContext, scope: string): void {
  if (auth.expiresAt != null && auth.expiresAt <= Date.now()) {
    throw new FlamingoError("TOKEN_EXPIRED", "Authentication token has expired.");
  }
  if (!hasScope(auth, scope)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `This token lacks the '${scope}' scope.`, {
      details: { requiredScope: scope },
    });
  }
}

/** Keep a verified credential restriction separate from membership changes between refreshes.
 * Older sealed viewers only have the effective flag, so preserve their restriction until reauthentication.
 */
export function refreshedMember(
  snapshot: AuthContext & { credentialGuest?: boolean },
  { embedGrants, ...member }: MemberContext,
) {
  if (snapshot.embedGrantId && !embedGrants?.includes(snapshot.embedGrantId)) {
    throw new FlamingoError("UNAUTHENTICATED", "This app's access to Flamingo pages was revoked.", {
      hint: "Sign in to Flamingo again from the app that shows the page.",
    });
  }
  const credentialGuest = snapshot.credentialGuest ?? Boolean(snapshot.isGuest || snapshot.member?.isGuest);
  const teams = member.teams ?? [];
  const isGuest = credentialGuest || Boolean(member.isGuest) || member.roles.includes("guest");
  return { member: { ...member, teams, isGuest }, teams, isGuest, credentialGuest };
}

/** Refresh retained credentials without manufacturing membership or losing token restrictions. */
export async function currentMembership(env: Env, snapshot: AuthContext): Promise<AuthContext> {
  if (snapshot.expiresAt != null && snapshot.expiresAt <= Date.now()) {
    throw new FlamingoError("TOKEN_EXPIRED", "Authentication token has expired.");
  }
  if (snapshot.principalType === "service") return snapshot;
  const member = snapshot.uid && await currentMember(env, snapshot.orgId, snapshot.uid);
  if (!member) throw new FlamingoError("FORBIDDEN_SCOPE", "You are no longer a member of this organization.");
  return { ...snapshot, ...refreshedMember(snapshot, member), dbRoles: [] };
}

export async function databaseRoles(
  env: Env,
  auth: Pick<AuthContext, "orgId" | "uid" | "member" | "teams" | "isGuest"> &
    Partial<Pick<AuthContext, "principalType" | "temporary">>,
  databaseId: string,
): Promise<string[]> {
  assertDatabaseGrant(auth, databaseId);
  const teams = auth.teams ?? auth.member?.teams ?? [];
  const includeOrgMembers = isEligibleForOrgMemberRoles(auth);
  const roles = auth.uid
    ? await env.DATABASE_DO.getByName(doNames.database(auth.orgId, databaseId))
        .getPrincipalRoles(auth.uid, teams.map((team) => team.id), includeOrgMembers)
    : [];
  if (auth.isGuest || auth.member?.isGuest) assertGuestGrant(auth.member, roles, databaseId);
  return roles;
}

/** Guests have database access only. They cannot manage the shared catalog or inspect org-wide logs. */
export function orgMemberOnly(auth: AuthContext): AuthContext {
  if (auth.isGuest || auth.member?.isGuest || auth.member?.roles.includes("guest")) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "Guests cannot manage or inspect organization-wide resources.");
  }
  return auth;
}

/** A wildcard grant alone never opens a database to a guest, even with permissive rules. */
export function assertGuestGrant(member: MemberContext | null, dbRoles: string[], databaseId: string): void {
  if (!dbRoles.length && !member?.dbGrants.includes(databaseId)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "Guests need an explicit grant to this database.", {
      details: { databaseId },
      hint: "Ask a database owner to grant you or one of your teams a database role.",
    });
  }
}

/** Org members reach a database only through their grants (`*` or its id); others are checked by the caller. */
export function assertDatabaseGrant(auth: Pick<AuthContext, "uid" | "member">, databaseId: string): void {
  if (auth.member && !auth.member.dbGrants.includes("*") && !auth.member.dbGrants.includes(databaseId)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `Principal '${auth.uid}' lacks access grant for database '${databaseId}'.`, {
      details: { databaseId },
    });
  }
}

/**
 * Require the caller to currently hold the organization `admin` role (checked fresh against
 * `MemberDO`), or be a `service` principal.
 */
export async function assertOrgAdmin(
  env: Env,
  auth: AuthContext,
  action = "manage organization settings",
): Promise<void> {
  if (auth.principalType === "service") return;
  if (!auth.uid || !auth.member) {
    throw new FlamingoError("UNAUTHENTICATED", `Authentication is required to ${action}.`);
  }
  const member = await env.MEMBER_DO.getByName(doNames.member(auth.orgId, auth.uid)).getMemberContext();
  if (auth.isGuest || member?.isGuest || !member?.roles.includes("admin")) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `Only organization admins can ${action}.`, {
      details: { requiredRole: "admin" },
      hint: "Ask an organization admin to perform this action, or switch to an organization where you have the admin role.",
    });
  }
}
