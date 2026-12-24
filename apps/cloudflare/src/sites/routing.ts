import { doNames, isValidSiteId, isValidSlug } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { listAllBouncerOrgs } from "../bouncer.ts";
import { InFlight } from "../in-flight.ts";
import { getSignInIssuerUrl, getSignInProvider } from "../sign-in/index.ts";
import { parseSubdomainHost } from "../lib/site-url.ts";

const SANDBOX_RE = /^\/sandbox\/([^/]+)(?:\/(.*))?$/;
const SITE_RE = /^\/sites\/([^/]+)\/([^/]+)(?:\/(.*))?$/;
const SHORT_SITE_RE = /^\/s\/([^/]+)\/([^/]+)(?:\/(.*))?$/;
const SUBDOMAIN_APP_RE = /^\/([^/]+)(?:\/(.*))?$/;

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
  /** Set when matched via a prior database slug alias (caller should 308 redirect to canonical `siteBase`). */
  redirectFrom?: string;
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
  if (isValidSiteId(decoded)) return decoded;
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

/* ----------------------------- Isolate-Memory Org Slug Snapshot ----------------------------- */

interface OrgSlugSnapshot {
  /** `orgSlugCacheGeneration` when its listing started: once that moves on, it may be stale. */
  gen: number;
  slugs: Map<string, string>;
  /** Earliest timestamp (ms) at which a miss may trigger a fresh Bouncer org listing. */
  relistAfter: number;
  /** Timestamp (ms) at which positive hits in this snapshot expire. */
  expiresAt: number;
}

interface PrimedOrgSlugEntry {
  orgId: string | null;
  expiresAt: number;
}

const POSITIVE_TTL_MS = 5 * 60 * 1000;
const MIN_RELIST_INTERVAL_MS = 60 * 1000;
const MAX_PRIMED_ENTRIES = 2_000;
const EDGE_CACHE_TTL_SECONDS = 300;
const EDGE_CACHE_ORIGIN = "https://flamingo-internal.cache";

const orgSlugSnapshots = new Map<string, OrgSlugSnapshot>();
const primedOrgSlugs = new Map<string, PrimedOrgSlugEntry>();
const orgSlugListings = new InFlight<OrgSlugSnapshot>();
let orgSlugCacheGeneration = 0;

function primedKey(issuer: string, orgSlug: string): string {
  return `${issuer}|${orgSlug}`;
}

function setPrimedOrgSlug(issuer: string, orgSlug: string, orgId: string | null, expiresAt: number): void {
  const key = primedKey(issuer, orgSlug);
  if (primedOrgSlugs.size >= MAX_PRIMED_ENTRIES && !primedOrgSlugs.has(key)) {
    primedOrgSlugs.clear();
  }
  primedOrgSlugs.set(key, { orgId, expiresAt });
}

function orgSlugEdgeCacheKey(issuer: string, orgSlug: string): Request {
  const url = new URL("/org-slug", EDGE_CACHE_ORIGIN);
  url.searchParams.set("issuer", issuer);
  url.searchParams.set("slug", orgSlug);
  return new Request(url.toString(), { method: "GET" });
}

/** Share a resolved slug with the colo's other isolates, without holding up the response. */
function storeOrgSlugAtEdge(
  edgeCache: Cache,
  issuer: string,
  orgSlug: string,
  orgId: string,
  ctx: ExecutionContext | undefined,
): void {
  const response = new Response(orgId, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": `public, max-age=${EDGE_CACHE_TTL_SECONDS}`,
    },
  });
  const written = edgeCache.put(orgSlugEdgeCacheKey(issuer, orgSlug), response).catch(() => {});
  ctx?.waitUntil(written);
}

function orgSlugSnapshot(
  orgs: ReadonlyArray<{ slug?: string | null; flamingoOrgId: string }>,
  gen: number,
  now: number,
): OrgSlugSnapshot {
  const slugs = new Map<string, string>();
  for (const org of orgs) {
    const slug = typeof org.slug === "string" ? org.slug.trim().toLowerCase() : "";
    if (!slug || !isValidSlug(slug) || !org.flamingoOrgId) continue;
    slugs.set(slug, org.flamingoOrgId);
  }
  return { gen, slugs, relistAfter: now + MIN_RELIST_INTERVAL_MS, expiresAt: now + POSITIVE_TTL_MS };
}

function defaultEdgeCache(): Cache | null {
  if (typeof caches === "undefined" || !("default" in caches)) return null;
  return (caches as unknown as { default?: Cache }).default ?? null;
}

