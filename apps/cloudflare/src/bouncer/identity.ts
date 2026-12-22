import {
  claimsToUser,
  type BouncerAccessTokenClaims,
  type BouncerUser,
} from "@bouncer/client";
import {
  doNames,
  FLAMINGO_ADMIN_SCOPES,
  FLAMINGO_MCP_SCOPES,
  isValidSlug,
  normalizeScopes,
} from "@flamingo/protocol";
import { sha256Hex } from "@flamingo/core";
import type { Env } from "../env.ts";
import { getBouncerClient, isBouncerConfigured, resolveAppOrigin } from "./client.ts";
import type { BouncerClaims, FlamingoImpersonation, FlamingoSession } from "./types.ts";

/* ----------------------------- Identity and provisioning ----------------------------- */

const KNOWN_SCOPE_SET = new Set<string>([...FLAMINGO_MCP_SCOPES, ...FLAMINGO_ADMIN_SCOPES]);

function resolveMcpScopesFromBouncerClaims(
  claims: BouncerAccessTokenClaims,
  actorType: "user" | "agent",
): string[] {
  const user = claimsToUser(claims);
  const scopeTokens =
    typeof claims.scope === "string" ? claims.scope.split(/\s+/).filter(Boolean) : [];
  // Clients registered with Bouncer before a scope rename still request its earlier name.
  const combined = normalizeScopes([...scopeTokens, ...user.permissions]);
  // Connection administration requires an explicit user OAuth scope. Role permissions,
  // default scopes, wildcard keys and agent credentials do not opt a user in.
  const manage = actorType === "user" && scopeTokens.includes("connections:manage");
  if (combined.includes("*")) return manage ? ["*", "connections:manage"] : ["*"];

  const flamingoScopes = combined.filter((s) => KNOWN_SCOPE_SET.has(s));
  if (manage) flamingoScopes.push("connections:manage");
  if (flamingoScopes.length > 0) return flamingoScopes;

  // Interactive MCP clients (e.g. Claude Code) often request only `openid offline_access` by default;
  // for authenticated human users in their own/chosen org, grant standard workspace MCP scopes
  // (plus `org:manage` only when they hold the org `admin` role or use their personal workspace).
  if (actorType === "user") {
    const isOrgAdmin = !user.orgId || user.roles.includes("admin");
    return isOrgAdmin ? [...FLAMINGO_MCP_SCOPES, ...FLAMINGO_ADMIN_SCOPES] : [...FLAMINGO_MCP_SCOPES];
  }
  return ["org:read", "data:read"];
}

/**
 * The Flamingo org for a Bouncer workspace (`org|<id>`, `personal|<sub>` or `agent|<sub>`).
 * The `tnt_` prefix dates from when organizations were called tenants; it stays because the
 * id names the org's stored data, so a new prefix would start every organization over empty.
 */
export async function deriveUserId(issuer: string, bouncerSub: string): Promise<string> {
  return `usr_${(await sha256Hex(`${issuer}|${bouncerSub}`)).slice(0, 24)}`;
}

export async function deriveOrgId(issuer: string, workspace: string): Promise<string> {
  return `tnt_${(await sha256Hex(`${issuer}|${workspace}`)).slice(0, 20)}`;
}

function normalizeOrgSlug(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  return isValidSlug(normalized) ? normalized : null;
}

function extractClaimOrgSlug(source: unknown): string | null {
  if (!source || typeof source !== "object") return null;
  const record = source as Record<string, unknown>;
  return normalizeOrgSlug(record.orgSlug) ?? normalizeOrgSlug(record.org_slug);
}

/**
 * Flamingo's view of a Bouncer user: `userId` and `orgId` derived deterministically from
 * `(issuer, sub, org)`, so no lookup is needed. Without an organization the user works in their
 * personal workspace, which they administer.
 */
