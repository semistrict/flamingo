import { existsSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import {
  DEFAULT_APIS_DIR,
  DEFAULT_BINDINGS_DIR,
  DEFAULT_RULES_FILENAME,
  parseJsonc,
  PROJECT_MANIFEST_FILENAMES,
  type SiteThemeMode,
} from "@flamingo/protocol";
import type { LocalResolvedSitePage } from "./runtime/load-worker.ts";

/**
 * Direct local-directory site serving and in-process config loading/watching for `@flamingo/emulator`.
 *
 * - Static files under `pagesDir` are read straight from disk on every request (zero DB/Git upload on save).
 * - Declarative config (`flamingo.rules`, `flamingo.jsonc`, `apis/*.jsonc`) is loaded in-process via
 *   `DatabaseDO.commitSiteFiles`, and watched ONLY on config paths (never `dist/` or `pages.dir`).
 */

const STATIC_ASSET_EXTENSIONS = new Set([
  "js",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "jsx",
  "css",
  "map",
  "json",
  "xml",
  "txt",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "ico",
  "bmp",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "wasm",
  "pdf",
  "zip",
  "gz",
  "mp3",
  "mp4",
  "webm",
  "ogg",
  "wav",
  "csv",
]);

const DEFAULT_IGNORES_LOWER = new Set(["node_modules", "thumbs.db", ".ds_store"]);

function normalizeSiteRoute(rawRoute: string): string | null {
  const withoutQuery = (rawRoute.split(/[?#]/, 1)[0] ?? "").trim();
  const collapsed = `/${withoutQuery.replace(/^\/+/, "")}`.replace(/\/{2,}/g, "/");
  const trimmed = collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
  for (const seg of trimmed.split("/").filter(Boolean)) {
    if (seg === "." || seg === "..") return null;
  }
  return trimmed || "/";
}

function inferSiteContentType(route: string): string {
  const lower = route.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm") || lower === "/") return "text/html; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return "application/javascript; charset=utf-8";
  }
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".json") || lower.endsWith(".map")) return "application/json; charset=utf-8";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".avif")) return "image/avif";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".ico")) return "image/x-icon";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".woff2")) return "font/woff2";
  if (lower.endsWith(".woff")) return "font/woff";
  if (lower.endsWith(".ttf")) return "font/ttf";
  if (lower.endsWith(".otf")) return "font/otf";
  if (lower.endsWith(".wasm")) return "application/wasm";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".xml")) return "application/xml; charset=utf-8";
  if (lower.endsWith(".txt") || lower.endsWith(".md") || lower.endsWith(".csv")) {
    return "text/plain; charset=utf-8";
  }
  if (lower.endsWith(".mp4")) return "video/mp4";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  return "application/octet-stream";
}

function isTextContentType(contentType: string): boolean {
  const mime = contentType.split(";", 1)[0]!.trim().toLowerCase();
  return (
    mime.startsWith("text/") ||
    mime === "application/javascript" ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "image/svg+xml"
  );
}

function hasStaticAssetExtension(route: string): boolean {
  const lastSegment = route.slice(route.lastIndexOf("/") + 1);
  const dotIdx = lastSegment.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === lastSegment.length - 1) return false;
  return STATIC_ASSET_EXTENSIONS.has(lastSegment.slice(dotIdx + 1).toLowerCase());
}

function extractHtmlTitle(html: string): string | undefined {
  const match = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(html);
  const title = match?.[1]?.trim();
  return title || undefined;
}

function isIgnoredSegment(relPosix: string, extraIgnores: readonly string[]): boolean {
  const parts = relPosix.split("/").filter(Boolean);
  for (const part of parts) {
    if (part.startsWith(".") || DEFAULT_IGNORES_LOWER.has(part.toLowerCase())) return true;
  }
  const leaf = parts[parts.length - 1] ?? "";
  for (const pattern of extraIgnores) {
    if (!pattern) continue;
    if (leaf === pattern || relPosix === pattern || relPosix.startsWith(`${pattern}/`)) return true;
    if (pattern.startsWith("*.") && leaf.endsWith(pattern.slice(1))) return true;
  }
  return false;
}

interface LocalSiteOptions {
  spa: boolean;
  hideChrome: boolean;
  comments: boolean;
  presence: boolean;
  theme?: SiteThemeMode;
  ignore: string[];
  redirects?: Record<string, string>;
}

