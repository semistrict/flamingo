import { BouncerError } from "@bouncer/client";
import { doNames, FlamingoError, type AuthContext } from "@flamingo/protocol";
import { getBouncerClient } from "../bouncer.ts";
import type { EmbedMembership } from "../dos/member-embed-grants.ts";
import type { Env } from "../env.ts";

/**
 * Organization members are managed in Bouncer, and a browser session learns of a change when it
 * refreshes with Bouncer. An embed grant has no such session, so Flamingo asks Bouncer itself, as
 * the app, once what it last heard is no longer fresh.
 */
const FRESH_MS = 5 * 60 * 1000;
/** Someone removed is asked about more often, so that being added back takes effect soon. */
const INACTIVE_FRESH_MS = 60 * 1000;
/** While Bouncer cannot be reached, the last confirmed membership holds this long. */
const GRACE_MS = 60 * 60 * 1000;
/** How long to leave Bouncer alone after it could not answer. */
const UNREACHABLE_MS = 15 * 1000;

type Answer = "member" | "removed" | "unknown";

let unreachableUntil = 0;

/**
 * Require the holder of an embed grant to still be an active member of their organization, and say
 * whether Bouncer was asked (so what is stored about them may have changed). Personal and temporary
 * workspaces have nobody to remove them.
 */
export async function assertStillMember(
  env: Env,
  auth: AuthContext,
  known: EmbedMembership,
  appOrigin: string,
): Promise<{ refreshed: boolean }> {
  const bouncerOrgId = auth.claims.org_id;
  const sub = auth.claims.sub;
  if (typeof bouncerOrgId !== "string" || typeof sub !== "string" || auth.temporary || !env.BOUNCER_ORIGIN_SEED) {
    return { refreshed: false };
  }
  const age = Date.now() - known.checkedAt;
  let active = known.active;
  const refreshed = age >= (known.active ? FRESH_MS : INACTIVE_FRESH_MS);
  if (refreshed) {
    const answer = await askBouncer(env, auth, { origin: appOrigin, orgId: bouncerOrgId, sub });
    if (answer === "unknown" && active && age >= GRACE_MS) {
      throw new FlamingoError("UPSTREAM_UNAVAILABLE", "Your organization membership could not be confirmed.", {
        hint: "Try again in a moment.",
      });
    }
    if (answer !== "unknown") active = answer === "member";
  }
  if (!active) throw new FlamingoError("FORBIDDEN_SCOPE", "You are no longer a member of this organization.");
  return { refreshed };
}

async function askBouncer(
  env: Env,
  auth: AuthContext,
  who: { origin: string; orgId: string; sub: string },
): Promise<Answer> {
  if (Date.now() < unreachableUntil) return "unknown";
  const memberStub = env.MEMBER_DO.getByName(doNames.member(auth.orgId, auth.uid!));
  try {
    const listed = await getBouncerClient(env, who.origin).listOrgMembers(who.orgId);
    const membership = listed.find((m) => m.user_sub === who.sub && m.status === "active");
    // Roles changed in Bouncer take effect here too, as they do when a browser session refreshes.
    const roles = membership?.roles?.map((role) => role.slug);
    await Promise.all([
      memberStub.recordEmbedMembership(Boolean(membership)),
      ...(roles ? [syncRoles(memberStub, auth, [...new Set(["member", ...roles])])] : []),
    ]);
    return membership ? "member" : "removed";
  } catch (err) {
    if (err instanceof BouncerError && err.status === 404) {
      // The organization itself is gone.
      await memberStub.recordEmbedMembership(false);
      return "removed";
    }
    unreachableUntil = Date.now() + UNREACHABLE_MS;
    console.error("[embed] could not confirm a membership with Bouncer:", err);
    return "unknown";
  }
}

async function syncRoles(
  memberStub: ReturnType<Env["MEMBER_DO"]["getByName"]>,
  auth: AuthContext,
  roles: string[],
): Promise<void> {
  const current = await memberStub.getMember();
  if (!current || [...current.roles].sort().join() === [...roles].sort().join()) return;
  await memberStub.upsertMember({ orgId: auth.orgId, principalId: auth.uid!, principalType: "user", roles });
}