export async function bouncerIdentity(
  issuer: string,
  user: BouncerUser,
  extra?: { sessionId?: string | null; actor?: BouncerUser | null; orgSlug?: string | null },
): Promise<FlamingoSession> {
  const userId = await deriveUserId(issuer, user.sub);
  const bouncerOrgId = user.orgId ?? null;
  const orgId = await deriveOrgId(issuer, bouncerOrgId ? `org|${bouncerOrgId}` : `personal|${user.sub}`);
  const orgSlug = normalizeOrgSlug(extra?.orgSlug) ?? extractClaimOrgSlug(user);
  const username = user.username ?? null;
  const name = user.name ?? username;
  const roles = bouncerOrgId
    ? [...new Set(["member", ...user.roles])]
    : [...new Set(["admin", "member", ...user.roles])];
  const impersonating: FlamingoImpersonation | null = user.act
    ? {
        actorSub: user.act.sub,
        actorName: extra?.actor?.name ?? extra?.actor?.username ?? null,
        selfOrgView: user.act.sub === user.sub,
        targetSub: user.sub,
        targetUserId: userId,
        targetName: name,
        bouncerOrgId,
        orgId,
        orgName: user.orgName ?? null,
        roles,
      }
    : null;
  const temporary = user.temporary === true;
  const temporaryExpiresAt =
    temporary && typeof user.temporaryExpiresAt === "number" && Number.isFinite(user.temporaryExpiresAt)
      ? user.temporaryExpiresAt
      : null;
  return {
    userId,
    orgId,
    issuer,
    bouncerSub: user.sub,
    name,
    username,
    roles,
    permissions: user.permissions,
    bouncerOrgId,
    orgName: user.orgName ?? null,
    orgSlug,
    appAdmin: temporary ? false : user.isAdmin,
    sessionId: extra?.sessionId ?? null,
    impersonating,
    temporary,
    temporaryExpiresAt,
  };
}

/** What was last provisioned per `(userId, orgId)` in this isolate, so unchanged users skip the DO writes. */
const provisioned = new Map<string, string>();
const MAX_PROVISIONED_ENTRIES = 10_000;

interface CachedBouncerOrgSlug {
  slug: string | null;
  expiresAt: number;
}

const BOUNCER_ORG_SLUG_POSITIVE_TTL_MS = 5 * 60 * 1000;
const BOUNCER_ORG_SLUG_NEGATIVE_TTL_MS = 60 * 1000;
const MAX_BOUNCER_ORG_SLUG_ENTRIES = 2_000;

/** Isolate-memory TTL cache mapping `(issuer, bouncerOrgId)` -> Bouncer organization slug (or `null` when unavailable). */
const bouncerOrgSlugCache = new Map<string, CachedBouncerOrgSlug>();
const inFlightBouncerOrgSlugs = new Map<string, Promise<string | null>>();

function bouncerOrgSlugKey(issuer: string, bouncerOrgId: string): string {
  return `${issuer.replace(/\/+$/, "")}|${bouncerOrgId}`;
}

/** Prime or update the isolate-memory Bouncer org-slug cache (called after org creation/update or lookup). */
export function setCachedBouncerOrgSlug(
  issuer: string,
  bouncerOrgId: string,
  slug: string | null,
  ttlMs = slug ? BOUNCER_ORG_SLUG_POSITIVE_TTL_MS : BOUNCER_ORG_SLUG_NEGATIVE_TTL_MS,
): void {
  const key = bouncerOrgSlugKey(issuer, bouncerOrgId);
  if (bouncerOrgSlugCache.size >= MAX_BOUNCER_ORG_SLUG_ENTRIES && !bouncerOrgSlugCache.has(key)) {
    bouncerOrgSlugCache.clear();
  }
  bouncerOrgSlugCache.set(key, {
    slug: normalizeOrgSlug(slug),
    expiresAt: Date.now() + ttlMs,
  });
}

/** Return the isolate-cached Bouncer org slug for `(issuer, bouncerOrgId)`, if any. */
export function getCachedBouncerOrgSlug(issuer: string, bouncerOrgId: string): string | null {
  return bouncerOrgSlugCache.get(bouncerOrgSlugKey(issuer, bouncerOrgId))?.slug ?? null;
}

/** Invalidate a cached Bouncer org slug in this isolate. */
export function invalidateBouncerOrgSlugCache(issuer: string, bouncerOrgId: string): void {
  bouncerOrgSlugCache.delete(bouncerOrgSlugKey(issuer, bouncerOrgId));
}

/** Clear isolate-memory identity provisioning and org-slug caches (for tests). */
export function clearBouncerIdentityCaches(): void {
  bouncerOrgSlugCache.clear();
  inFlightBouncerOrgSlugs.clear();
  provisioned.clear();
}

/**
 * Resolve a permanent Bouncer org's `slug` via `getOrg(bouncerOrgId)` with an isolate-memory TTL
 * cache and in-flight coalescing. Never throws: offline/local/test setups without Bouncer management
 * tokens or org records gracefully cache `null` for a short window so warm requests stay 0-RTT.
 */
