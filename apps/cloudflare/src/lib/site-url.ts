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
  const cleanRoute = (input.route ?? "").replace(/^\/+/, "");
  const orgSlug = normalizeUsableSlug(input.orgSlug);
  const dbSlug = normalizeUsableSlug(input.dbSlug);
  const baseHost = normalizeSubdomainBase(env.SITE_SUBDOMAIN_BASE);

  if (baseHost && orgSlug && dbSlug) {
    return `https://${orgSlug}.${baseHost}/${dbSlug}/${cleanRoute}`;
  }

  const baseOrigin = (input.origin ?? env.PUBLIC_ORIGIN ?? "").trim().replace(/\/+$/, "");
  if (orgSlug && dbSlug) {
    return `${baseOrigin}/s/${orgSlug}/${dbSlug}/${cleanRoute}`;
  }

  return `${baseOrigin}/sites/${encodeURIComponent(input.orgId)}/${encodeURIComponent(input.databaseId)}/${cleanRoute}`;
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

/* ----------------------------- Subdomain Session Cookies ----------------------------- */

const HOST_SESSION_COOKIE = "__Host-bouncer_session";
const SECURE_SESSION_COOKIE = "__Secure-bouncer_session";
const HOST_IMPERSONATION_COOKIE = "__Host-bouncer_impersonation";
const SECURE_IMPERSONATION_COOKIE = "__Secure-bouncer_impersonation";
const DEFAULT_SCOPED_SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60;

/**
 * Resolve the shared session cookie domain when `SESSION_COOKIE_DOMAIN` or `SITE_SUBDOMAIN_BASE`
 * is configured on HTTPS. Returns `null` on plain HTTP, `localhost`, IP addresses, public suffixes,
 * or hosts that are not equal to or a subdomain of the configured domain.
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

/** Extract a raw cookie value by exact cookie name from a Request's `Cookie` header. */
export function extractRawCookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

/**
 * Rewrite a Bouncer session or impersonation `Set-Cookie` header to a cross-subdomain
 * `__Secure-` cookie scoped to `Domain=.${cookieDomain}` with `Path=/; HttpOnly; SameSite=Lax; Secure`.
 * Returns `null` for non-session cookies (such as OAuth state cookies, which must remain host-only).
 */
export function scopeSetCookieToDomain(setCookieHeader: string, cookieDomain: string): string | null {
  const parts = setCookieHeader.split(";").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const first = parts[0]!;
  const eq = first.indexOf("=");
  if (eq <= 0) return null;

  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1);
  let targetName: string;
  if (name === HOST_SESSION_COOKIE || name === SECURE_SESSION_COOKIE) {
    targetName = SECURE_SESSION_COOKIE;
  } else if (name === HOST_IMPERSONATION_COOKIE || name === SECURE_IMPERSONATION_COOKIE) {
    targetName = SECURE_IMPERSONATION_COOKIE;
  } else {
    return null;
  }

  let maxAgeAttr: string | null = null;
  let expiresAttr: string | null = null;
  for (const attr of parts.slice(1)) {
    const lower = attr.toLowerCase();
    if (lower.startsWith("max-age=")) maxAgeAttr = attr;
    else if (lower.startsWith("expires=")) expiresAttr = attr;
  }

  const out = [`${targetName}=${value}`, "Path=/"];
  if (maxAgeAttr) out.push(maxAgeAttr);
  if (expiresAttr) out.push(expiresAttr);
  out.push("HttpOnly", "SameSite=Lax", "Secure", `Domain=.${cookieDomain}`);
  return out.join("; ");
}

/**
 * Produce the outgoing `Set-Cookie` headers for a response that carries Bouncer session cookies.
 * When a safe cross-subdomain cookie domain is configured on HTTPS, emits `.${cookieDomain}`-scoped
 * `__Secure-bouncer_session` cookies alongside host-only cookies so signing in on the apex host
 * seamlessly authenticates `<orgSlug>.<baseHost>` without weakening host-only apex security.
 */
export function buildSubdomainSetCookies(
  setCookies: readonly string[],
  env: Pick<Env, "SESSION_COOKIE_DOMAIN" | "SITE_SUBDOMAIN_BASE">,
  url: URL,
  opts?: { verifiedHostSessionValue?: string | null; hasScopedSessionCookie?: boolean },
): string[] {
  const cookieDomain = resolveSessionCookieDomain(env, url);
  if (!cookieDomain) return [...setCookies];

  const result: string[] = [];
  let emittedScopedSession = false;
  for (const header of setCookies) {
    result.push(header);
    const scoped = scopeSetCookieToDomain(header, cookieDomain);
    if (scoped && scoped !== header) {
      result.push(scoped);
      if (scoped.startsWith(`${SECURE_SESSION_COOKIE}=`)) {
        emittedScopedSession = true;
      }
    }
  }

  // If the apex request carries a Bouncer-verified host session cookie and no scoped cookie yet,
  // mirror the verified sealed value into a `.${cookieDomain}` cookie so org subdomains work immediately.
  if (!emittedScopedSession && opts?.verifiedHostSessionValue && !opts.hasScopedSessionCookie) {
    result.push(
      `${SECURE_SESSION_COOKIE}=${opts.verifiedHostSessionValue}; Path=/; Max-Age=${DEFAULT_SCOPED_SESSION_MAX_AGE_SEC}; HttpOnly; SameSite=Lax; Secure; Domain=.${cookieDomain}`,
    );
  }

  return result;
}

/**
 * When a safe cross-subdomain cookie domain is active on HTTPS, allow a subdomain request carrying
 * `__Secure-bouncer_session` (or `__Secure-bouncer_impersonation`) to be verified by Bouncer's
 * sealed session reader without letting a subdomain cookie override an existing host-only `__Host-` cookie.
 */
export function withSubdomainSessionCookie(
  request: Request,
  env: Pick<Env, "SESSION_COOKIE_DOMAIN" | "SITE_SUBDOMAIN_BASE">,
  url: URL,
): Request {
  const cookieDomain = resolveSessionCookieDomain(env, url);
  if (!cookieDomain) return request;

  const additions: string[] = [];
  if (!extractRawCookie(request, HOST_SESSION_COOKIE)) {
    const scopedSession = extractRawCookie(request, SECURE_SESSION_COOKIE);
    if (scopedSession) additions.push(`${HOST_SESSION_COOKIE}=${scopedSession}`);
  }
  if (!extractRawCookie(request, HOST_IMPERSONATION_COOKIE)) {
    const scopedImpersonation = extractRawCookie(request, SECURE_IMPERSONATION_COOKIE);
    if (scopedImpersonation) additions.push(`${HOST_IMPERSONATION_COOKIE}=${scopedImpersonation}`);
  }
  if (additions.length === 0) return request;

  const headers = new Headers(request.headers);
  const existing = headers.get("Cookie");
  headers.set("Cookie", existing ? `${existing}; ${additions.join("; ")}` : additions.join("; "));
  return new Request(request, { headers });
}
