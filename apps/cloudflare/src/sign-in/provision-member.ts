import { doNames, type PrincipalType } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { holdsFacts, mergeFacts, type IdentityFacts } from "./identity-facts.ts";

export interface ProvisionedMember {
  orgId: string;
  principalId: string;
  principalType: PrincipalType;
  roles: string[];
  siteGrants?: string[];
}

/** What this isolate knows the `MemberDO`s to hold, so that most requests ask nothing. */
const knownFacts = new Map<string, IdentityFacts>();
const MAX_KNOWN_MEMBERS = 10_000;

/** Forget what this isolate knows, as a new one does (for tests). */
export function clearProvisionedMembers(): void {
  knownFacts.clear();
}

/** Whether it worked: no reason to turn anyone away, and an object on the code before a deploy cannot. */
async function listInOrg(env: Env, { orgId, principalId, roles }: ProvisionedMember, name: string | null): Promise<boolean> {
  try {
    await env.ORG_DO.getByName(doNames.org(orgId)).recordMember({ userId: principalId, roles, name });
    return true;
  } catch {
    return false;
  }
}

/**
 * Write down a verified identity the first time it is seen, and again whenever it says something new.
 *
 * Every request passes here, mostly in an isolate that has not seen the member yet, so what was
 * provisioned is recorded in the `MemberDO`: a new isolate spends one read on a known member, not
 * the writes and the identity provider's API calls again.
 *
 * `provisionRest` writes everything but the member (organization, user), which goes last with the
 * record, so that whatever fails is tried again by the next request. It returns whether it is done:
 * `false` when something optional is still missing, which later isolates then retry.
 */
export async function provisionMember(
  env: Env,
  member: ProvisionedMember,
  stated: IdentityFacts,
  provisionRest: () => Promise<boolean>,
): Promise<void> {
  // People are listed in their organization too. Saying so here also lists, on their next request, the
  // members written down before there was such a list.
  const listed = member.principalType === "user";
  const facts: IdentityFacts = { ...stated, roles: member.roles, ...(listed ? { listed } : {}) };
  const name = doNames.member(member.orgId, member.principalId);
  if (holdsFacts(knownFacts.get(name), facts)) return;

  const stub = env.MEMBER_DO.getByName(name);
  // Provisioning again is always safe, so an unreadable record is as good as none. An object still on
  // the code before a deploy, for one, has no such method.
  if (!(await stub.holdsIdentityFacts(facts).catch(() => false))) {
    const [complete, inOrgList] = await Promise.all([provisionRest(), listed ? listInOrg(env, member, typeof stated.name === "string" ? stated.name : null) : true]);
    await stub.upsertMember({ ...member, ...(complete && inOrgList ? { identityFacts: facts } : {}) });
  }
  if (knownFacts.size >= MAX_KNOWN_MEMBERS) knownFacts.clear();
  knownFacts.set(name, mergeFacts(knownFacts.get(name), facts));
}
