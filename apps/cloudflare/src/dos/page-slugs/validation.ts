import {
  appendSlugSuffix,
  FlamingoError,
  MAX_SLUG_LENGTH,
  SLUG_PATTERN,
} from "@flamingo/protocol";

export const MAX_PAGE_TITLE_LENGTH = 200;

/**
 * Only internal Flamingo site/sandbox route prefixes are reserved as page slugs.
 * Page slugs live under the database's base URL, so ordinary words like `settings`,
 * `docs`, `admin`, `help`, `status`, `billing`, `login`, `teams`, and `about` are allowed.
 */
const RESERVED_PAGE_SLUGS: ReadonlySet<string> = new Set([
  "__flamingo",
  "sandbox",
]);

const UNSAFE_ROUTE_ENCODED_RE = /%(?:2e|2f|5c|00)/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function routeKeysFor(route: string): string[] {
  if (route === "/") return ["/", "/index.html"];
  if (route === "/index.html") return ["/index.html", "/"];
  return [route];
}

export function isUnsetPatchValue(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).$unset === true
  );
}

/** True when `slug` collides with an internal Flamingo site/sandbox prefix. */
export function isReservedPageSlug(slug: string): boolean {
  const normalized = slug.trim().toLowerCase();
  if (!normalized) return false;
  return RESERVED_PAGE_SLUGS.has(normalized);
}

/** True when `slug` matches {@link SLUG_PATTERN} and is not an internal page prefix. */
export function isValidPageSlug(slug: string): boolean {
  return typeof slug === "string" && SLUG_PATTERN.test(slug) && !isReservedPageSlug(slug);
}

/** Validate and normalize a user-supplied page slug. */
export function validatePageSlugInput(rawSlug: string): string {
  const slug = rawSlug.trim().toLowerCase();
  if (isReservedPageSlug(slug)) {
    const cleanBase = slug.replace(/^_+/, "") || "page";
    throw new FlamingoError("INVALID_QUERY", `The page slug '${slug}' is reserved by Flamingo.`, {
      details: { slug },
      hint: `Choose a different page slug (for example, '${appendSlugSuffix(cleanBase, "page")}').`,
    });
  }
  if (!SLUG_PATTERN.test(slug)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid page slug '${rawSlug}': must be 1-${MAX_SLUG_LENGTH} lowercase letters, digits, or hyphens, starting and ending with a letter or digit.`,
      {
        details: { slug: rawSlug },
        hint: "Use lowercase letters, numbers, and hyphens only (for example, 'q4-roadmap' or 'meeting-notes').",
      },
    );
  }
  return slug;
}

/** Convert an arbitrary page title into a clean, non-reserved page slug. */
export function slugifyPageTitle(title: string): string {
  const ascii = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  let slug = ascii
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, "");

  if (!slug) {
    slug = "page";
  }

  if (isReservedPageSlug(slug)) {
    slug = appendSlugSuffix(slug, "page");
  }

  if (!isValidPageSlug(slug)) {
    slug = "page";
  }

  return slug;
}

/** Normalize a page route: collapse repeated slashes, ensure leading `/`, strip trailing `/` except `"/"`. */
export function normalizePageRoute(rawRoute: string): string {
  const collapsed = rawRoute.trim().replace(/\/{2,}/g, "/");
  if (!collapsed || collapsed === "/") return "/";
  const withLeading = collapsed.startsWith("/") ? collapsed : `/${collapsed}`;
  const stripped = withLeading.replace(/\/+$/g, "");
  return stripped || "/";
}

/**
 * Validate and normalize a user-supplied page route.
 * Rejects empty routes, path traversal segments (`.` / `..`), hidden/dotfile segments (starting with `.`),
 * backslashes, encoded traversal/separators (`%2e`, `%2f`, `%5c`, `%00`), query strings, hash fragments,
 * control characters, and internal Flamingo system prefixes (`/__flamingo`, `/sandbox`).
 */
export function validateSafePageRoute(rawRoute: string): string {
  if (CONTROL_CHAR_RE.test(rawRoute)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid page route '${rawRoute}': control characters are not allowed.`,
      {
        details: { route: rawRoute },
        hint: "Provide a clean URL path such as '/' or '/docs/getting-started'.",
      },
    );
  }
  const trimmed = rawRoute.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Page 'route' must not be empty.", {
      hint: "Provide a route such as '/' or '/about'.",
    });
  }
  if (
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    UNSAFE_ROUTE_ENCODED_RE.test(trimmed)
  ) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid page route '${rawRoute}': backslashes, query strings, fragments, and encoded path separators are not allowed.`,
      {
        details: { route: rawRoute },
        hint: "Provide a clean URL path such as '/' or '/docs/getting-started'.",
      },
    );
  }

  const normalized = normalizePageRoute(trimmed);
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((seg) => seg === "." || seg === "..")) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid page route '${rawRoute}': relative path segments ('.' or '..') are not allowed.`,
      {
        details: { route: rawRoute },
        hint: "Provide an absolute page path without '.' or '..' segments.",
      },
    );
  }
  const dotSegment = segments.find((seg) => seg.startsWith("."));
  if (dotSegment !== undefined) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid page route '${rawRoute}': hidden/dotfile segment '${dotSegment}' is not allowed.`,
      {
        details: { route: rawRoute, segment: dotSegment },
        hint: "Avoid path segments starting with '.' (such as '.git', '.envrc', or '.vscode') in page routes.",
      },
    );
  }

  const firstSegment = segments[0]?.toLowerCase();
  if (firstSegment && (isReservedPageSlug(firstSegment) || firstSegment.startsWith("__flamingo"))) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid page route '${rawRoute}': '/${firstSegment}' is reserved by Flamingo.`,
      {
        details: { route: rawRoute, prefix: `/${firstSegment}` },
        hint: "Choose a route outside Flamingo's reserved '/__flamingo' and '/sandbox' prefixes.",
      },
    );
  }

  return normalized;
}

