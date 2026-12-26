import { isReservedSubdomain, isValidSlug, SLUG_PATTERN } from "@flamingo/protocol";
import type { Env } from "../env.ts";

export type SiteUrlEnv = Pick<Env, "PUBLIC_ORIGIN" | "SITE_SUBDOMAIN_BASE" | "SESSION_COOKIE_DOMAIN">;

export interface FormatSiteUrlInput {
  /** Base origin for path-based URLs (defaults to `env.PUBLIC_ORIGIN` or `""`). */
  origin?: string;
  orgId: string;
  orgSlug?: string | null;
  databaseId: string;
  dbSlug?: string | null;
  /** Optional route within the hosted site (e.g. `"/"`, `"/dashboard"`, `"reports/q1"`). */
  route?: string | null;
}

export interface ResolveDatabaseSiteBaseUrlInput {
  origin: string;
  subdomainBase?: string | null;
  orgId: string;
  orgSlug?: string | null;
  databaseId: string;
  databaseSlug?: string | null;
}

export interface ResolveDatabaseSiteUrlInput extends ResolveDatabaseSiteBaseUrlInput {
  /** Optional route within the hosted site (e.g. `"/"`, `"/dashboard"`, `"reports/q1"`). */
  siteRoute?: string | null;
  /** When explicitly `false`, returns `null` (database has no published site). */
  hasSite?: boolean;
}

export interface ParsedSubdomainHost {
  orgSlug: string;
  baseHost: string;
}

const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * Multi-tenant hosting suffixes and common two-label ccTLD public suffixes that must NEVER
 * be used as a `SITE_SUBDOMAIN_BASE` or `SESSION_COOKIE_DOMAIN` (setting a cookie `Domain`
 * on a public suffix would leak sessions across unrelated sites or be rejected by browsers).
 */
const DISALLOWED_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  // Shared hosting / cloud public suffixes
  "workers.dev",
  "pages.dev",
  "r2.dev",
  "trycloudflare.com",
  "cloudflareaccess.com",
  "vercel.app",
  "netlify.app",
  "fly.dev",
  "onrender.com",
  "herokuapp.com",
  "github.io",
  "gitlab.io",
  "appspot.com",
  "azurewebsites.net",
  "amazonaws.com",
  "cloudfront.net",
  "run.app",
  "web.app",
  "ts.net",
  // Common two-label ccTLD public suffixes
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.nz",
  "co.jp",
  "ne.jp",
  "or.jp",
  "com.br",
  "com.cn",
  "com.sg",
  "co.in",
  "co.kr",
  "com.mx",
  "com.tr",
  "com.tw",
  "com.hk",
  "co.za",
  "co.il",
  "com.ar",
]);

/**
 * Normalize and validate a subdomain base host or cookie domain (e.g. `flamingo.semistrict.com`).
 * Returns `null` for empty values, `localhost`, IP addresses, single-label hosts, invalid
 * DNS hostnames, or known public suffixes.
 */
export function normalizeSubdomainBase(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let value = raw.trim().toLowerCase();
  if (!value) return null;
  // Tolerate accidental scheme / path / port / leading dot in configuration.
  if (value.includes("://")) {
    try {
      value = new URL(value).hostname.toLowerCase();
    } catch {
      return null;
    }
  } else {
    value = value.replace(/^\.+/, "").replace(/\/.*$/, "").replace(/:\d+$/, "").replace(/\.$/, "");
  }
  if (!value || value.length > 253) return null;
  if (value.includes(":") || value.startsWith("[") || IPV4_RE.test(value)) return null;
  if (value === "localhost" || value.endsWith(".localhost") || value.endsWith(".local")) return null;
  if (DISALLOWED_PUBLIC_SUFFIXES.has(value)) return null;

  const labels = value.split(".");
  if (labels.length < 2) return null;
  if (!labels.every((label) => HOST_LABEL_RE.test(label))) return null;
  return value;
}

/**
 * Parse a request hostname against `SITE_SUBDOMAIN_BASE` (e.g. `acme.flamingo.semistrict.com`
 * against `flamingo.semistrict.com`).
 *
 * Returns `null` for:
 * - unconfigured/invalid `subdomainBase`,
 * - the apex host itself (`flamingo.semistrict.com`),
 * - multi-level subdomains (`a.b.flamingo.semistrict.com`),
 * - reserved infrastructure subdomains (`www`, `api`, `auth`, `admin`, `xn--*`, etc.),
 * - invalid slug labels.
 */
export function parseSubdomainHost(
  hostname: string,
  subdomainBase: string | undefined | null,
): ParsedSubdomainHost | null {
  const baseHost = normalizeSubdomainBase(subdomainBase);
  if (!baseHost) return null;

  const normalizedHost = hostname.trim().toLowerCase().replace(/\.$/, "");
  const suffix = `.${baseHost}`;
  if (!normalizedHost.endsWith(suffix) || normalizedHost === baseHost) {
    return null;
  }

  const label = normalizedHost.slice(0, -suffix.length);
  if (!label || label.includes(".")) return null;
  if (!SLUG_PATTERN.test(label) || isReservedSubdomain(label)) return null;

  return { orgSlug: label, baseHost };
}

function normalizeUsableSlug(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const slug = raw.trim().toLowerCase();
  return isValidSlug(slug) ? slug : null;
}

/**
 * Resolve the canonical human-readable base URL (with trailing slash, without route) for a
 * database's hosted site:
 * 1. `https://<orgSlug>.<subdomainBase>/<databaseSlug>/` when `subdomainBase` and both valid
 *    non-reserved slugs are available.
 * 2. `${origin}/s/<orgSlug>/<databaseSlug>/` when both valid non-reserved slugs are available
 *    without a configured subdomain base (zero-config fallback for localhost & self-hosted).
 * 3. `${origin}/sites/<orgId>/<databaseId>/` immutable canonical fallback otherwise.
 */
