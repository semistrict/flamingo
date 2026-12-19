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

/* ----------------------------- Isolate-Memory Org Slug Snapshot ----------------------------- */

interface OrgSlugSnapshot {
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

const orgSlugSnapshots = new Map<string, OrgSlugSnapshot>();
const primedOrgSlugs = new Map<string, PrimedOrgSlugEntry>();
const inFlightSnapshots = new Map<string, Promise<OrgSlugSnapshot>>();

function primedKey(issuer: string, orgSlug: string): string {
  return `${issuer}|${orgSlug}`;
}

/** Prime an isolate-memory `orgSlug -> orgId` override (useful for tests or immediately after org creation). */
export function primeOrgSlugCache(
  env: Pick<Env, "BOUNCER_ISSUER">,
  orgSlug: string,
  orgId: string | null,
  ttlMs = orgId ? POSITIVE_TTL_MS : MIN_RELIST_INTERVAL_MS,
): void {
  const normalized = orgSlug.trim().toLowerCase();
  if (!isValidSlug(normalized)) return;
  const key = primedKey(getBouncerIssuerUrl(env as Env), normalized);
  if (primedOrgSlugs.size >= MAX_PRIMED_ENTRIES && !primedOrgSlugs.has(key)) {
    primedOrgSlugs.clear();
  }
  primedOrgSlugs.set(key, { orgId, expiresAt: Date.now() + ttlMs });
}

/** Clear all cached org-slug snapshots, primed entries, and in-flight refreshes in this isolate. */
export function clearOrgSlugCache(): void {
  orgSlugSnapshots.clear();
  primedOrgSlugs.clear();
  inFlightSnapshots.clear();
}

export interface ResolveSlugOptions {
  /** Optional override for listing Bouncer orgs (defaults to `listAllBouncerOrgs`). */
  listOrgs?: () => Promise<Array<{ slug: string; flamingoOrgId: string }>>;
  /** Optional clock override for deterministic TTL tests. */
  now?: () => number;
}

/**
 * Resolve `<orgSlug>` to its Flamingo `orgId` (`tnt_...`) without any global registry DO:
 * maintains one isolate-wide Bouncer org-slug snapshot (`slug -> orgId`) per issuer with a
 * minimum relist interval (`MIN_RELIST_INTERVAL_MS`) and request coalescing, so unknown-slug
 * probes never amplify into repeated Bouncer listings.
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

  if (!options?.listOrgs && !env.BOUNCER_ORIGIN_SEED?.trim()) {
    return null;
  }

  const refreshKey = `${issuer}|${primaryOrigin}`;
  let pending = inFlightSnapshots.get(refreshKey);
  if (!pending) {
    const loader = options?.listOrgs
      ? options.listOrgs()
      : listAllBouncerOrgs(env, primaryOrigin);
    pending = loader
      .then((orgs) => {
        const stamp = options?.now ? options.now() : Date.now();
        const slugs = new Map<string, string>();
        for (const org of orgs) {
          const slug = typeof org.slug === "string" ? org.slug.trim().toLowerCase() : "";
          if (!slug || !isValidSlug(slug) || !org.flamingoOrgId) continue;
          slugs.set(slug, org.flamingoOrgId);
        }
        const next: OrgSlugSnapshot = {
          slugs,
          relistAfter: stamp + MIN_RELIST_INTERVAL_MS,
          expiresAt: stamp + POSITIVE_TTL_MS,
        };
        orgSlugSnapshots.set(issuer, next);
        return next;
      })
      .finally(() => {
        inFlightSnapshots.delete(refreshKey);
      });
    inFlightSnapshots.set(refreshKey, pending);
  }

  try {
    const refreshed = await pending;
    return refreshed.slugs.get(orgSlug) ?? null;
  } catch {
    // Never poison the snapshot on transient upstream failures.
    return null;
  }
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
