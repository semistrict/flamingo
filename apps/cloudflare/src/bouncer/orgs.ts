import { BouncerError } from "@bouncer/client";
import { doNames, isValidSlug } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { deriveOrgId, deriveUserId } from "../identity-ids.ts";
import { clearOrgSlugCache, evictOrgSlugEdgeCache, primeOrgSlugCache } from "../sites/routing.ts";
import {
  actingFor,
  bouncerApi,
  errorMessage,
  getBouncerClient,
  getBouncerIssuerUrl,
  requireSessionOrg,
} from "./client.ts";
import { getCachedBouncerOrgSlug, invalidateBouncerOrgSlugCache, setCachedBouncerOrgSlug } from "./identity.ts";
import type {
  BouncerOrgCreateInput,
  BouncerOrgInvitationItem,
  BouncerOrgItem,
  BouncerOrgMemberItem,
  BouncerOrgUpdateInput,
  FlamingoSession,
  SuperadminBouncerOrgItem,
  SuperadminOrgMemberItem,
} from "./types.ts";

/* ----------------------------- Organizations ----------------------------- */

/**
 * Ask Bouncer (using Flamingo's own app token) whether a Bouncer org exists as a claimed/permanent org.
 * Bouncer omits unclaimed temporary orgs from `GET /api/v1/orgs/:orgId` (returning 404), so a 200 OK
 * means the org was claimed and must be promoted rather than purged on expiry.
 */
export async function checkBouncerOrgExists(
  env: Env,
  origin: string,
  bouncerOrgId: string,
): Promise<{ status: "exists"; name: string } | { status: "not_found" } | { status: "error" }> {
  try {
    const org = await getBouncerClient(env, origin).getOrg(bouncerOrgId);
    return { status: "exists", name: org.name };
  } catch (err) {
    if (err instanceof BouncerError && err.status === 404) {
      return { status: "not_found" };
    }
    return { status: "error" };
  }
}

function roleSlugs(
  membership: { role?: { slug?: string }; roles?: Array<{ slug: string }> } | null | undefined,
): string[] {
  return (
    membership?.roles?.map((r) => r.slug) ??
    (membership?.role?.slug ? [membership.role.slug] : ["member"])
  );
}

/** Point the slug's own lookup object at `orgId`, and free the slugs the organization had before. */
async function mirrorOrgSlugLookup(
  env: Env,
  orgId: string,
  slug: string | null,
  previousSlugs: Iterable<string>,
): Promise<void> {
  const lookup = (name: string) => env.USER_DO.getByName(doNames.orgSlug(name));
  await Promise.all([
    ...(slug ? [lookup(slug).followOrgSlug(orgId)] : []),
    ...[...previousSlugs].filter((previous) => previous !== slug).map((previous) => lookup(previous).releaseOrgSlug(orgId)),
  ]).catch((err: unknown) => console.error("[bouncer] failed to mirror org slug lookup:", err));
}

