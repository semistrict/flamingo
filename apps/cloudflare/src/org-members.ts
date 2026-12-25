import { doNames, type AuthContext, type OrgMember, type OrgMemberList, type Person } from "@flamingo/protocol";
import { deriveUserId, listBouncerOrgMembers, type FlamingoSession } from "./bouncer.ts";
import type { Env } from "./env.ts";
import { getSignInProvider } from "./sign-in/index.ts";

export interface ResolvedOrgMember extends OrgMember {
  userSub: string | null;
}

type UnnamedMember = Pick<ResolvedOrgMember, "userId" | "userSub" | "roles" | "status">;

/** The member who asks: a sign-in provider that lists members does so on their behalf. */
export type MemberListViewer = Pick<
  FlamingoSession,
  "orgId" | "userId" | "issuer" | "roles" | "bouncerSub" | "bouncerOrgId" | "temporary"
>;

/**
 * An organization's people, with their names: as the sign-in provider lists them, or, when it has no
 * list for Flamingo, those who have signed in so far. A `viewer` is always among them.
 */
export async function listOrgMembers(
  env: Env,
  origin: string,
  orgId: string,
  viewer: MemberListViewer | null,
): Promise<{ source: OrgMemberList["source"]; members: ResolvedOrgMember[] }> {
  const directory = viewer ? await listDirectory(env, origin, viewer) : [];
  const listed = directory.length > 0 ? directory : await listSignedIn(env, orgId);
  const self: UnnamedMember[] = viewer
    ? [{ userId: viewer.userId, userSub: viewer.bouncerSub, roles: viewer.roles, status: "active" }]
    : [];
  // What the list says of the viewer goes before what their credential says.
  const byUserId = new Map([...self, ...listed].map((member) => [member.userId, member]));
  const members = await Promise.all([...byUserId.values()].map((member) => withProfile(env, member)));
  const label = (member: ResolvedOrgMember) => member.displayName || member.email || member.userSub || member.userId;
  return {
    source: directory.length > 0 ? "directory" : "sign_ins",
    members: members.sort((a, b) => label(a).localeCompare(label(b), undefined, { sensitivity: "base" })),
  };
}

/** The organization's people as `org_inspect` answers them for any caller, an agent's key included. */
export async function describeOrgMembers(env: Env, origin: string, auth: AuthContext): Promise<OrgMemberList> {
  const { source, members } = await listOrgMembers(env, origin, auth.orgId, await viewerFromAuth(env, auth));
  return { count: members.length, source, members: members.map(({ userSub: _, ...member }) => member) };
}

/**
 * The people a page or agent may name, as `auth` sees them: those who have signed in to Flamingo, and,
 * where the sign-in provider lists members, still are one.
 */
export async function listPeople(env: Env, origin: string | undefined, auth: AuthContext): Promise<Person[]> {
  const [people, viewer] = await Promise.all([
    env.ORG_DO.getByName(doNames.org(auth.orgId)).people(),
    origin === undefined ? null : viewerFromAuth(env, auth),
  ]);
  const directory = viewer && origin !== undefined ? await listDirectory(env, origin, viewer) : [];
  if (directory.length === 0) return people;
  const active = new Set(directory.filter(({ status }) => status === "active").map(({ userId }) => userId));
  return people.filter(({ id }) => active.has(id) || id === auth.uid);
}

async function viewerFromAuth(env: Env, auth: AuthContext): Promise<MemberListViewer | null> {
  if (auth.principalType !== "user" || !auth.uid) return null;
  const [profile, bouncerOrgId] = await Promise.all([
    env.USER_DO.getByName(doNames.user(auth.uid)).getUser(),
    env.ORG_DO.getByName(doNames.org(auth.orgId)).getBouncerOrgId(),
  ]);
  if (!profile?.issuer || !profile.externalSub) return null;
  return {
    orgId: auth.orgId,
    userId: auth.uid,
    issuer: profile.issuer,
    roles: auth.member?.roles ?? [],
    bouncerSub: profile.externalSub,
    bouncerOrgId,
    temporary: auth.temporary ?? false,
  };
}

/** The sign-in provider's own list; empty when it has none, or does not answer. */
async function listDirectory(env: Env, origin: string, viewer: MemberListViewer): Promise<UnnamedMember[]> {
  if (!getSignInProvider(env).capabilities.manageOrgs) return [];
  const { members } = await listBouncerOrgMembers(env, origin, viewer);
  const identified = members.flatMap((member) => (member.user_sub ? [{ ...member, userSub: member.user_sub }] : []));
  return Promise.all(
    identified.map(async ({ userSub, roles, status }) => ({
      userId: await deriveUserId(viewer.issuer, userSub),
      userSub,
      roles,
      status,
    })),
  );
}

async function listSignedIn(env: Env, orgId: string): Promise<UnnamedMember[]> {
  const known = await env.ORG_DO.getByName(doNames.org(orgId)).listKnownMembers();
  return known.map(({ userId, roles }) => ({ userId, userSub: null, roles, status: "active" }));
}

async function withProfile(env: Env, member: UnnamedMember): Promise<ResolvedOrgMember> {
  const profile = await env.USER_DO.getByName(doNames.user(member.userId)).getUser().catch(() => null);
  return {
    ...member,
    userSub: member.userSub ?? profile?.externalSub ?? null,
    displayName: profile?.displayName ?? null,
    email: profile?.email ?? null,
  };
}