export function resolveDatabaseSiteBaseUrl(input: ResolveDatabaseSiteBaseUrlInput): string {
  const orgSlug = normalizeUsableSlug(input.orgSlug);
  const dbSlug = normalizeUsableSlug(input.databaseSlug);
  const baseHost = normalizeSubdomainBase(input.subdomainBase);

  if (baseHost && orgSlug && dbSlug) {
    return `https://${orgSlug}.${baseHost}/${dbSlug}/`;
  }

  const baseOrigin = input.origin.trim().replace(/\/+$/, "");
  if (orgSlug && dbSlug) {
    return `${baseOrigin}/s/${orgSlug}/${dbSlug}/`;
  }

  return `${baseOrigin}/sites/${encodeURIComponent(input.orgId)}/${encodeURIComponent(input.databaseId)}/`;
}

/**
 * Resolve the canonical human-readable hosted site URL for a database, or `null` when
 * `hasSite` is explicitly `false`.
 */
export function resolveDatabaseSiteUrl(
  input: ResolveDatabaseSiteUrlInput & { hasSite: true },
): string;
export function resolveDatabaseSiteUrl(input: ResolveDatabaseSiteUrlInput): string | null;
export function resolveDatabaseSiteUrl(input: ResolveDatabaseSiteUrlInput): string | null {
  if (input.hasSite === false) return null;
  const rawRoute = (input.siteRoute ?? "").replace(/^\/+/, "");
  const cleanRoute = rawRoute.replace(/(^|\/)index\.html\/?$/, "$1");
  return `${resolveDatabaseSiteBaseUrl(input)}${cleanRoute}`;
}

/**
 * Format the canonical human-readable hosted site URL for a database:
 * 1. `https://<orgSlug>.<SITE_SUBDOMAIN_BASE>/<dbSlug>/<route>` when `SITE_SUBDOMAIN_BASE` and
 *    both valid non-reserved slugs are available.
 * 2. `${origin}/s/<orgSlug>/<dbSlug>/<route>` when both valid non-reserved slugs are available
 *    without a configured subdomain base (zero-config fallback for localhost & self-hosted).
 * 3. `${origin}/sites/<orgId>/<databaseId>/<route>` immutable canonical fallback otherwise.
 */
export function formatSiteUrl(
  env: Pick<Env, "SITE_SUBDOMAIN_BASE" | "PUBLIC_ORIGIN">,
  input: FormatSiteUrlInput,
): string {
  return resolveDatabaseSiteUrl({
    origin: input.origin ?? env.PUBLIC_ORIGIN ?? "",
    subdomainBase: env.SITE_SUBDOMAIN_BASE,
    orgId: input.orgId,
    orgSlug: input.orgSlug,
    databaseId: input.databaseId,
    databaseSlug: input.dbSlug,
    siteRoute: input.route,
    hasSite: true,
  });
}

/**
 * Resolve the primary (apex) origin for OAuth login redirects and Console links.
 * Never derives a cross-domain origin from untrusted Host headers.
 */
export function resolvePrimaryOrigin(
  env: Pick<Env, "PUBLIC_ORIGIN" | "SITE_SUBDOMAIN_BASE">,
  requestUrl: URL,
): string {
  const configured = env.PUBLIC_ORIGIN?.trim().replace(/\/+$/, "");
  if (configured) return configured;
  const baseHost = normalizeSubdomainBase(env.SITE_SUBDOMAIN_BASE);
  if (baseHost && (requestUrl.hostname.toLowerCase() === baseHost || requestUrl.hostname.toLowerCase().endsWith(`.${baseHost}`))) {
    return `${requestUrl.protocol}//${baseHost}${requestUrl.port ? `:${requestUrl.port}` : ""}`;
  }
  return requestUrl.origin;
}

/** The origin serving the Console to somebody on `requestUrl`: the apex for an org subdomain, otherwise the same one. */
export function consoleOriginFor(
  env: Pick<Env, "PUBLIC_ORIGIN" | "SITE_SUBDOMAIN_BASE">,
  requestUrl: URL,
): string {
  return parseSubdomainHost(requestUrl.hostname, env.SITE_SUBDOMAIN_BASE)
    ? resolvePrimaryOrigin(env, requestUrl)
    : requestUrl.origin;
}

/* ----------------------------- Subdomain Session Cookie Domain ----------------------------- */

/**
 * Resolve the shared session cookie domain passed to `@bouncer/client`'s `web.cookieDomain`
 * when `SESSION_COOKIE_DOMAIN` or `SITE_SUBDOMAIN_BASE` is configured on HTTPS.
 * Returns `null` on plain HTTP, `localhost`, IP addresses, public suffixes, or hosts that
 * are not equal to or a subdomain of the configured domain.
 */
export function resolveSessionCookieDomain(
  env: Pick<Env, "SESSION_COOKIE_DOMAIN" | "SITE_SUBDOMAIN_BASE">,
  url: URL,
): string | null {
  if (url.protocol !== "https:") return null;
  const candidate = env.SESSION_COOKIE_DOMAIN?.trim() || env.SITE_SUBDOMAIN_BASE?.trim();
  const domain = normalizeSubdomainBase(candidate);
  if (!domain) return null;
  const host = url.hostname.toLowerCase();
  if (host !== domain && !host.endsWith(`.${domain}`)) return null;
  return domain;
}