async function mirrorOrgSlugToFlamingo(
  env: Env,
  bouncerOrg: { id: string; slug: string },
  opts?: { clearRoutingCache?: boolean; extraEvictSlugs?: Array<string | null | undefined> },
): Promise<string> {
  const issuer = getBouncerIssuerUrl(env);
  const flamingoOrgId = await deriveOrgId(issuer, `org|${bouncerOrg.id}`);
  const normalizedSlug =
    typeof bouncerOrg.slug === "string" && isValidSlug(bouncerOrg.slug.trim().toLowerCase())
      ? bouncerOrg.slug.trim().toLowerCase()
      : null;

  const orgStub = env.ORG_DO.getByName(doNames.org(flamingoOrgId));
  const previousCachedSlug = opts?.clearRoutingCache ? getCachedBouncerOrgSlug(issuer, bouncerOrg.id) : null;
  let previousDoSlug: string | null = null;
  if (opts?.clearRoutingCache && typeof orgStub.getOrgSlug === "function") {
    try {
      previousDoSlug = await orgStub.getOrgSlug();
    } catch {
      previousDoSlug = null;
    }
  }

  setCachedBouncerOrgSlug(issuer, bouncerOrg.id, normalizedSlug);
  const slugsToEvict = new Set<string>();
  if (opts?.clearRoutingCache) {
    clearOrgSlugCache();
    for (const candidate of [previousCachedSlug, previousDoSlug, normalizedSlug, ...(opts.extraEvictSlugs ?? [])]) {
      const clean = typeof candidate === "string" ? candidate.trim().toLowerCase() : "";
      if (clean && isValidSlug(clean)) slugsToEvict.add(clean);
    }
    if (slugsToEvict.size > 0) {
      await Promise.all([...slugsToEvict].map((slug) => evictOrgSlugEdgeCache(env, slug)));
    }
  }
  await mirrorOrgSlugLookup(env, flamingoOrgId, normalizedSlug, slugsToEvict);
  if (normalizedSlug) {
    primeOrgSlugCache(env, normalizedSlug, flamingoOrgId);
    try {
      await orgStub.setOrgSlug(normalizedSlug, {
        onlyIfMissing: false,
      });
    } catch (err) {
      console.error("[bouncer] failed to mirror org slug to OrgDO:", err);
    }
  }
  return flamingoOrgId;
}

/** Create a Bouncer organization; the signed-in user becomes its admin. */
export async function createBouncerOrg(
  env: Env,
  origin: string,
  session: FlamingoSession,
  input: string | BouncerOrgCreateInput,
): Promise<{
  id: string;
  name: string;
  slug: string;
  domains: string[];
  auto_join_domains: boolean;
  auto_domain_org: boolean;
}> {
  const params = typeof input === "string" ? { name: input } : input;
  const created = await bouncerApi(getBouncerClient(env, origin).createOrg(params, actingFor(session)));
  await mirrorOrgSlugToFlamingo(env, created);
  return {
    id: created.id,
    name: created.name,
    slug: created.slug,
    domains: created.domains ?? [],
    auto_join_domains: Boolean(created.auto_join_domains),
    auto_domain_org: Boolean(created.auto_domain_org),
  };
}

/** Update a Bouncer organization acting for the signed-in user (domains/auto_join_domains require superadmin). */
export async function updateBouncerOrg(
  env: Env,
  origin: string,
  session: FlamingoSession,
  orgId: string,
  patch: BouncerOrgUpdateInput,
): Promise<{
  id: string;
  name: string;
  slug: string;
  domains: string[];
  auto_join_domains: boolean;
  auto_domain_org: boolean;
}> {
  const updated = await bouncerApi(getBouncerClient(env, origin).updateOrg(orgId, patch, actingFor(session)));
  await mirrorOrgSlugToFlamingo(env, updated, {
    clearRoutingCache: patch.slug !== undefined,
    extraEvictSlugs: [
      patch.slug,
      session.bouncerOrgId === orgId ? session.orgSlug : null,
    ],
  });
  return {
    id: updated.id,
    name: updated.name,
    slug: updated.slug,
    domains: updated.domains ?? [],
    auto_join_domains: Boolean(updated.auto_join_domains),
    auto_domain_org: Boolean(updated.auto_domain_org),
  };
}

/** Superadmin only: list every Bouncer organization in Flamingo (as the app itself). */
export async function listAllBouncerOrgs(
  env: Env,
  origin: string,
): Promise<SuperadminBouncerOrgItem[]> {
  const issuer = getBouncerIssuerUrl(env);
  const entries = await bouncerApi(getBouncerClient(env, origin).listOrgs());
  return Promise.all(
    entries.map(async ({ organization }) => ({
      id: organization.id,
      flamingoOrgId: await deriveOrgId(issuer, `org|${organization.id}`),
      name: organization.name,
      slug: organization.slug,
      domains: organization.domains ?? [],
      auto_join_domains: Boolean(organization.auto_join_domains),
      auto_domain_org: Boolean(organization.auto_domain_org),
    })),
  );
}

