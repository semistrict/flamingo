import { isDatabaseOwner } from "@flamingo/core";
import {
  isValidOid,
  parseCommitObject,
  parseTreeObject,
  type GitObject,
  type GitObjectType,
} from "@flamingo/core/git";
import {
  FlamingoError,
  hasScope,
  type AuthContext,
  type PageThemeMode,
  type StoredObjectRef,
  type UsageMetric,
} from "@flamingo/protocol";
import { contentCacheControl } from "../content-cache.ts";
import type { DatabaseObjects } from "./database-objects.ts";

export const DEPLOY_REF = "refs/flamingo/deploy";
export const MAIN_REF = "refs/heads/main";
export const DEPLOY_MANIFEST_FILE = ".flamingo-deploy.json";

export interface ResolvedSitePage {
  pageId: string;
  route: string;
  title?: string;
  /** When matched via a declarative redirect rule, the target route (e.g. `"/new-path"`) to 308 redirect to. */
  redirectTo?: string;
  databaseName: string;
  contentType: string;
  /** Revalidated on every use, or not stored where the site asks (see `contentCacheControl`). */
  cacheControl: string;
  /** Changes whenever the file's content changes (the Git blob OID). */
  etag: string;
  /** Whether the resolved viewer holds database owner privileges (respecting role simulation). */
  viewerIsOwner?: boolean;
  hideChrome?: boolean;
  comments?: boolean;
  themeMode?: PageThemeMode;
  /** UTF-8 text body for inline Git blobs <= 64 KiB. */
  body?: string;
  /** Raw binary body for inline non-UTF-8 Git blobs <= 64 KiB (e.g. small PNG/ICO/WOFF2). */
  bodyBytes?: Uint8Array<ArrayBuffer>;
  /** R2-backed Git blob (> 64 KiB), streamed directly by the Worker with zero DO RAM buffering. */
  object?: StoredObjectRef;
}

export interface DatabaseSiteSummary {
  hasSite: boolean;
  siteRoute: string | null;
  siteUpdatedAt: string | null;
  siteRevision: string | null;
}

export interface GitDeployManifest {
  sourceCommit?: string;
  force?: boolean;
  spa?: boolean;
  hideChrome?: boolean;
  comments?: boolean;
  theme?: PageThemeMode;
  cacheControl?: string;
  redirects?: Record<string, string>;
}

export interface GitSiteFileEntry {
  oid: string;
  size: number;
  contentType: string;
}

export interface GitSiteIndex {
  cacheKey: string;
  commitOid: string;
  treeOid: string;
  source: "deploy" | "branch";
  updatedAt: string;
  files: Map<string, GitSiteFileEntry>;
  manifest: GitDeployManifest;
}

export interface GitSiteServingDeps {
  sql: SqlStorage;
  objects: Pick<DatabaseObjects, "store" | "ref">;
  getHeadRefSync(): string;
  readObject(oid: string): Promise<GitObject | null>;
  assertOrg(auth: AuthContext): { orgId: string; databaseId: string; name: string };
  hydrateAuth(auth: AuthContext): AuthContext;
  ensureQuota(meta: { orgId: string; databaseId: string }, neededOps: number): Promise<void>;
  chargeUsageSync(auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean): number;
}

type GitObjectMetaRow = {
  oid: string;
  type: GitObjectType;
  size: number;
  inline_body: ArrayBuffer | null;
  object_key: string | null;
  object_key_id: string | null;
};

const textDecoder = new TextDecoder();

/** Known static asset extensions that must return 404 rather than SPA-falling back to `/index.html`. */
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

/** Root-level files/directories excluded when serving directly from repo root on `refs/heads/main`. */
const ROOT_FALLBACK_EXCLUDED = new Set([
  "flamingo.json",
  "flamingo.jsonc",
  "flamingo.rules",
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "tsconfig.json",
  "node_modules",
  "bindings",
  "apis",
]);

