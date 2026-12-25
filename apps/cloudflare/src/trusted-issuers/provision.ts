import { doNames } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import type { VouchedMember } from "./assertion.ts";

/** As generous as for any other permanent organization. */
const OPS_LIMIT = 250_000;

/**
 * Bring Flamingo's records of a vouched-for member, and of their organization, up to date with what
 * their issuer says: made on first use, followed after that. Never cached: a role taken away must
 * go at once, whatever another isolate saw before.
 */
export async function provisionMember(env: Env, member: VouchedMember, appOrigin: string): Promise<void> {
  const { orgId, userId } = member;
  const user = env.USER_DO.getByName(doNames.user(userId));
  const org = env.ORG_DO.getByName(doNames.org(orgId));
  await Promise.all([
    env.MEMBER_DO.getByName(doNames.member(orgId, userId)).followIssuer({
      orgId,
      principalId: userId,
      roles: member.roles,
      assertedAt: member.assertedAt,
    }),
    org.initOrg({
      orgId,
      name: member.orgName ?? "Workspace",
      followName: member.orgName !== null,
      opsLimit: OPS_LIMIT,
      appOrigin,
    }),
    // Only for the list of members: no reason to turn anyone away.
    org.recordMember({ userId, roles: member.roles, name: member.name }).catch(() => {}),
    user.upsertUser({
      userId,
      issuer: member.issuer,
      externalSub: member.subject,
      ...(member.name ? { displayName: member.name } : {}),
    }),
    user.linkOrg(orgId),
  ]);
}