/** Superadmin only: create a Bouncer organization as the app itself (no user membership required). */
export async function createBouncerOrgAsApp(
  env: Env,
  origin: string,
  input: BouncerOrgCreateInput,
): Promise<SuperadminBouncerOrgItem> {
  const created = await bouncerApi(getBouncerClient(env, origin).createOrg(input));
  const flamingoOrgId = await mirrorOrgSlugToFlamingo(env, created);
  return {
    id: created.id,
    flamingoOrgId,
    name: created.name,
    slug: created.slug,
    domains: created.domains ?? [],
    auto_join_domains: Boolean(created.auto_join_domains),
    auto_domain_org: Boolean(created.auto_domain_org),
  };
}

/** Superadmin only: update any Bouncer organization as the app itself (name, slug, domains, auto_join_domains). */
export async function updateBouncerOrgAsApp(
  env: Env,
  origin: string,
  orgId: string,
  patch: BouncerOrgUpdateInput,
): Promise<SuperadminBouncerOrgItem> {
  const updated = await bouncerApi(getBouncerClient(env, origin).updateOrg(orgId, patch));
  const flamingoOrgId = await mirrorOrgSlugToFlamingo(env, updated, {
    clearRoutingCache: patch.slug !== undefined,
    extraEvictSlugs: [patch.slug],
  });
  return {
    id: updated.id,
    flamingoOrgId,
    name: updated.name,
    slug: updated.slug,
    domains: updated.domains ?? [],
    auto_join_domains: Boolean(updated.auto_join_domains),
    auto_domain_org: Boolean(updated.auto_domain_org),
  };
}

/** Superadmin only: delete a Bouncer organization as the app itself. */
export async function deleteBouncerOrgAsApp(
  env: Env,
  origin: string,
  orgId: string,
): Promise<{ deleted: true; id: string }> {
  await bouncerApi(getBouncerClient(env, origin).deleteOrg(orgId));
  const issuer = getBouncerIssuerUrl(env);
  const previousCachedSlug = getCachedBouncerOrgSlug(issuer, orgId);
  invalidateBouncerOrgSlugCache(issuer, orgId);
  clearOrgSlugCache();
  const flamingoOrgId = await deriveOrgId(issuer, `org|${orgId}`);
  let previousDoSlug: string | null = null;
  try {
    const orgStub = env.ORG_DO.getByName(doNames.org(flamingoOrgId));
    if (typeof orgStub.getOrgSlug === "function") {
      try {
        previousDoSlug = await orgStub.getOrgSlug();
      } catch {
        previousDoSlug = null;
      }
    }
    await orgStub.setOrgSlug(null, {
      onlyIfMissing: false,
    });
  } catch (err) {
    console.error("[bouncer] failed to clear deleted org slug in OrgDO:", err);
  }
  const slugsToEvict = new Set<string>();
  for (const candidate of [previousCachedSlug, previousDoSlug]) {
    const clean = typeof candidate === "string" ? candidate.trim().toLowerCase() : "";
    if (clean && isValidSlug(clean)) slugsToEvict.add(clean);
  }
  if (slugsToEvict.size > 0) {
    await Promise.all([...slugsToEvict].map((slug) => evictOrgSlugEdgeCache(env, slug)));
  }
  await mirrorOrgSlugLookup(env, flamingoOrgId, null, slugsToEvict);
  return { deleted: true, id: orgId };
}

/** Invite a coworker by email to the session's organization. */
export async function createBouncerOrgInvitation(
  env: Env,
  origin: string,
  session: FlamingoSession,
  input: { email: string; role: string },
): Promise<BouncerOrgInvitationItem> {
  return bouncerApi(
    getBouncerClient(env, origin).createOrgInvitation(
      requireSessionOrg(session),
      { email: input.email, role_slugs: [input.role], send_email: true },
      actingFor(session),
    ),
  );
}