function remainingEdgeCacheTtlMs(response: Response): number {
  const ageHeader = response.headers.get("Age");
  if (ageHeader !== null) {
    const ageSeconds = Number.parseInt(ageHeader, 10);
    if (Number.isFinite(ageSeconds) && ageSeconds >= 0) {
      const remainingMs = EDGE_CACHE_TTL_SECONDS * 1000 - ageSeconds * 1000;
      return Math.max(1_000, Math.min(POSITIVE_TTL_MS, remainingMs));
    }
  }
  return Math.min(POSITIVE_TTL_MS, EDGE_CACHE_TTL_SECONDS * 1000);
}

/** Prime an isolate-memory `orgSlug -> orgId` override (useful for tests or immediately after org creation). */
export function primeOrgSlugCache(
  env: Partial<Env>,
  orgSlug: string,
  orgId: string | null,
  ttlMs = orgId ? POSITIVE_TTL_MS : MIN_RELIST_INTERVAL_MS,
): void {
  const normalized = orgSlug.trim().toLowerCase();
  if (!isValidSlug(normalized)) return;
  setPrimedOrgSlug(getSignInIssuerUrl(env as Env), normalized, orgId, Date.now() + ttlMs);
}

/** Evict a single org slug from isolate memory and the colo-wide edge cache (`caches.default`). */
export async function evictOrgSlugEdgeCache(
  env: Partial<Env>,
  orgSlug: string,
  edgeCache?: Cache | null,
): Promise<void> {
  const normalized = orgSlug.trim().toLowerCase();
  if (!isValidSlug(normalized)) return;
  orgSlugCacheGeneration += 1;
  const issuer = getSignInIssuerUrl(env as Env);
  primedOrgSlugs.delete(primedKey(issuer, normalized));
  orgSlugSnapshots.get(issuer)?.slugs.delete(normalized);
  orgSlugListings.clear();
  const cache = edgeCache !== undefined ? edgeCache : defaultEdgeCache();
  if (!cache) return;
  try {
    await cache.delete(orgSlugEdgeCacheKey(issuer, normalized));
  } catch {
    // Best-effort edge cache eviction.
  } finally {
    orgSlugCacheGeneration += 1;
  }
}

/** Clear all cached org-slug snapshots, primed entries, and in-flight refreshes in this isolate. */
export function clearOrgSlugCache(): void {
  orgSlugCacheGeneration += 1;
  orgSlugSnapshots.clear();
  primedOrgSlugs.clear();
  orgSlugListings.clear();
}

export interface ResolveSlugOptions {
  /** Optional override for listing Bouncer orgs (defaults to `listAllBouncerOrgs`). */
  listOrgs?: () => Promise<Array<{ slug: string; flamingoOrgId: string }>>;
  /** Optional clock override for deterministic TTL tests. */
  now?: () => number;
  /** Optional ExecutionContext for non-blocking edge cache population via `waitUntil`. */
  ctx?: ExecutionContext;
  /** Optional Cache override for deterministic colo edge cache tests. */
  edgeCache?: Cache;
}

