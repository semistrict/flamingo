import { doNames, isValidSlug } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { getBouncerIssuerUrl, listAllBouncerOrgs } from "../bouncer.ts";
import { parseSubdomainHost } from "../lib/site-url.ts";

const SANDBOX_RE = /^\/sandbox\/([^/]+)(?:\/(.*))?$/;
const SITE_RE = /^\/sites\/([^/]+)\/([^/]+)(?:\/(.*))?$/;
const SHORT_SITE_RE = /^\/s\/([^/]+)\/([^/]+)(?:\/(.*))?$/;
const SUBDOMAIN_APP_RE = /^\/([^/]+)(?:\/(.*))?$/;
const RAW_DATABASE_ID_RE = /^db_[A-Za-z0-9]+$/;

export type ParsedSiteRoute =
  | {
      kind: "sandbox";
      token: string;
      route: string;
    }
  | {
      kind: "canonical";
      orgId: string;
      databaseId: string;
      route: string;
      siteBase: string;
    }
  | {
      kind: "short";
      orgSlug: string;
      appSlug: string;
      route: string;
      siteBase: string;
    }
  | {
      kind: "subdomain";
      orgSlug: string;
      appSlug: string;
      route: string;
      baseHost: string;
      siteBase: string;
    };

export interface ResolvedSiteTarget {
  orgId: string;
  orgSlug?: string;
  databaseId: string;
  dbSlug?: string;
  route: string;
  siteBase: string;
  isSubdomain: boolean;
}

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/**
 * Normalize an `<appSlug>` URL segment: accepts either a valid non-reserved lowercase slug
 * or a raw `db_...` database ID (preserving exact ID case).
 */
function normalizeAppSegment(raw: string): string | null {
  const decoded = decodeSegment(raw);
  if (!decoded) return null;
  if (RAW_DATABASE_ID_RE.test(decoded)) return decoded;
  const lower = decoded.toLowerCase();
  return isValidSlug(lower) ? lower : null;
}

/**
 * Pure host + path parser for Flamingo hosted site URLs:
 * 1. `/sandbox/<token>[/<route>]` — sandboxed site files (works on apex and org subdomains)
 * 2. `/sites/<orgId>/<databaseId>[/<route>]` — canonical immutable fallback
 * 3. `/s/<orgSlug>/<appSlug>[/<route>]` — zero-config short-path fallback
 * 4. `https://<orgSlug>.<SITE_SUBDOMAIN_BASE>/<appSlug>[/<route>]` — org subdomain site URL
 *
 * Returns `null` for non-site routes, apex Console routes, reserved subdomains (`www`, `api`, ...),
 * reserved system paths (`/v1`, `/auth`, `/rpc`, `/secrets`, ...), and static filenames.
 */
export function parseSiteRoute(url: URL, subdomainBase?: string | null): ParsedSiteRoute | null {
  const sandbox = SANDBOX_RE.exec(url.pathname);
  if (sandbox) {
    return {
      kind: "sandbox",
      token: sandbox[1]!,
      route: sandbox[2] ?? "",
    };
  }

  const canonical = SITE_RE.exec(url.pathname);
  if (canonical) {
    const orgId = decodeSegment(canonical[1]!);
    const databaseId = decodeSegment(canonical[2]!);
    if (!orgId || !databaseId) return null;
    return {
      kind: "canonical",
      orgId,
      databaseId,
      route: canonical[3] ?? "",
      siteBase: `/sites/${encodeURIComponent(orgId)}/${encodeURIComponent(databaseId)}`,
    };
  }

  const shortMatch = SHORT_SITE_RE.exec(url.pathname);
  if (shortMatch) {
    const rawOrgSlug = decodeSegment(shortMatch[1]!);
    if (!rawOrgSlug) return null;
    const orgSlug = rawOrgSlug.toLowerCase();
    if (!isValidSlug(orgSlug)) return null;
    const appSlug = normalizeAppSegment(shortMatch[2]!);
    if (!appSlug) return null;
    return {
      kind: "short",
      orgSlug,
      appSlug,
      route: shortMatch[3] ?? "",
      siteBase: `/s/${encodeURIComponent(orgSlug)}/${encodeURIComponent(appSlug)}`,
    };
  }

  const subdomain = parseSubdomainHost(url.hostname, subdomainBase);
  if (!subdomain) return null;

  const subMatch = SUBDOMAIN_APP_RE.exec(url.pathname);
  if (!subMatch) return null;
  const appSlug = normalizeAppSegment(subMatch[1]!);
  if (!appSlug) return null;

  return {
    kind: "subdomain",
    orgSlug: subdomain.orgSlug,
    appSlug,
    route: subMatch[2] ?? "",
    baseHost: subdomain.baseHost,
    siteBase: `/${encodeURIComponent(appSlug)}`,
  };
}

/* ----------------------------- Isolate-Memory Org Slug Cache ----------------------------- */

interface OrgSlugCacheEntry {
  orgId: string | null;
  expiresAt: number;
}

const POSITIVE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_TTL_MS = 30 * 1000;
const MAX_ORG_SLUG_CACHE_ENTRIES = 2_000;

const orgSlugCache = new Map<string, OrgSlugCacheEntry>();
const inFlightOrgList = new Map<string, Promise<Array<{ slug: string; flamingoOrgId: string }>>>();