export async function resolveBouncerOrgSlug(
  env: Env,
  issuer: string,
  bouncerOrgId: string,
  resolvedOrigin: string | null,
): Promise<string | null> {
  const key = bouncerOrgSlugKey(issuer, bouncerOrgId);
  const now = Date.now();
  const cached = bouncerOrgSlugCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.slug;
  }
  if (!resolvedOrigin || !isBouncerConfigured(env)) {
    return cached?.slug ?? null;
  }

  let pending = inFlightBouncerOrgSlugs.get(key);
  if (!pending) {
    const previousValidSlug = cached?.slug ?? null;
    pending = getBouncerClient(env, resolvedOrigin)
      .getOrg(bouncerOrgId)
      .then((org) => {
        const slug = normalizeOrgSlug(org?.slug);
        setCachedBouncerOrgSlug(issuer, bouncerOrgId, slug);
        return slug;
      })
      .catch(() => {
        const latest = bouncerOrgSlugCache.get(key);
        if (latest && latest.expiresAt > Date.now() && latest.slug) {
          return latest.slug;
        }
        const preservedSlug = latest?.slug ?? previousValidSlug;
        if (preservedSlug) {
          setCachedBouncerOrgSlug(
            issuer,
            bouncerOrgId,
            preservedSlug,
            BOUNCER_ORG_SLUG_NEGATIVE_TTL_MS,
          );
          return preservedSlug;
        }
        setCachedBouncerOrgSlug(issuer, bouncerOrgId, null);
        return null;
      })
      .finally(() => {
        inFlightBouncerOrgSlugs.delete(key);
      });
    inFlightBouncerOrgSlugs.set(key, pending);
  }
  return pending;
}

/**
 * Create or update the user's `OrgDO`, `UserDO` link, and `MemberDO` (idempotent). Skipped when
 * this isolate already provisioned the same identity, so per-request session reads stay cheap.
 */
export async function provisionBouncerIdentity(
  env: Env,
  identity: FlamingoSession,
  appOrigin?: string,
): Promise<void> {
  const key = `${identity.userId}|${identity.orgId}`;
  const fingerprint = JSON.stringify([
    identity.roles,
    identity.name,
    identity.orgName,
    identity.temporary,
    identity.temporaryExpiresAt,
  ]);
  if (provisioned.get(key) === fingerprint) return;

  const resolvedOrigin = appOrigin
    ? resolveAppOrigin(env, appOrigin)
    : env.PUBLIC_ORIGIN?.trim().replace(/\/+$/, "") || null;
  const claimOrgSlug = normalizeOrgSlug(identity.orgSlug);
  const orgStub = env.ORG_DO.getByName(doNames.org(identity.orgId));

  const [, resolvedOrgSlug] = await Promise.all([
    orgStub.initOrg({
      orgId: identity.orgId,
      name: identity.orgName ?? (identity.name ? `${identity.name}'s Workspace` : "Personal Workspace"),
      opsLimit: 250_000,
      temporary: identity.temporary,
      temporaryExpiresAt: identity.temporaryExpiresAt !== null ? identity.temporaryExpiresAt * 1000 : null,
      bouncerOrgId: identity.bouncerOrgId,
      appOrigin: resolvedOrigin,
    }),
    claimOrgSlug
      ? Promise.resolve(claimOrgSlug)
      : identity.bouncerOrgId && !identity.temporary
        ? resolveBouncerOrgSlug(env, identity.issuer, identity.bouncerOrgId, resolvedOrigin)
        : Promise.resolve(null),
  ]);

  const userStub = env.USER_DO.getByName(doNames.user(identity.userId));
  // The org link is an independent insert. MemberDO defaults new members to
  // all databases and preserves existing grants when dbGrants is omitted.
  await Promise.all([
    ...(resolvedOrgSlug ? [orgStub.setOrgSlug(resolvedOrgSlug, { onlyIfMissing: true })] : []),
    userStub.upsertUser({
      userId: identity.userId,
      issuer: identity.issuer,
      externalSub: identity.bouncerSub,
      // During impersonation, preserve any displayName already stored on the target's UserDO.
      ...(identity.impersonating && identity.name === null ? {} : { displayName: identity.name }),
    }),
    userStub.linkOrg(identity.orgId),
    env.MEMBER_DO.getByName(doNames.member(identity.orgId, identity.userId)).upsertMember({
      orgId: identity.orgId,
      principalId: identity.userId,
      principalType: "user",
      roles: identity.roles,
    }),
  ]);

  if (provisioned.size >= MAX_PROVISIONED_ENTRIES) provisioned.clear();
  provisioned.set(key, fingerprint);
}