/** Revoke a pending invitation to the session's organization. */
export async function revokeBouncerOrgInvitation(
  env: Env,
  origin: string,
  session: FlamingoSession,
  invitationId: string,
): Promise<{ revoked: true; id: string }> {
  return bouncerApi(
    getBouncerClient(env, origin).revokeOrgInvitation(
      requireSessionOrg(session),
      invitationId,
      actingFor(session),
    ),
  );
}

export async function listBouncerOrgs(
  env: Env,
  origin: string,
  session: FlamingoSession,
): Promise<{ orgs: BouncerOrgItem[]; error?: string }> {
  try {
    const client = getBouncerClient(env, origin);
    const entries = await client.listOrgs(actingFor(session));
    return {
      orgs: entries.map(({ organization, membership }) => ({
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        domains: organization.domains ?? [],
        auto_join_domains: Boolean(organization.auto_join_domains),
        auto_domain_org: Boolean(organization.auto_domain_org),
        roles: roleSlugs(membership),
        status: membership?.status ?? "active",
      })),
    };
  } catch (err) {
    return { orgs: [], error: errorMessage(err, "Unable to load Bouncer organizations.") };
  }
}

export async function listBouncerOrgMembers(
  env: Env,
  origin: string,
  session: Pick<FlamingoSession, "bouncerOrgId" | "temporary" | "bouncerSub">,
): Promise<{ members: BouncerOrgMemberItem[]; error?: string }> {
  if (!session.bouncerOrgId) return { members: [] };
  try {
    const client = getBouncerClient(env, origin);
    const members = await client.listOrgMembers(session.bouncerOrgId, actingFor(session));
    return {
      members: members.map((m) => {
        const roles = roleSlugs(m);
        return {
          id: m.id,
          user_sub: m.user_sub,
          status: m.status,
          role: m.role?.slug ?? roles[0]!,
          roles,
          created_at: m.created_at,
        };
      }),
    };
  } catch (err) {
    return { members: [], error: errorMessage(err, "Unable to load organization members.") };
  }
}

export async function listBouncerOrgInvitations(
  env: Env,
  origin: string,
  session: FlamingoSession,
): Promise<{ invitations: BouncerOrgInvitationItem[]; error?: string }> {
  if (!session.bouncerOrgId) return { invitations: [] };
  try {
    const client = getBouncerClient(env, origin);
    return { invitations: await client.listOrgInvitations(session.bouncerOrgId, actingFor(session)) };
  } catch (err) {
    return {
      invitations: [],
      error: errorMessage(err, "Unable to load organization invitations."),
    };
  }
}

/** Superadmin only: list every member of any Bouncer org (as app), enriched with Flamingo UserDO display names. */
export async function listBouncerOrgMembersAsApp(
  env: Env,
  origin: string,
  bouncerOrgId: string,
): Promise<{ orgId: string; flamingoOrgId: string; members: SuperadminOrgMemberItem[] }> {
  const issuer = getBouncerIssuerUrl(env);
  const [flamingoOrgId, rawMembers] = await Promise.all([
    deriveOrgId(issuer, `org|${bouncerOrgId}`),
    bouncerApi(getBouncerClient(env, origin).listOrgMembers(bouncerOrgId)),
  ]);
  const members = await Promise.all(
    rawMembers.map(async (m): Promise<SuperadminOrgMemberItem> => {
      const roles = roleSlugs(m);
      let flamingoUserId: string | null = null;
      let displayName: string | null = null;
      if (m.user_sub) {
        flamingoUserId = await deriveUserId(issuer, m.user_sub);
        const profile = await env.USER_DO.getByName(doNames.user(flamingoUserId)).getUser();
        displayName = profile?.displayName ?? null;
      }
      return {
        id: m.id,
        user_sub: m.user_sub,
        flamingoUserId,
        displayName,
        status: m.status,
        role: m.role?.slug ?? roles[0]!,
        roles,
        created_at: m.created_at,
      };
    }),
  );
  return { orgId: bouncerOrgId, flamingoOrgId, members };
}