async function readManifestObject(projectDir: string): Promise<{
  filename: string;
  rawText: string;
  obj: Record<string, unknown>;
} | null> {
  for (const filename of PROJECT_MANIFEST_FILENAMES) {
    const abs = join(projectDir, filename);
    if (!existsSync(abs)) continue;
    try {
      const rawText = await readFile(abs, "utf8");
      const parsed = parseJsonc(rawText, filename);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { filename, rawText, obj: parsed as Record<string, unknown> };
      }
    } catch {
      return null;
    }
  }
  return null;
}

function parseRedirects(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, string> = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const from = typeof (item as { from?: unknown }).from === "string" ? normalizeSiteRoute((item as { from: string }).from) : null;
      const to = typeof (item as { to?: unknown }).to === "string" ? normalizeSiteRoute((item as { to: string }).to) : null;
      if (from && to && from !== to) out[from] = to;
    }
  } else {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v !== "string") continue;
      const from = normalizeSiteRoute(k);
      const to = normalizeSiteRoute(v);
      if (from && to && from !== to) out[from] = to;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

async function readLocalSiteOptions(projectDir?: string): Promise<LocalSiteOptions> {
  const defaults: LocalSiteOptions = { spa: true, hideChrome: false, comments: true, presence: true, ignore: [] };
  if (!projectDir) return defaults;
  const manifest = await readManifestObject(projectDir);
  if (!manifest) return defaults;
  const siteCfg =
    manifest.obj.site && typeof manifest.obj.site === "object" && !Array.isArray(manifest.obj.site)
      ? (manifest.obj.site as Record<string, unknown>)
      : null;
  if (!siteCfg) return defaults;
  return {
    spa: siteCfg.spa !== false,
    hideChrome: siteCfg.hideChrome === true,
    comments: siteCfg.comments !== false,
    presence: siteCfg.presence !== false,
    theme:
      siteCfg.theme === "none" || siteCfg.theme === "flamingo" || siteCfg.theme === "inherit"
        ? siteCfg.theme
        : undefined,
    ignore: Array.isArray(siteCfg.ignore)
      ? siteCfg.ignore.filter((v): v is string => typeof v === "string")
      : [],
    redirects: parseRedirects(siteCfg.redirects),
  };
}