/** Provision the user behind verified Bouncer user claims (an ID token or a user `at+jwt`). */
export async function syncBouncerIdentityToDos(
  env: Env,
  claims: BouncerClaims,
  appOrigin?: string,
): Promise<FlamingoSession> {
  const identity = await bouncerIdentity(claims.iss.replace(/\/+$/, ""), claimsToUser(claims), {
    orgSlug: extractClaimOrgSlug(claims),
  });
  await provisionBouncerIdentity(env, identity, appOrigin);
  return identity;
}

/**
 * Sync a verified Bouncer `at+jwt` access token (either interactive `user` or `client_credentials` `agent`)
 * to Flamingo's `OrgDO`, `UserDO` (for users), and `MemberDO`.
 */
export async function syncBouncerAccessTokenToDos(
  env: Env,
  claims: BouncerAccessTokenClaims,
  appOrigin?: string,
): Promise<{
  principalId: string;
  principalType: "user" | "agent";
  agentKind?: "coding" | "runtime";
  orgId: string;
  roles: string[];
  scopes: string[];
  temporary: boolean;
  temporaryExpiresAt: number | null;
}> {
  const actorType: "user" | "agent" = claims.actor_type === "agent" ? "agent" : "user";
  const scopes = resolveMcpScopesFromBouncerClaims(claims, actorType);

  if (actorType === "user") {
    const synced = await syncBouncerIdentityToDos(env, claims, appOrigin);
    return {
      principalId: synced.userId,
      principalType: "user",
      orgId: synced.orgId,
      roles: synced.roles,
      scopes,
      temporary: synced.temporary,
      temporaryExpiresAt: synced.temporaryExpiresAt,
    };
  }

  // First-class Agent authenticated via Bouncer `client_credentials`
  const issuer = claims.iss.replace(/\/+$/, "");
  const principalId = claims.sub.startsWith("agt_")
    ? claims.sub
    : `agt_${(await sha256Hex(`${issuer}|${claims.sub}`)).slice(0, 20)}`;

  const { orgId: bouncerOrgId, orgName, roles: bouncerRoles } = claimsToUser(claims);
  // Personal-workspace static agents have no Bouncer `org_id`; link them to their creator's
  // personal workspace via the agent's `UserDO` org links when registered through Flamingo.
  let linkedPersonalOrgId: string | null = null;
  if (!bouncerOrgId) {
    const links = await env.USER_DO.getByName(doNames.user(principalId)).listOrgs();
    linkedPersonalOrgId = links[0]?.orgId ?? null;
  }
  const orgId =
    linkedPersonalOrgId ??
    (await deriveOrgId(issuer, bouncerOrgId ? `org|${bouncerOrgId}` : `agent|${claims.sub}`));
  const roles = [...new Set(["agent", ...bouncerRoles])];

  if (!linkedPersonalOrgId) {
    const resolvedOrigin = appOrigin
      ? resolveAppOrigin(env, appOrigin)
      : env.PUBLIC_ORIGIN?.trim().replace(/\/+$/, "") || null;
    const claimOrgSlug = extractClaimOrgSlug(claims);
    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    const [, resolvedOrgSlug] = await Promise.all([
      orgStub.initOrg({
        orgId,
        name: orgName ?? (claims.agent_name ? `${claims.agent_name} Workspace` : "Agent Workspace"),
        opsLimit: 250_000,
        bouncerOrgId: bouncerOrgId ?? null,
        appOrigin: resolvedOrigin,
      }),
      claimOrgSlug
        ? Promise.resolve(claimOrgSlug)
        : bouncerOrgId
          ? resolveBouncerOrgSlug(env, issuer, bouncerOrgId, resolvedOrigin)
          : Promise.resolve(null),
    ]);
    await Promise.all([
      ...(resolvedOrgSlug ? [orgStub.setOrgSlug(resolvedOrgSlug, { onlyIfMissing: true })] : []),
      env.MEMBER_DO.getByName(doNames.member(orgId, principalId)).upsertMember({
        orgId,
        principalId,
        principalType: "agent",
        roles,
        dbGrants: ["*"],
      }),
    ]);
  } else {
    await env.MEMBER_DO.getByName(doNames.member(orgId, principalId)).upsertMember({
      orgId,
      principalId,
      principalType: "agent",
      roles,
      dbGrants: ["*"],
    });
  }

  return {
    principalId,
    principalType: "agent",
    agentKind: claims.agent_kind === "coding" ? "coding" : "runtime",
    orgId,
    roles,
    scopes,
    temporary: false,
    temporaryExpiresAt: null,
  };
}
