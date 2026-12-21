import {
  doNames,
  FlamingoError,
  toFlamingoError,
  type AuthContext,
  type MemberContext,
  type MemberTeamSummary,
} from "@flamingo/protocol";
import { isDatabaseOwner } from "@flamingo/core";
import type { Env } from "../../env.ts";
import { assertGuestGrant, refreshedMember } from "../../auth.ts";
import type { FreshMemberResult } from "./types.ts";

/** Which principal's MemberDO must be checked when refreshing live membership/grants. */
export function memberLookupUid(raw: AuthContext): string | null {
  if (raw.roleSimulation) {
    if (raw.roleSimulation.authorizedByPrincipalType === "service") return null;
    return raw.roleSimulation.authorizedByUid || null;
  }
  if (raw.principalType === "service" || !raw.uid) return null;
  return raw.uid;
}

/** Batch-fetch latest MemberDO states and OrgDO teams in parallel, isolating per-lookup failures. */
export async function fetchMembersByUid(
  env: Pick<Env, "MEMBER_DO" | "ORG_DO">,
  lookups: ReadonlyMap<string, { orgId: string; uid: string }>,
): Promise<Map<string, MemberContext | null>> {
  const memberByUid = new Map<string, MemberContext | null>();
  if (lookups.size === 0) return memberByUid;

  const entries = [...lookups.values()];
  const uidsByOrg = new Map<string, string[]>();
  for (const { orgId, uid } of entries) {
    let uids = uidsByOrg.get(orgId);
    if (!uids) {
      uids = [];
      uidsByOrg.set(orgId, uids);
    }
    uids.push(uid);
  }
  const orgEntries = [...uidsByOrg.entries()];

  const [memberResults, teamResults] = await Promise.all([
    Promise.allSettled(
      entries.map(async ({ orgId, uid }) =>
        env.MEMBER_DO.getByName(doNames.member(orgId, uid)).getMemberContext(),
      ),
    ),
    Promise.allSettled(
      orgEntries.map(async ([orgId, uids]) =>
        env.ORG_DO.getByName(doNames.org(orgId)).memberTeamsBatch(uids),
      ),
    ),
  ]);

  const teamsByOrg = new Map<string, Record<string, MemberTeamSummary[]>>();
  for (let i = 0; i < orgEntries.length; i++) {
    const [orgId] = orgEntries[i]!;
    const res = teamResults[i]!;
    if (res.status === "fulfilled") {
      teamsByOrg.set(orgId, res.value);
    } else {
      console.error(
        `[live-query] OrgDO.memberTeamsBatch failed for org ${orgId}; skipping affected sockets for this wave`,
        res.reason,
      );
    }
  }

  for (let i = 0; i < entries.length; i++) {
    const { orgId, uid } = entries[i]!;
    const memberRes = memberResults[i]!;
    if (memberRes.status === "rejected") {
      console.error(
        `[live-query] MemberDO.getMemberContext failed for ${orgId}:${uid}; skipping socket for this wave`,
        memberRes.reason,
      );
      continue;
    }
    const orgTeams = teamsByOrg.get(orgId);
    if (!orgTeams) continue;
    const member = memberRes.value;
    const teams = Object.hasOwn(orgTeams, uid) ? orgTeams[uid]! : [];
    memberByUid.set(uid, member ? { ...member, teams } : null);
  }

  return memberByUid;
}