async function tryStatFile(absPath: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const info = await stat(absPath);
    if (!info.isFile()) return null;
    return { size: info.size, mtimeMs: info.mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Resolve a hosted site route straight from `pagesDir` on disk (zero DB/Git upload on save).
 */
export async function resolveLocalSitePageFromDir(options: {
  siteDir: string;
  projectDir?: string;
  siteName: string;
  route: string;
  viewerIsOwner: boolean;
}): Promise<LocalResolvedSitePage | null> {
  const cleanRoute = normalizeSiteRoute(options.route);
  if (!cleanRoute) return null;

  const siteOpts = await readLocalSiteOptions(options.projectDir);
  const redirectTarget = siteOpts.redirects?.[cleanRoute];
  if (redirectTarget) {
    return {
      pageId: cleanRoute,
      route: redirectTarget,
      redirectTo: redirectTarget,
      databaseName: options.siteName,
      contentType: inferSiteContentType(redirectTarget),
      cacheControl: "no-store",
      etag: "",
    };
  }

  const root = resolve(options.siteDir);
  const candidates =
    cleanRoute === "/"
      ? ["/index.html"]
      : [cleanRoute, `${cleanRoute}.html`, `${cleanRoute}/index.html`];

  const tryCandidate = async (
    candidate: string,
  ): Promise<{ route: string; abs: string; stat: { size: number; mtimeMs: number } } | null> => {
    const rel = candidate.replace(/^\/+/, "");
    if (!rel || isIgnoredSegment(rel, siteOpts.ignore)) return null;
    const abs = resolve(root, rel);
    if (abs !== root && !abs.startsWith(`${root}${sep}`)) return null;
    const stat = await tryStatFile(abs);
    if (!stat) return null;
    return { route: candidate, abs, stat };
  };

  let matched: { route: string; abs: string; stat: { size: number; mtimeMs: number } } | null = null;
  for (const candidate of candidates) {
    matched = await tryCandidate(candidate);
    if (matched) break;
  }

  if (!matched && siteOpts.spa && !hasStaticAssetExtension(cleanRoute)) {
    matched = await tryCandidate("/index.html");
  }

  if (!matched) return null;

  const { route: matchedRoute, abs: matchedAbs, stat: matchedStat } = matched;
  const contentType = inferSiteContentType(matchedRoute);
  const etag = `"local-${Math.trunc(matchedStat.mtimeMs)}-${matchedStat.size}"`;
  const themeMode: SiteThemeMode | undefined =
    siteOpts.theme === "none" || siteOpts.theme === "flamingo" ? siteOpts.theme : undefined;

  const base: Omit<LocalResolvedSitePage, "body" | "bodyBytes" | "title"> = {
    pageId: matchedRoute,
    route: matchedRoute === "/index.html" ? "/" : matchedRoute,
    databaseName: options.siteName,
    contentType,
    cacheControl: "no-store",
    etag,
    viewerIsOwner: options.viewerIsOwner,
    ...(siteOpts.hideChrome ? { hideChrome: true } : {}),
    ...(siteOpts.comments === false ? { comments: false } : {}),
    ...(siteOpts.presence === false ? { presence: false } : {}),
    ...(themeMode ? { themeMode } : {}),
  };

  const buf = await readFile(matchedAbs);
  if (isTextContentType(contentType)) {
    const text = buf.toString("utf8");
    const title = contentType.toLowerCase().includes("text/html") ? extractHtmlTitle(text) : undefined;
    return {
      ...base,
      ...(title ? { title } : {}),
      body: text,
    };
  }

  const copy = new Uint8Array(new ArrayBuffer(buf.byteLength));
  copy.set(buf);
  return {
    ...base,
    bodyBytes: copy,
  };
}

function safeRelativePosix(root: string, abs: string): string | null {
  const resolvedRoot = resolve(root);
  const resolvedAbs = resolve(abs);
  if (resolvedAbs !== resolvedRoot && !resolvedAbs.startsWith(`${resolvedRoot}${sep}`)) return null;
  const rel = relative(resolvedRoot, resolvedAbs).split(sep).join("/");
  if (!rel || rel.startsWith("..")) return null;
  return rel;
}

/**
 * Collect declarative config files (`flamingo.jsonc`, `flamingo.rules`, `apis/*.jsonc`) from
 * `projectDir` for in-process activation via `DatabaseDO.commitSiteFiles`.
 *
 * The emulator cannot run code, so stored bindings (`bindings/*.ts`) and the schedules and triggers
 * that call them, and APIs' webhooks, are left out, and named in `skipped`.
 */
export async function collectLocalConfigFiles(projectDir: string): Promise<{
  files: Map<string, string>;
  rulesFilename: string;
  apisDir: string;
  skipped: string[];
}> {
  const root = resolve(projectDir);
  const files = new Map<string, string>();
  const skipped = await listBindingFiles(root);
  const manifestInfo = await readManifestObject(root);
  let rulesRel = DEFAULT_RULES_FILENAME;
  let apisDirRel = DEFAULT_APIS_DIR;

  if (manifestInfo) {
    const obj = { ...manifestInfo.obj };
    if (typeof obj.rules === "string" && obj.rules.trim()) {
      rulesRel = obj.rules.trim().replaceAll("\\", "/").replace(/^\.\//, "");
    }
    if (typeof obj.apis === "string" && obj.apis.trim()) {
      apisDirRel = obj.apis.trim().replaceAll("\\", "/").replace(/^\.\//, "");
    }
    const callers = ["schedules", "triggers"].filter((key) => key in obj);
    const webhooks: string[] = [];
    if (obj.apis && typeof obj.apis === "object" && !Array.isArray(obj.apis)) {
      obj.apis = Object.fromEntries(
        Object.entries(obj.apis).map(([id, api]) => {
          const { text, hadWebhook } = withoutWebhook(JSON.stringify(api), id);
          if (hadWebhook) webhooks.push(`apis.${id}.webhook`);
          return [id, JSON.parse(text)];
        }),
      );
    }
    if ("bindings" in obj || callers.length > 0 || webhooks.length > 0) {
      skipped.push(...[...callers, ...webhooks].map((key) => `${manifestInfo.filename} ${key}`));
      for (const key of ["bindings", ...callers]) delete obj[key];
      files.set("flamingo.jsonc", JSON.stringify(obj, null, 2));
    } else {
      files.set(manifestInfo.filename, manifestInfo.rawText);
    }
  }

  const rulesAbs = resolve(root, rulesRel);
  const safeRulesRel = safeRelativePosix(root, rulesAbs);
  if (safeRulesRel && existsSync(rulesAbs)) {
    const st = await tryStatFile(rulesAbs);
    if (st) {
      files.set(safeRulesRel, await readFile(rulesAbs, "utf8"));
    }
  }

  const apisDirAbs = resolve(root, apisDirRel);
  const safeApisDirRel = safeRelativePosix(root, apisDirAbs);
  if (safeApisDirRel && existsSync(apisDirAbs)) {
    try {
      const entries = await readdir(apisDirAbs, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (!entry.isFile() || entry.name.startsWith(".")) continue;
        const ext = extname(entry.name).toLowerCase();
        if (ext !== ".jsonc" && ext !== ".json") continue;
        const abs = join(apisDirAbs, entry.name);
        const path = `${safeApisDirRel}/${entry.name}`;
        const { text, hadWebhook } = withoutWebhook(await readFile(abs, "utf8"), entry.name);
        if (hadWebhook) skipped.push(`${path} webhook`);
        files.set(path, text);
      }
    } catch {
      // Directory unreadable or vanished between checks.
    }
  }

  return {
    files,
    rulesFilename: basename(rulesRel),
    apisDir: apisDirAbs,
    skipped,
  };
}

/** An API manifest without the webhook that would call a binding; unreadable ones as they are, to be reported when deployed. */
function withoutWebhook(text: string, filename: string): { text: string; hadWebhook: boolean } {
  let parsed: unknown;
  try {
    parsed = parseJsonc(text, filename);
  } catch {
    return { text, hadWebhook: false };
  }
  if (!parsed || typeof parsed !== "object" || !("webhook" in parsed)) return { text, hadWebhook: false };
  const { webhook: _, ...rest } = parsed;
  return { text: JSON.stringify(rest, null, 2), hadWebhook: true };
}

/** The project's stored bindings, as paths relative to it. */
async function listBindingFiles(root: string): Promise<string[]> {
  const names = await readdir(resolve(root, DEFAULT_BINDINGS_DIR)).catch(() => []);
  return names
    .filter((name) => extname(name) === ".ts" && !name.startsWith("."))
    .sort()
    .map((name) => `${DEFAULT_BINDINGS_DIR}/${name}`);
}

/**
 * Watch ONLY declarative config paths (`flamingo.rules`, `flamingo.jsonc`, `flamingo.json`,
 * `apis/`) in `projectDir` — NEVER `dist/` or `pages.dir` so `pages.build` can
 * never self-trigger reloads.
 */
export function watchLocalProjectConfig(
  projectDir: string,
  paths: { rulesFilename: string; apisDir: string },
  onReload: () => Promise<void>,
  debounceMs = 150,
): { close(): void } {
  const root = resolve(projectDir);
  const watchedRootFiles = new Set<string>([
    ...PROJECT_MANIFEST_FILENAMES,
    DEFAULT_RULES_FILENAME,
    paths.rulesFilename,
  ]);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let rerun = false;
  let closed = false;
  const watchers: FSWatcher[] = [];

  const trigger = () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      if (closed) return;
      if (running) {
        rerun = true;
        return;
      }
      running = true;
      try {
        await onReload();
      } finally {
        running = false;
        if (rerun && !closed) {
          rerun = false;
          trigger();
        }
      }
    }, debounceMs);
  };

  if (existsSync(root)) {
    try {
      watchers.push(
        fsWatch(root, { recursive: false }, (_eventType, filename) => {
          if (!filename) return;
          const name = String(filename);
          if (watchedRootFiles.has(name)) {
            trigger();
          }
        }),
      );
    } catch {
      // Non-fatal if OS watcher unavailable.
    }
  }

  if (existsSync(paths.apisDir)) {
    try {
      watchers.push(
        fsWatch(paths.apisDir, { recursive: false }, (_eventType, filename) => {
          if (filename && String(filename).startsWith(".")) return;
          trigger();
        }),
      );
    } catch {
      // Non-fatal if directory watcher unavailable.
    }
  }

  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          // Ignore close errors.
        }
      }
      watchers.length = 0;
    },
  };
}
