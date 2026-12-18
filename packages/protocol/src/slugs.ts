import { z } from "zod";

/** Maximum length of a DNS-safe org or database slug (RFC 1123 label <= 63, capped at 48 for readability). */
export const MAX_SLUG_LENGTH = 48;

/** Lowercase DNS-safe slug: starts and ends with `[a-z0-9]`, hyphens allowed in the middle, max 48 chars. */
export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

/**
 * Reserved subdomains and top-level Flamingo system paths that can never be claimed as an
 * organization subdomain or an application slug.
 *
 * Includes infrastructure subdomains (preventing subdomain takeover / spoofing) and every
 * top-level Worker/Console route prefix so subdomain site URLs (`<org>.<base>/<app>/`)
 * never shadow Flamingo endpoints.
 */
export const RESERVED_SUBDOMAINS: ReadonlySet<string> = new Set([
  // Infrastructure & subdomain takeover prevention
  "www",
  "api",
  "app",
  "console",
  "auth",
  "admin",
  "sync",
  "mcp",
  "docs",
  "static",
  "assets",
  "cdn",
  "status",
  "mail",
  "staging",
  "preview",
  "dev",
  "test",
  "beta",
  "alpha",
  "prod",
  "production",
  "stage",
  "edge",
  "ws",
  "wss",
  "ftp",
  "smtp",
  "imap",
  "pop",
  "ns1",
  "ns2",
  "dns",
  "vpn",
  "ssh",
  "git",
  "localhost",
  "local",
  "internal",
  "system",
  "root",
  "flamingo",
  "bouncer",
  "health",
  "healthz",
  "metrics",
  "security",
  "billing",
  "support",
  "help",
  "legal",
  "privacy",
  "terms",
  "abuse",
  "postmaster",
  "hostmaster",
  "webmaster",

  // Flamingo Worker & Console top-level route prefixes
  "rpc",
  "sites",
  "sandbox",
  "sandbox-ext",
  "s",
  "v1",
  "oauth",
  "settings",
  "templates",
  "inbox",
  "databases",
  "folders",
  "starred",
  "secrets",
  "npm",
  "fonts",
  "well-known",
  "login",
  "logout",
  "callback",
  "org",
  "orgs",
  "teams",
  "extensions",
  "webhooks",
]);

/**
 * Returns true if `slug` is a reserved infrastructure subdomain, top-level Flamingo route,
 * or punycode label (`xn--*`, blocked to prevent IDN homograph subdomain spoofing).
 */
export function isReservedSubdomain(slug: string): boolean {
  const normalized = slug.trim().toLowerCase();
  if (!normalized) return false;
  return RESERVED_SUBDOMAINS.has(normalized) || normalized.startsWith("xn--");
}

/**
 * Returns true if `slug` is a valid lowercase DNS-safe slug matching {@link SLUG_PATTERN}
 * and is not reserved by {@link isReservedSubdomain}.
 */
export function isValidSlug(slug: string): boolean {
  return typeof slug === "string" && SLUG_PATTERN.test(slug) && !isReservedSubdomain(slug);
}

/** Zod schema for a valid, non-reserved DNS-safe slug. */
export const SlugSchema = z
  .string()
  .regex(
    SLUG_PATTERN,
    `Slug must be 1-${MAX_SLUG_LENGTH} lowercase letters, digits, or hyphens, starting and ending with a letter or digit.`,
  )
  .refine((value) => !isReservedSubdomain(value), {
    message: "This slug is reserved by Flamingo.",
  });

/**
 * Append a numeric or string disambiguation suffix (e.g. `2` -> `<base>-2`) while respecting
 * {@link MAX_SLUG_LENGTH} and never leaving a trailing hyphen on the truncated base.
 */
export function appendSlugSuffix(base: string, suffix: string | number): string {
  const cleanSuffix = String(suffix)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleanSuffix) return base;
  const maxBaseLen = Math.max(1, MAX_SLUG_LENGTH - cleanSuffix.length - 1);
  const trimmedBase = base.slice(0, maxBaseLen).replace(/-+$/g, "") || "site";
  return `${trimmedBase}-${cleanSuffix}`;
}

/**
 * Convert an arbitrary human-readable name into a lowercase DNS-safe slug matching
 * {@link SLUG_PATTERN} that is guaranteed never to collide with {@link RESERVED_SUBDOMAINS}.
 */
export function slugifyName(name: string, fallback = "site"): string {
  const safeFallback = isValidSlug(fallback) ? fallback : "site";
  const ascii = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  let slug = ascii
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, "");

  if (!slug) {
    slug = safeFallback;
  }

  if (isReservedSubdomain(slug)) {
    slug = appendSlugSuffix(slug, "site");
  }

  // Final safety check (e.g. if input started with `xn--` even after suffixing)
  if (!isValidSlug(slug)) {
    const withoutPunycode = slug.replace(/^xn--+/, "");
    slug = withoutPunycode && isValidSlug(withoutPunycode) ? withoutPunycode : safeFallback;
  }

  return slug;
}