/** True for site root routes (`"/"` or `"/index.html"`). */
export function isRootRoute(route: string): boolean {
  const normalized = normalizePageRoute(route);
  return normalized === "/" || normalized === "/index.html";
}

/** Validate and trim an optional page `title`. Empty/whitespace-only strings normalize to `undefined`. */
export function normalizePageTitle(rawTitle: unknown): string | undefined {
  if (rawTitle === undefined) return undefined;
  if (typeof rawTitle !== "string") {
    throw new FlamingoError("INVALID_QUERY", "Page 'title' must be a string.", {
      hint: `Provide a string title up to ${MAX_PAGE_TITLE_LENGTH} characters, or omit 'title'.`,
    });
  }
  const trimmed = rawTitle.trim();
  if (trimmed.length > MAX_PAGE_TITLE_LENGTH) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Page 'title' must be at most ${MAX_PAGE_TITLE_LENGTH} characters (received ${trimmed.length}).`,
      {
        details: { maxLength: MAX_PAGE_TITLE_LENGTH, length: trimmed.length },
        hint: `Shorten the page title to ${MAX_PAGE_TITLE_LENGTH} characters or fewer.`,
      },
    );
  }
  return trimmed.length > 0 ? trimmed : undefined;
}

export function assertRouteConsistentWithSlug(slug: string, rawRoute: string): string {
  const normalizedRoute = validateSafePageRoute(rawRoute);
  if (isRootRoute(normalizedRoute)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `A root page ('/' or '/index.html') cannot also set a custom slug ('${slug}').`,
      {
        details: { route: normalizedRoute, slug },
        hint: "Omit 'slug' for root pages, or omit 'route' / set 'route' to '/" + slug + "'.",
      },
    );
  }
  const expectedRoute = `/${slug}`;
  if (normalizedRoute !== expectedRoute) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Page 'route' ('${normalizedRoute}') and 'slug' ('${slug}') conflict: expected route '${expectedRoute}'.`,
      {
        details: { route: normalizedRoute, slug, expectedRoute },
        hint: `Set 'route' to '${expectedRoute}', or omit 'route' and let 'slug' control the page URL.`,
      },
    );
  }
  return expectedRoute;
}

export function singleSegmentSlugOf(route: string): string | null {
  if (!route.startsWith("/") || route === "/") return null;
  const segment = route.slice(1);
  if (segment.includes("/")) return null;
  return isValidPageSlug(segment) ? segment : null;
}