function bytesFromBody(body: ArrayBuffer | ArrayBufferView): Uint8Array<ArrayBuffer> {
  if (!ArrayBuffer.isView(body)) {
    const copy = new Uint8Array(new ArrayBuffer(body.byteLength));
    copy.set(new Uint8Array(body));
    return copy;
  }
  const copy = new Uint8Array(new ArrayBuffer(body.byteLength));
  copy.set(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  return copy;
}

export function normalizeSiteRoute(rawRoute: string): string | null {
  const withoutQuery = (rawRoute.split(/[?#]/, 1)[0] ?? "").trim();
  const collapsed = `/${withoutQuery.replace(/^\/+/, "")}`.replace(/\/{2,}/g, "/");
  const trimmed = collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
  const segments = trimmed.split("/").filter(Boolean);
  for (const seg of segments) {
    if (seg === "." || seg === "..") return null;
  }
  return trimmed || "/";
}

export function inferSiteContentType(route: string): string {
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

export function isTextContentType(contentType: string): boolean {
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
  const ext = lastSegment.slice(dotIdx + 1).toLowerCase();
  return STATIC_ASSET_EXTENSIONS.has(ext);
}

function extractHtmlTitle(html: string): string | undefined {
  const match = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(html);
  const title = match?.[1]?.trim();
  return title || undefined;
}

/** Strip `//` and `/* ... *\/` comments and trailing commas from JSONC safely (preserving strings). */
export function parseJsonc(raw: string): unknown {
  let out = "";
  let inString = false;
  let escape = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i++;
      if (i < raw.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  const withoutTrailingCommas = out.replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(withoutTrailingCommas);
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

function parseDeployManifest(raw: unknown): GitDeployManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const manifest: GitDeployManifest = {};
  if (typeof obj.sourceCommit === "string" && isValidOid(obj.sourceCommit)) {
    manifest.sourceCommit = obj.sourceCommit;
  }
  if (typeof obj.force === "boolean") manifest.force = obj.force;
  if (typeof obj.spa === "boolean") manifest.spa = obj.spa;
  if (typeof obj.hideChrome === "boolean") manifest.hideChrome = obj.hideChrome;
  if (typeof obj.comments === "boolean") manifest.comments = obj.comments;
  if (obj.theme === "none" || obj.theme === "flamingo" || obj.theme === "inherit") {
    manifest.theme = obj.theme;
  }
  if (typeof obj.cacheControl === "string" && obj.cacheControl.trim()) {
    manifest.cacheControl = obj.cacheControl.trim();
  }
  const redirects = parseRedirects(obj.redirects);
  if (redirects) manifest.redirects = redirects;
  return manifest;
}

/** Read and parse `.flamingo-deploy.json` from a commit's root tree, if present. */
export async function readDeployManifestFromCommit(
  readObject: (oid: string) => Promise<GitObject | null>,
  commitOid: string,
): Promise<GitDeployManifest> {
  const commitObj = await readObject(commitOid);
  if (!commitObj || commitObj.type !== "commit") return {};
  const { tree } = parseCommitObject(commitObj.content);
  if (!tree) return {};
  const rootTreeObj = await readObject(tree);
  if (!rootTreeObj || rootTreeObj.type !== "tree") return {};
  const manifestEntry = parseTreeObject(rootTreeObj.content).find(
    (e) => e.name === DEPLOY_MANIFEST_FILE && isBlobMode(e.mode),
  );
  if (!manifestEntry) return {};
  const manifestBlob = await readObject(manifestEntry.oid);
  if (!manifestBlob || manifestBlob.type !== "blob") return {};
  try {
    return parseDeployManifest(JSON.parse(textDecoder.decode(manifestBlob.content)));
  } catch {
    return {};
  }
}

function parseFlamingoConfig(raw: unknown): { siteDir: string | null; manifest: GitDeployManifest } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { siteDir: null, manifest: {} };
  }
  const obj = raw as Record<string, unknown>;
  const siteCfg = (obj.site && typeof obj.site === "object" && !Array.isArray(obj.site)
    ? obj.site
    : null) as Record<string, unknown> | null;
  const pagesCfg = (obj.pages && typeof obj.pages === "object" && !Array.isArray(obj.pages)
    ? obj.pages
    : null) as Record<string, unknown> | null;

  const rawDir =
    (typeof siteCfg?.dir === "string" ? siteCfg.dir : null) ??
    (typeof pagesCfg?.dir === "string" ? pagesCfg.dir : null) ??
    (typeof obj.pagesDir === "string" ? obj.pagesDir : null);
  const siteDir = rawDir !== null ? rawDir.trim().replace(/^\/+|\/+$/g, "") : null;

  const manifest = parseDeployManifest({
    ...(pagesCfg ?? {}),
    ...(siteCfg ?? {}),
  });
  return { siteDir, manifest };
}

function isTreeMode(mode: string): boolean {
  return mode === "40000" || mode === "040000";
}

function isBlobMode(mode: string): boolean {
  return mode === "100644" || mode === "100755";
}

function isRefRow(deps: Pick<GitSiteServingDeps, "sql">, refName: string): { oid: string; updated_at: string } | null {
  return (
    deps.sql
      .exec<{ oid: string; updated_at: string }>(
        "SELECT oid, updated_at FROM _git_refs WHERE name = ?",
        refName,
      )
      .toArray()[0] ?? null
  );
}

function getBlobSizeSync(sql: SqlStorage, oid: string): number | null {
  const row = sql
    .exec<{ size: number; type: GitObjectType }>("SELECT size, type FROM _git_objects WHERE oid = ?", oid)
    .toArray()[0];
  if (!row || row.type !== "blob") return null;
  return Number(row.size);
}

async function resolveSubtreeOid(
  readObject: (oid: string) => Promise<GitObject | null>,
  rootTreeOid: string,
  subpath: string,
): Promise<string | null> {
  const segments = subpath.split("/").filter(Boolean);
  let currentOid = rootTreeOid;
  for (const seg of segments) {
    const obj = await readObject(currentOid);
    if (!obj || obj.type !== "tree") return null;
    const entry = parseTreeObject(obj.content).find((e) => e.name === seg && isTreeMode(e.mode));
    if (!entry) return null;
    currentOid = entry.oid;
  }
  return currentOid;
}

const MAX_SITE_FILES = 20_000;

async function walkTreeFiles(
  sql: SqlStorage,
  readObject: (oid: string) => Promise<GitObject | null>,
  treeOid: string,
  prefix: string,
  files: Map<string, GitSiteFileEntry>,
  skipRootEntries?: ReadonlySet<string>,
): Promise<void> {
  const obj = await readObject(treeOid);
  if (!obj || obj.type !== "tree") return;
  for (const entry of parseTreeObject(obj.content)) {
    if (!prefix) {
      if (entry.name.startsWith(".git")) continue;
      if (skipRootEntries?.has(entry.name)) continue;
    }
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (isTreeMode(entry.mode)) {
      await walkTreeFiles(sql, readObject, entry.oid, relPath, files);
    } else if (isBlobMode(entry.mode)) {
      if (files.size >= MAX_SITE_FILES) return;
      const size = getBlobSizeSync(sql, entry.oid);
      if (size === null) continue;
      const route = `/${relPath}`;
      files.set(route, {
        oid: entry.oid,
        size,
        contentType: inferSiteContentType(route),
      });
    }
  }
}

/**
 * Load (or reuse cached) Git site route index for this database.
 * Prefers `refs/flamingo/deploy`, falling back to `refs/heads/main` (or `HEAD`).
 */
export async function loadGitSiteIndex(
  deps: Pick<GitSiteServingDeps, "sql" | "getHeadRefSync" | "readObject">,
  cached: GitSiteIndex | null,
): Promise<GitSiteIndex | null> {
  let source: "deploy" | "branch" = "deploy";
  let refRow = isRefRow(deps, DEPLOY_REF);
  if (!refRow) {
    source = "branch";
    refRow = isRefRow(deps, MAIN_REF);
    if (!refRow) {
      const headRef = deps.getHeadRefSync();
      if (headRef && headRef !== MAIN_REF && headRef !== DEPLOY_REF) {
        refRow = isRefRow(deps, headRef);
      }
    }
  }
  if (!refRow || !isValidOid(refRow.oid)) return null;

  const commitObj = await deps.readObject(refRow.oid);
  if (!commitObj || commitObj.type !== "commit") return null;
  const parsedCommit = parseCommitObject(commitObj.content);
  if (!parsedCommit.tree) return null;

  const cacheKey = `${source}:${parsedCommit.tree}`;
  if (cached && cached.cacheKey === cacheKey) {
    if (cached.commitOid === refRow.oid && cached.updatedAt === refRow.updated_at) {
      return cached;
    }
    return {
      ...cached,
      commitOid: refRow.oid,
      updatedAt: refRow.updated_at,
    };
  }

  const rootTreeObj = await deps.readObject(parsedCommit.tree);
  if (!rootTreeObj || rootTreeObj.type !== "tree") return null;
  const rootEntries = parseTreeObject(rootTreeObj.content);

  const files = new Map<string, GitSiteFileEntry>();
  let manifest: GitDeployManifest = {};

  if (source === "deploy") {
    const manifestEntry = rootEntries.find((e) => e.name === DEPLOY_MANIFEST_FILE && isBlobMode(e.mode));
    if (manifestEntry) {
      const manifestBlob = await deps.readObject(manifestEntry.oid);
      if (manifestBlob && manifestBlob.type === "blob") {
        try {
          manifest = parseDeployManifest(JSON.parse(textDecoder.decode(manifestBlob.content)));
        } catch {
          // Ignore malformed manifest; serve tree with default settings.
        }
      }
    }
    await walkTreeFiles(
      deps.sql,
      deps.readObject,
      parsedCommit.tree,
      "",
      files,
      new Set([DEPLOY_MANIFEST_FILE]),
    );
  } else {
    let configuredDir: string | null = null;
    const configEntry =
      rootEntries.find((e) => e.name === "flamingo.jsonc" && isBlobMode(e.mode)) ??
      rootEntries.find((e) => e.name === "flamingo.json" && isBlobMode(e.mode));
    if (configEntry) {
      const configBlob = await deps.readObject(configEntry.oid);
      if (configBlob && configBlob.type === "blob") {
        try {
          const parsed = parseFlamingoConfig(parseJsonc(textDecoder.decode(configBlob.content)));
          configuredDir = parsed.siteDir;
          manifest = parsed.manifest;
        } catch {
          // Ignore malformed flamingo.jsonc; use default discovery.
        }
      }
    }

    if (configuredDir !== null && configuredDir !== "" && configuredDir !== ".") {
      const subTreeOid = await resolveSubtreeOid(deps.readObject, parsedCommit.tree, configuredDir);
      if (subTreeOid) {
        await walkTreeFiles(deps.sql, deps.readObject, subTreeOid, "", files);
      }
    } else if (configuredDir === "" || configuredDir === ".") {
      await walkTreeFiles(deps.sql, deps.readObject, parsedCommit.tree, "", files, ROOT_FALLBACK_EXCLUDED);
    } else {
      const pagesDirEntry = rootEntries.find((e) => e.name === "pages" && isTreeMode(e.mode));
      if (pagesDirEntry) {
        await walkTreeFiles(deps.sql, deps.readObject, pagesDirEntry.oid, "", files);
      } else if (rootEntries.some((e) => e.name === "index.html" && isBlobMode(e.mode))) {
        await walkTreeFiles(deps.sql, deps.readObject, parsedCommit.tree, "", files, ROOT_FALLBACK_EXCLUDED);
      }
    }
  }

  return {
    cacheKey,
    commitOid: refRow.oid,
    treeOid: parsedCommit.tree,
    source,
    updatedAt: refRow.updated_at,
    files,
    manifest,
  };
}

export function computeGitSiteSummary(index: GitSiteIndex | null): DatabaseSiteSummary {
  if (!index || index.files.size === 0) {
    return { hasSite: false, siteRoute: null, siteUpdatedAt: null, siteRevision: null };
  }
  const hasRootHtml = index.files.has("/index.html");
  const otherHtmlRoutes: string[] = [];
  if (!hasRootHtml) {
    for (const [route, entry] of index.files) {
      if (entry.contentType.toLowerCase().includes("text/html")) {
        otherHtmlRoutes.push(route);
      }
    }
  }
  if (!hasRootHtml && otherHtmlRoutes.length === 0) {
    return { hasSite: false, siteRoute: null, siteUpdatedAt: null, siteRevision: null };
  }
  otherHtmlRoutes.sort();
  return {
    hasSite: true,
    siteRoute: hasRootHtml ? "/" : otherHtmlRoutes[0]!,
    siteUpdatedAt: index.updatedAt,
    siteRevision: index.commitOid,
  };
}

export function listGitSitePages(index: GitSiteIndex | null): Array<{ route: string; contentType: string }> {
  if (!index || index.files.size === 0) return [];
  const pages: Array<{ route: string; contentType: string }> = [];
  for (const [route, entry] of index.files) {
    pages.push({ route, contentType: entry.contentType });
  }
  pages.sort((a, b) => a.route.localeCompare(b.route));
  return pages.slice(0, 100);
}

export async function resolveGitSitePage(
  deps: GitSiteServingDeps,
  index: GitSiteIndex | null,
  auth: AuthContext,
  rawRoute: string,
): Promise<ResolvedSitePage | null> {
  const meta = deps.assertOrg(auth);
  if (!hasScope(auth, "data:read")) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "This credential lacks the 'data:read' scope to access this site.", {
      details: { requiredScope: "data:read" },
    });
  }
  const hydrated = deps.hydrateAuth(auth);
  await deps.ensureQuota(meta, 1);

  const cleanRoute = normalizeSiteRoute(rawRoute);
  deps.chargeUsageSync(hydrated, "op.read", 1);
  if (!cleanRoute || !index || index.files.size === 0) return null;

  // Declarative redirects from deploy manifest or flamingo.jsonc
  const redirectTarget = index.manifest.redirects?.[cleanRoute];
  if (redirectTarget) {
    return {
      pageId: cleanRoute,
      route: redirectTarget,
      redirectTo: redirectTarget,
      databaseName: meta.name,
      contentType: inferSiteContentType(redirectTarget),
      cacheControl: "no-store",
      etag: "",
    };
  }

  let matchedRoute: string | null = null;
  let matchedEntry: GitSiteFileEntry | undefined;

  const candidates =
    cleanRoute === "/"
      ? ["/index.html"]
      : [cleanRoute, `${cleanRoute}.html`, `${cleanRoute}/index.html`];

  for (const candidate of candidates) {
    const found = index.files.get(candidate);
    if (found) {
      matchedRoute = candidate;
      matchedEntry = found;
      break;
    }
  }

  // SPA fallback to `/index.html` when enabled and path looks like a page route (not a missing static asset).
  if (!matchedEntry && index.manifest.spa !== false && !hasStaticAssetExtension(cleanRoute)) {
    const rootEntry = index.files.get("/index.html");
    if (rootEntry) {
      matchedRoute = "/index.html";
      matchedEntry = rootEntry;
    }
  }

  if (!matchedEntry || !matchedRoute) return null;

  const row = deps.sql
    .exec<GitObjectMetaRow>(
      "SELECT oid, type, size, inline_body, object_key, object_key_id FROM _git_objects WHERE oid = ?",
      matchedEntry.oid,
    )
    .toArray()[0];
  if (!row || row.type !== "blob") return null;

  const cacheControl = contentCacheControl(index.manifest.cacheControl ?? "no-store");
  const etag = `"${matchedEntry.oid}"`;
  const viewerIsOwner = isDatabaseOwner(hydrated);
  const hideChrome = index.manifest.hideChrome === true;
  const commentsDisabled = index.manifest.comments === false;
  const themeMode: PageThemeMode | undefined =
    index.manifest.theme === "none" || index.manifest.theme === "flamingo"
      ? index.manifest.theme
      : undefined;

  const base: Omit<ResolvedSitePage, "body" | "bodyBytes" | "object" | "title"> = {
    pageId: matchedRoute,
    route: matchedRoute === "/index.html" ? "/" : matchedRoute,
    databaseName: meta.name,
    contentType: matchedEntry.contentType,
    cacheControl,
    etag,
    viewerIsOwner,
    ...(hideChrome ? { hideChrome: true } : {}),
    ...(commentsDisabled ? { comments: false } : {}),
    ...(themeMode ? { themeMode } : {}),
  };

  // Large Git blob (> 64 KiB) in encrypted R2 — stream straight from R2 in the Worker.
  if (row.object_key) {
    const object = await deps.objects.ref({
      object_key: row.object_key,
      object_key_id: row.object_key_id,
    });
    return { ...base, object };
  }

  if (row.inline_body === null) return null;
  const bytes = bytesFromBody(row.inline_body);
  if (isTextContentType(matchedEntry.contentType)) {
    const text = textDecoder.decode(bytes);
    const title = matchedEntry.contentType.toLowerCase().includes("text/html")
      ? extractHtmlTitle(text)
      : undefined;
    return {
      ...base,
      ...(title ? { title } : {}),
      body: text,
    };
  }

  return {
    ...base,
    bodyBytes: bytes,
  };
}
