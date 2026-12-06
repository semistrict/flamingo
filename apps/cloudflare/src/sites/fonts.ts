import { invalidUpstreamPath, proxyUpstreamResource } from "./upstream.ts";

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

function rewriteFontUrls(css: string): string {
  return css.replaceAll(`${FONTS_FILE_UPSTREAM}/`, "/fonts/");
}

export async function handleFontsRequest(request: Request, url: URL): Promise<Response | null> {
  if (!url.pathname.startsWith("/fonts/")) return null;
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const upstreamPath = url.pathname.slice("/fonts".length);

  if (CSS_PATHS.has(url.pathname)) {
    if (!url.searchParams.has("family")) {
      return invalidUpstreamPath(
        `'${url.pathname}' needs a ?family= query.`,
        "Use Google Fonts' embed URL with https://fonts.googleapis.com replaced by /fonts, e.g. /fonts/css2?family=Inter:wght@400;700&display=swap.",
      );
    }
    return proxyUpstreamResource(request, `${FONTS_CSS_UPSTREAM}${upstreamPath}${url.search}`, {
      upstreamName: "Google Fonts",
      headers: { "User-Agent": FONTS_USER_AGENT, Accept: "text/css,*/*;q=0.1" },
      rewriteText: rewriteFontUrls,
    });
  }

  const isFontFile = FONT_FILE_PATH_RE.test(url.pathname) && !url.pathname.includes("..");
  if (isFontFile || url.pathname === FONT_KIT_PATH) {
    return proxyUpstreamResource(
      request,
      `${FONTS_FILE_UPSTREAM}${upstreamPath}${isFontFile ? "" : url.search}`,
      { upstreamName: "Google Fonts", headers: { "User-Agent": FONTS_USER_AGENT } },
    );
  }

  return invalidUpstreamPath(
    `'${url.pathname}' is not a Google Fonts path.`,
    "Load a stylesheet from /fonts/css2?family=<Family>; its font files are served from /fonts/s/... automatically.",
  );
}
