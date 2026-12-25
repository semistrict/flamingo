import { isCompiled } from "./paths.ts";

/**
 * How requests find a site's files, wherever it is served from: a build, its Git branch, or a
 * project `flamingo dev` runs. Routes and files are written alike here: from the site's root, with
 * a leading slash (`/parts/row.jsx`).
 */

/** Files that are missing when nothing answers their route, rather than a page of the site's own router. */
const STATIC_FILE_EXTENSIONS = new Set(
  (
    "js mjs cjs ts tsx jsx mdx css map json xml txt csv svg png jpg jpeg gif webp avif ico bmp " +
    "woff woff2 ttf otf eot wasm pdf zip gz mp3 mp4 webm ogg wav glb"
  ).split(" "),
);

const JAVASCRIPT = "application/javascript; charset=utf-8";

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  js: JAVASCRIPT,
  mjs: JAVASCRIPT,
  cjs: JAVASCRIPT,
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/plain; charset=utf-8",
  csv: "text/plain; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  ico: "image/x-icon",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
  pdf: "application/pdf",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  glb: "model/gltf-binary",
};

/** The content type of an app's pages, which have no file. */
export const SITE_PAGE_CONTENT_TYPE = CONTENT_TYPES.html!;

/** What a site serves, as far as finding the answer to a route goes. */
export interface ServedSite {
  /** The site is an app, compiled: its page answers where no file does. */
  app: boolean;
  /** `site.spa`: whether `/index.html` answers routes that name no file. An app's page always does. */
  spa?: boolean;
}

/** What may answer a route. */
export interface SiteRouteAnswers {
  /** Files to look for: the first that is there answers. */
  files: string[];
  /** Whether the app's page answers when none of them is there. Otherwise nothing does. */
  app: boolean;
}

/** What answers `route`, as {@link normalizeSiteRoute} returned it. */
export function siteRouteAnswers(route: string, { app, spa = true }: ServedSite): SiteRouteAnswers {
  const files = route === "/" ? [] : [route, `${route}.html`, `${route}/index.html`];
  const isPage = !hasStaticFileExtension(route);
  if (!app && (route === "/" || (spa && isPage))) files.push("/index.html");
  return { files, app: app && isPage };
}

/**
 * The route a request's path names, without its query, its fragment and slashes that say nothing;
 * null when it leads out of the site. Browsers send names with spaces and the like
 * percent-encoded, and files have them as they are.
 */
export function normalizeSiteRoute(path: string): string | null {
  const encoded = (path.split(/[?#]/, 1)[0] ?? "").trim();
  const segments = decodePath(encoded).split("/").filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  return `/${segments.join("/")}`;
}

/** The content type of the file at `route`. In a compiled app, JSX, TypeScript and MDX are JavaScript by now. */
export function siteContentType(route: string, { app }: Pick<ServedSite, "app">): string {
  if (app && isCompiled(route)) return JAVASCRIPT;
  return CONTENT_TYPES[extensionOf(route)] ?? "application/octet-stream";
}

function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    // Not encoded: a file's own name, with a `%` in it.
    return path;
  }
}

function hasStaticFileExtension(route: string): boolean {
  return STATIC_FILE_EXTENSIONS.has(extensionOf(route));
}

/** In lower case; empty for `/v1.`, `/.name` and names without a dot. */
function extensionOf(route: string): string {
  const name = route.slice(route.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}
