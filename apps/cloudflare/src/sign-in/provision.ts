import {
  appendSlugSuffix,
  doNames,
  isValidSlug,
  slugifyName,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { resolveAppOrigin } from "../bouncer/client.ts";
import type { FlamingoSession } from "../bouncer/types.ts";
import { evictOrgSlugEdgeCache, primeOrgSlugCache } from "../sites/routing.ts";
import { provisionMember } from "./provision-member.ts";

function normalizeSlug(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return isValidSlug(trimmed) ? trimmed : null;
}

/**
 * Claim a unique org slug in the deterministic `slug:<slug>` DO instance for `orgId`.
 * Idempotent if `orgId` already owns the candidate slug; disambiguates collisions with `-2`, `-3`, ...
 */
export async function claimUniqueOrgSlug(
  env: Env,
  orgId: string,
  baseSlug: string,
): Promise<string | null> {
  const normalized = normalizeSlug(baseSlug);
  if (!normalized) return null;

  if (await env.USER_DO.getByName(doNames.orgSlug(normalized)).claimOrgSlug(orgId)) {
    return normalized;
  }

  for (let i = 2; i <= 10; i++) {
    const candidate = appendSlugSuffix(normalized, i);
    if (isValidSlug(candidate) && (await env.USER_DO.getByName(doNames.orgSlug(candidate)).claimOrgSlug(orgId))) {
      return candidate;
    }
  }

  const fallback = appendSlugSuffix(normalized, orgId.slice(-6).toLowerCase());
  if (isValidSlug(fallback) && (await env.USER_DO.getByName(doNames.orgSlug(fallback)).claimOrgSlug(orgId))) {
    return fallback;
  }
  return null;
}

/**
 * Provision or update `OrgDO`, `UserDO`, `MemberDO`, and deterministic `slug:<orgSlug>` lookup
 * for a generic OIDC identity.
 *
 * Important invariants:
 * - Never overwrites an existing `UserDO.displayName` or `email` when the current token omits them
 *   (e.g. an `/mcp` access token that carries no `name` claim after a browser sign-in stored one).
 * - Never overwrites an existing `OrgDO.name` with a fallback placeholder when an access token
 *   carries no `orgName`; updates `OrgDO.name` when a real `orgName` is supplied.
 * - Claims an org URL slug from `orgSlug` or `orgName` so `/s/<org>/<app>` works without Bouncer.
 */
export async function provisionOidcIdentity(
  env: Env,
  identity: FlamingoSession,
  opts?: { appOrigin?: string; email?: string | null },
): Promise<void> {
  const { orgId, userId, name, orgName } = identity;
  const orgSlug = normalizeSlug(identity.orgSlug);
  const email = opts?.email?.trim() || null;
  await provisionMember(
    env,
    { orgId, principalId: userId, principalType: "user", roles: identity.roles },
    { name, email, orgName, orgSlug },
    async () => {
      const userStub = env.USER_DO.getByName(doNames.user(userId));
      await Promise.all([
        provisionOidcOrg(env, identity, orgSlug, opts?.appOrigin),
        userStub.upsertUser({
          userId,
          issuer: identity.issuer,
          externalSub: identity.bouncerSub,
          ...(name !== null ? { displayName: name } : {}),
          ...(email !== null ? { email } : {}),
        }),
        userStub.linkOrg(orgId),
      ]);
      return true;
    },
  );
}

/** Create or rename the organization's `OrgDO`, and claim its URL slug. */
async function provisionOidcOrg(
  env: Env,
  identity: FlamingoSession,
  explicitOrgSlug: string | null,
  appOrigin: string | undefined,
): Promise<void> {
  const resolvedOrigin = appOrigin
    ? resolveAppOrigin(env, appOrigin)
    : env.PUBLIC_ORIGIN?.trim().replace(/\/+$/, "") || null;
  const orgStub = env.ORG_DO.getByName(doNames.org(identity.orgId));

  const initResult = await orgStub.initOrg({
    orgId: identity.orgId,
    name: identity.orgName ?? (identity.name ? `${identity.name}'s Workspace` : "Workspace"),
    opsLimit: 250_000,
    appOrigin: resolvedOrigin,
    ...(identity.orgName ? { followName: true } : {}),
  });

  // Resolve and claim an org slug whenever we have an explicit orgSlug or a real orgName.
  let finalOrgSlug: string | null = initResult.slug ?? null;
  const desiredBase = explicitOrgSlug ?? (!finalOrgSlug && identity.orgName ? slugifyName(identity.orgName, "org") : null);
  if (desiredBase && desiredBase !== finalOrgSlug) {
    const claimed = await claimUniqueOrgSlug(env, identity.orgId, desiredBase);
    if (claimed) {
      const previousSlug = finalOrgSlug;
      const setRes = await orgStub.setOrgSlug(claimed, { onlyIfMissing: !explicitOrgSlug });
      finalOrgSlug = setRes.orgSlug ?? claimed;
      if (previousSlug && previousSlug !== finalOrgSlug) {
        await env.USER_DO.getByName(doNames.orgSlug(previousSlug)).releaseOrgSlug(identity.orgId).catch(() => {});
        await evictOrgSlugEdgeCache(env, previousSlug);
      }
      if (finalOrgSlug === claimed) {
        await evictOrgSlugEdgeCache(env, finalOrgSlug);
        primeOrgSlugCache(env, finalOrgSlug, identity.orgId);
      } else {
        // Org already kept another slug (onlyIfMissing race): release the unused claim and
        // only prime finalOrgSlug if this org demonstrably owns it.
        await env.USER_DO.getByName(doNames.orgSlug(claimed)).releaseOrgSlug(identity.orgId).catch(() => {});
        if (finalOrgSlug) {
          const ownsFinal = await env.USER_DO.getByName(doNames.orgSlug(finalOrgSlug))
            .claimOrgSlug(identity.orgId)
            .catch(() => false);
          if (ownsFinal) {
            primeOrgSlugCache(env, finalOrgSlug, identity.orgId);
          }
        }
      }
    }
  } else if (finalOrgSlug) {
    // Ensure the lookup DO is populated for pre-existing orgs that already had an org_slug;
    // only prime the routing cache if the claim succeeded for this org.
    const ownsSlug = await env.USER_DO.getByName(doNames.orgSlug(finalOrgSlug))
      .claimOrgSlug(identity.orgId)
      .catch(() => false);
    if (ownsSlug) {
      primeOrgSlugCache(env, finalOrgSlug, identity.orgId);
    }
  }
}
