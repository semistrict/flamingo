import { FlamingoError } from "@flamingo/protocol";
import { jsonError } from "../http.ts";
import { SANDBOX_RESOURCE_HEADERS } from "./security.ts";

/**
 * `/fonts/*`: Google Fonts for sandboxed pages, which cannot reach other hosts. Mirrors the
 * Google Fonts URL layout under `/fonts`:
 * - `/fonts/css2?family=...` (and the older `/fonts/css` and `/fonts/icon`): the stylesheet,
 *   its font URLs rewritten from `https://fonts.gstatic.com/...` to `/fonts/...`.
 * - `/fonts/s/<family>/<version>/<file>` and `/fonts/l/font?kit=...` (`text=` subsets): the
 *   font files themselves.
 * Viewers' requests never reach Google, so Google never sees who views a page.
 */
export const FONTS_CSS_UPSTREAM = "https://fonts.googleapis.com";
export const FONTS_FILE_UPSTREAM = "https://fonts.gstatic.com";

/**
 * Google picks the font format by `User-Agent`. Always ask as a current browser (WOFF2 with
 * `unicode-range` subsets, which every browser that runs a hosted page supports), so one
 * edge-cached response serves every viewer.
 */
export const FONTS_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const CSS_PATHS = new Set(["/fonts/css", "/fonts/css2", "/fonts/icon"]);
const FONT_FILE_PATH_RE = /^\/fonts\/s\/[a-z0-9][\w-]*(\/[\w.-]+)+$/i;
const FONT_KIT_PATH = "/fonts/l/font";

/** Files opened directly as documents must not run as Flamingo. */
const FONT_DOCUMENT_CSP = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'";
const FORWARDED_HEADERS = ["content-type", "cache-control", "etag", "last-modified"];

function rewriteFontUrls(css: string): string {
  return css.replaceAll(`${FONTS_FILE_UPSTREAM}/`, "/fonts/");
}

function invalidFontPath(message: string, hint: string): Response {
  return jsonError(new FlamingoError("INVALID_QUERY", message, { hint }), SANDBOX_RESOURCE_HEADERS);
}

interface GoogleFontsRequest {
  /** Never one of the viewer's headers: the edge cache must not vary on them. */
  accept?: string;
  rewriteText?: (text: string) => string;
}

/** Fetch `upstreamUrl` (cached at the edge) and answer with headers that suit a sandboxed page. */
async function fetchGoogleFonts(request: Request, upstreamUrl: string, { accept, rewriteText }: GoogleFontsRequest = {}): Promise<Response> {
  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl, {
      method: request.method,
      headers: { "User-Agent": FONTS_USER_AGENT, ...(accept ? { Accept: accept } : {}) },
      cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 86_400, "404": 60, "500-599": 0 } },
    });
  } catch (err) {
    return jsonError(new FlamingoError("UPSTREAM_UNAVAILABLE", `Google Fonts could not be reached: ${String(err)}`), SANDBOX_RESOURCE_HEADERS);
  }
  const headers = new Headers(SANDBOX_RESOURCE_HEADERS);
  headers.set("Content-Security-Policy", FONT_DOCUMENT_CSP);
  for (const name of FORWARDED_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (request.method === "HEAD") return new Response(null, { status: upstream.status, headers });
  const body = rewriteText && upstream.ok ? rewriteText(await upstream.text()) : upstream.body;
  return new Response(body, { status: upstream.status, headers });
}

export async function handleFontsRequest(request: Request, url: URL): Promise<Response | null> {
  if (!url.pathname.startsWith("/fonts/")) return null;
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const upstreamPath = url.pathname.slice("/fonts".length);

  if (CSS_PATHS.has(url.pathname)) {
    if (!url.searchParams.has("family")) {
      return invalidFontPath(
        `'${url.pathname}' needs a ?family= query.`,
        "Use Google Fonts' embed URL with https://fonts.googleapis.com replaced by /fonts, e.g. /fonts/css2?family=Inter:wght@400;700&display=swap.",
      );
    }
    return fetchGoogleFonts(request, `${FONTS_CSS_UPSTREAM}${upstreamPath}${url.search}`, {
      accept: "text/css,*/*;q=0.1",
      rewriteText: rewriteFontUrls,
    });
  }

  const isFontFile = FONT_FILE_PATH_RE.test(url.pathname) && !url.pathname.includes("..");
  if (isFontFile || url.pathname === FONT_KIT_PATH) {
    return fetchGoogleFonts(request, `${FONTS_FILE_UPSTREAM}${upstreamPath}${isFontFile ? "" : url.search}`);
  }

  return invalidFontPath(
    `'${url.pathname}' is not a Google Fonts path.`,
    "Load a stylesheet from /fonts/css2?family=<Family>; its font files are served from /fonts/s/... automatically.",
  );
}