/** Reconcile a socket's stored caller against its latest MemberDO roles and database grants. */
export function applyFreshMember(
  raw: AuthContext,
  freshMember: MemberContext | null,
  databaseId: string,
  rolesForAuth: (auth: AuthContext) => string[],
): FreshMemberResult {
  if (raw.roleSimulation) {
    const actorUid = raw.roleSimulation.authorizedByUid;
    if (!actorUid) {
      return {
        ok: false,
        error: new FlamingoError("FORBIDDEN_SCOPE", "Invalid role simulation token."),
      };
    }
    const actorType = raw.roleSimulation.authorizedByPrincipalType ?? "user";
    if (actorType !== "service") {
      if (!freshMember) {
        return {
          ok: false,
          error: new FlamingoError("FORBIDDEN_SCOPE", "You are no longer a member of this organization."),
        };
      }
      if (!freshMember.dbGrants.includes("*") && !freshMember.dbGrants.includes(databaseId)) {
        return {
          ok: false,
          error: new FlamingoError(
            "FORBIDDEN_SCOPE",
            `Principal '${actorUid}' lacks access grant for database '${databaseId}'.`,
            { details: { databaseId } },
          ),
        };
      }
      const actorIsGuest = Boolean(freshMember.isGuest) || freshMember.roles.includes("guest");
      const actorAuthBase: AuthContext = {
        orgId: raw.orgId,
        principalType: actorType,
        uid: actorUid,
        issuer: raw.issuer,
        isGuest: actorIsGuest,
        member: {
          id: freshMember.id,
          roles: [...freshMember.roles],
          dbGrants: [...freshMember.dbGrants],
          teams: freshMember.teams,
          isGuest: actorIsGuest,
        },
        teams: freshMember.teams,
        dbRoles: [],
        agent: null,
        session: null,
        claims: {},
        scopes: raw.scopes,
        temporary: raw.temporary,
      };
      const actorAuth: AuthContext = {
        ...actorAuthBase,
        dbRoles: rolesForAuth(actorAuthBase),
      };
      if (actorIsGuest) {
        try {
          assertGuestGrant(freshMember, actorAuth.dbRoles, databaseId);
        } catch (error) {
          return { ok: false, error: toFlamingoError(error) };
        }
      }
      if (!isDatabaseOwner(actorAuth)) {
        return {
          ok: false,
          error: new FlamingoError(
            "FORBIDDEN_SCOPE",
            "Role simulation requires the 'owner' role on this database.",
            { details: { databaseId, requiredRole: "owner" } },
          ),
        };
      }
    }
    return { ok: true, auth: raw, changed: false };
  }
  if (raw.principalType === "service" || !raw.uid) {
    return { ok: true, auth: raw, changed: false };
  }
  if (!freshMember) {
    return {
      ok: false,
      error: new FlamingoError("FORBIDDEN_SCOPE", "You are no longer a member of this organization."),
    };
  }
  if (!freshMember.dbGrants.includes("*") && !freshMember.dbGrants.includes(databaseId)) {
    return {
      ok: false,
      error: new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Principal '${raw.uid}' lacks access grant for database '${databaseId}'.`,
        { details: { databaseId } },
      ),
    };
  }
  let fresh: ReturnType<typeof refreshedMember>;
  try {
    fresh = refreshedMember(raw, freshMember);
  } catch (error) {
    return { ok: false, error: toFlamingoError(error) };
  }
  const { teams, isGuest } = fresh;
  if (isGuest) {
    try {
      assertGuestGrant(freshMember, rolesForAuth({ ...raw, ...fresh }), databaseId);
    } catch (error) {
      return { ok: false, error: toFlamingoError(error) };
    }
  }
  const prevRoles = raw.member?.roles ?? [];
  const prevGrants = raw.member?.dbGrants ?? [];
  const changed =
    !raw.member ||
    raw.member.id !== freshMember.id ||
    raw.isGuest !== isGuest ||
    JSON.stringify(raw.teams) !== JSON.stringify(teams) ||
    prevRoles.length !== freshMember.roles.length ||
    prevGrants.length !== freshMember.dbGrants.length ||
    prevRoles.some((r, i) => r !== freshMember.roles[i]) ||
    prevGrants.some((g, i) => g !== freshMember.dbGrants[i]);
  if (!changed) {
    return { ok: true, auth: raw, changed: false };
  }
  return {
    ok: true,
    auth: {
      ...raw,
      ...fresh,
    },
    changed: true,
  };
}