function cacheKey(issuer: string, orgSlug: string): string {
  return `${issuer}|${orgSlug}`;
}

function setOrgSlugCacheEntry(key: string, orgId: string | null, ttlMs: number, now: number): void {
  if (orgSlugCache.size >= MAX_ORG_SLUG_CACHE_ENTRIES && !orgSlugCache.has(key)) {
    orgSlugCache.clear();
  }
  orgSlugCache.set(key, { orgId, expiresAt: now + ttlMs });
}

/** Prime the isolate-memory `orgSlug -> orgId` cache (useful for tests or after org creation). */
export function primeOrgSlugCache(
  env: Pick<Env, "BOUNCER_ISSUER">,
  orgSlug: string,
  orgId: string | null,
  ttlMs = orgId ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS,
): void {
  const normalized = orgSlug.trim().toLowerCase();
  if (!isValidSlug(normalized)) return;
  setOrgSlugCacheEntry(cacheKey(getBouncerIssuerUrl(env as Env), normalized), orgId, ttlMs, Date.now());
}

/** Clear all cached `orgSlug -> orgId` entries in this isolate. */
export function clearOrgSlugCache(): void {
  orgSlugCache.clear();
  inFlightOrgList.clear();
}

export interface ResolveSlugOptions {
  /** Optional override for listing Bouncer orgs (defaults to `listAllBouncerOrgs`). */
  listOrgs?: () => Promise<Array<{ slug: string; flamingoOrgId: string }>>;
  /** Optional clock override for deterministic TTL tests. */
  now?: () => number;
}

/**
 * Resolve `<orgSlug>` to its Flamingo `orgId` (`tnt_...`) without any global registry DO:
 * uses an isolate-memory TTL cache backed by Bouncer's organization catalog, with short
 * negative caching for unknown slugs and request coalescing for cold isolates.
 */
export async function resolveOrgIdBySlug(
  env: Env,
  rawOrgSlug: string,
  primaryOrigin: string,
  options?: ResolveSlugOptions,
): Promise<string | null> {
  const orgSlug = rawOrgSlug.trim().toLowerCase();
  if (!isValidSlug(orgSlug)) return null;

  const now = options?.now ? options.now() : Date.now();
  const issuer = getBouncerIssuerUrl(env);
  const key = cacheKey(issuer, orgSlug);
  const cached = orgSlugCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.orgId;
  }

  if (!options?.listOrgs && !env.BOUNCER_ORIGIN_SEED?.trim()) {
    return null;
  }

  const refreshKey = `${issuer}|${primaryOrigin}`;
  let pending = options?.listOrgs ? undefined : inFlightOrgList.get(refreshKey);
  if (!pending) {
    const loader = options?.listOrgs
      ? options.listOrgs()
      : listAllBouncerOrgs(env, primaryOrigin);
    pending = loader.finally(() => {
      if (!options?.listOrgs) inFlightOrgList.delete(refreshKey);
    });
    if (!options?.listOrgs) {
      inFlightOrgList.set(refreshKey, pending);
    }
  }

  let orgs: Array<{ slug: string; flamingoOrgId: string }>;
  try {
    orgs = await pending;
  } catch {
    // Never poison the negative cache on transient upstream failures.
    return null;
  }

  const stamp = options?.now ? options.now() : Date.now();
  let matchedOrgId: string | null = null;
  for (const org of orgs) {
    const slug = typeof org.slug === "string" ? org.slug.trim().toLowerCase() : "";
    if (!slug || !isValidSlug(slug) || !org.flamingoOrgId) continue;
    setOrgSlugCacheEntry(cacheKey(issuer, slug), org.flamingoOrgId, POSITIVE_TTL_MS, stamp);
    if (slug === orgSlug) {
      matchedOrgId = org.flamingoOrgId;
    }
  }

  if (!matchedOrgId) {
    setOrgSlugCacheEntry(key, null, NEGATIVE_TTL_MS, stamp);
  }
  return matchedOrgId;
}

/**
 * Resolve a subdomain or `/s/` site route into its concrete `(orgId, databaseId)` target:
 * 1. `<orgSlug>` -> `orgId` via isolate-memory TTL cache / Bouncer org list (0-RTT on warm hit).
 * 2. `<appSlug>` -> `databaseId` via `OrgDO.resolveDatabaseSlug(appSlug)` (accepts slugs and raw `db_...` IDs).
 */
export async function resolveSlugSiteTarget(
  env: Env,
  parsed: Extract<ParsedSiteRoute, { kind: "subdomain" | "short" }>,
  primaryOrigin: string,
  options?: ResolveSlugOptions,
): Promise<ResolvedSiteTarget | null> {
  const orgId = await resolveOrgIdBySlug(env, parsed.orgSlug, primaryOrigin, options);
  if (!orgId) return null;

  const resolvedDb = await env.ORG_DO.getByName(doNames.org(orgId)).resolveDatabaseSlug(parsed.appSlug);
  if (!resolvedDb) return null;

  return {
    orgId,
    orgSlug: parsed.orgSlug,
    databaseId: resolvedDb.databaseId,
    dbSlug: resolvedDb.slug,
    route: parsed.route,
    siteBase: parsed.siteBase,
    isSubdomain: parsed.kind === "subdomain",
  };
}