/**
 * Resolve `<orgSlug>` to its Flamingo `orgId` (`org_...`) without any global registry DO, from the
 * nearest place that knows: isolate memory, the colo-wide edge cache (`caches.default`, positive
 * hits only, 5m TTL), then the slug's own `slug:<orgSlug>` lookup object. An organization directory
 * outside Flamingo (Bouncer's) is slow to ask, so a page waits for it only for a slug never seen
 * before; one the lookup object knows is served at once and checked with the directory afterwards.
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
  const provider = getSignInProvider(env);
  const issuer = provider.issuer;

  const primed = primedOrgSlugs.get(primedKey(issuer, orgSlug));
  if (primed && primed.expiresAt > now) {
    return primed.orgId;
  }

  const snapshot = orgSlugSnapshots.get(issuer);
  if (snapshot && snapshot.expiresAt > now) {
    const hit = snapshot.slugs.get(orgSlug);
    if (hit !== undefined) return hit;
    if (now < snapshot.relistAfter) return null;
  }

  const edgeCache =
    options?.edgeCache !== undefined
      ? options.edgeCache
      : options?.listOrgs
        ? null
        : defaultEdgeCache();

  if (edgeCache) {
    const edgeMatchGen = orgSlugCacheGeneration;
    try {
      const cachedRes = await edgeCache.match(orgSlugEdgeCacheKey(issuer, orgSlug));
      if (cachedRes && cachedRes.ok) {
        const cachedOrgId = (await cachedRes.text()).trim();
        if (cachedOrgId) {
          if (edgeMatchGen === orgSlugCacheGeneration) {
            setPrimedOrgSlug(issuer, orgSlug, cachedOrgId, now + remainingEdgeCacheTtlMs(cachedRes));
          }
          return cachedOrgId;
        }
      }
    } catch {
      // Fall through to provider lookup when edge cache is unavailable.
    }
  }

  if (!options?.listOrgs && provider.resolveOrgSlug) {
    const gen = orgSlugCacheGeneration;
    try {
      const resolvedOrgId = await provider.resolveOrgSlug(orgSlug, primaryOrigin, env);
      if (resolvedOrgId && gen === orgSlugCacheGeneration) {
        setPrimedOrgSlug(issuer, orgSlug, resolvedOrgId, now + POSITIVE_TTL_MS);
        if (edgeCache) storeOrgSlugAtEdge(edgeCache, issuer, orgSlug, resolvedOrgId, options?.ctx);
      }
      return resolvedOrgId;
    } catch {
      return null;
    }
  }

  if (!options?.listOrgs && !provider.configured) {
    return null;
  }

  const lookup = env.USER_DO.getByName(doNames.orgSlug(orgSlug));
  /** Ask the directory, which decides who has the slug, and correct what is stored if it differs. */
  const askDirectory = async (storedOrgId: string | null): Promise<string | null> => {
    const { slugs, gen } = await listOrgSlugs(env, issuer, primaryOrigin, options);
    const orgId = slugs.get(orgSlug) ?? null;
    // Slugs changed here while the listing was under way: it may be out of date.
    if (gen !== orgSlugCacheGeneration) return orgId;
    if (orgId !== storedOrgId) {
      const followed = lookup.followOrgSlug(orgId).catch(() => {});
      if (options?.ctx) options.ctx.waitUntil(followed);
      else await followed;
      if (storedOrgId !== null) {
        await evictOrgSlugEdgeCache(env, orgSlug, edgeCache);
        setPrimedOrgSlug(issuer, orgSlug, orgId, now + (orgId ? POSITIVE_TTL_MS : MIN_RELIST_INTERVAL_MS));
      }
    }
    if (orgId && edgeCache) storeOrgSlugAtEdge(edgeCache, issuer, orgSlug, orgId, options?.ctx);
    return orgId;
  };

  const lookupGen = orgSlugCacheGeneration;
  const storedOrgId = await lookup.resolveOrgSlug().catch(() => null);
  if (storedOrgId) {
    if (lookupGen === orgSlugCacheGeneration) {
      setPrimedOrgSlug(issuer, orgSlug, storedOrgId, now + POSITIVE_TTL_MS);
    }
    // The edge gets the slug only once checked, so an outdated one never spreads.
    options?.ctx?.waitUntil(askDirectory(storedOrgId).catch(() => {}));
    return storedOrgId;
  }
  try {
    return await askDirectory(null);
  } catch {
    // Never poison the snapshot on transient upstream failures.
    return null;
  }
}

/** Every organization's slug, from one listing at a time and none while this isolate has a recent one. */
async function listOrgSlugs(
  env: Env,
  issuer: string,
  primaryOrigin: string,
  options: ResolveSlugOptions | undefined,
): Promise<OrgSlugSnapshot> {
  const now = options?.now ?? Date.now;
  const recent = orgSlugSnapshots.get(issuer);
  if (recent && now() < recent.relistAfter) return recent;
  return orgSlugListings.run(`${issuer}|${primaryOrigin}`, async () => {
    const gen = orgSlugCacheGeneration;
    const orgs = await (options?.listOrgs ? options.listOrgs() : listAllBouncerOrgs(env, primaryOrigin));
    const listed = orgSlugSnapshot(orgs, gen, now());
    if (gen === orgSlugCacheGeneration) orgSlugSnapshots.set(issuer, listed);
    return listed;
  });
}

/**
 * Resolve a subdomain or `/s/` site route into its concrete `(orgId, databaseId)` target:
 * 1. `<orgSlug>` -> `orgId` via `resolveOrgIdBySlug` (0-RTT on warm hit).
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

  const siteBase = resolvedDb.redirectFrom
    ? parsed.kind === "subdomain"
      ? `/${encodeURIComponent(resolvedDb.slug)}`
      : `/s/${encodeURIComponent(parsed.orgSlug)}/${encodeURIComponent(resolvedDb.slug)}`
    : parsed.siteBase;

  return {
    orgId,
    orgSlug: parsed.orgSlug,
    databaseId: resolvedDb.databaseId,
    dbSlug: resolvedDb.slug,
    route: parsed.route,
    siteBase,
    isSubdomain: parsed.kind === "subdomain",
    ...(resolvedDb.redirectFrom ? { redirectFrom: resolvedDb.redirectFrom } : {}),
  };
}
