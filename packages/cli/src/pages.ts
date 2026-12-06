import { watch as fsWatch } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { formatHtmlLintSummary, isHtmlPage, lintPageHtml, sha256Hex, type HtmlLintDiagnostic } from "@flamingo/core";
import {
  FlamingoError,
  MAX_BATCH_OPS,
  MAX_QUERY_LIMIT,
  RESERVED_PAGES_COLLECTION,
  type BatchOperation,
  type PageThemeMode,
  type ProjectPageRouteOverride,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { asExpandedAsset, inferMime, uploadAssetBytes } from "./assets.ts";
import type { FlamingoConnection } from "./connection.ts";

export { inferMime } from "./assets.ts";

export interface CollectedSiteFile {
  route: string;
  absPath: string;
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
  isText: boolean;
}

const INLINE_TEXT_MAX_BYTES = 64 * 1024;
const UPLOAD_CONCURRENCY = 6;
const DEFAULT_IGNORES = new Set(["node_modules", "Thumbs.db", ".DS_Store"]);

/** Fields of a `flamingo:pages` document that hold its content (exactly one is set). */
const CONTENT_FIELDS = ["body", "asset"] as const;

function isIgnoredName(name: string, relPosix: string, extraIgnores: readonly string[]): boolean {
  if (name.startsWith(".") || DEFAULT_IGNORES.has(name)) return true;
  for (const pattern of extraIgnores) {
    if (!pattern) continue;
    if (name === pattern || relPosix === pattern || relPosix.startsWith(`${pattern}/`)) return true;
    if (pattern.startsWith("*.") && name.endsWith(pattern.slice(1))) return true;
  }
  return false;
}

/** Recursively collect static files under `rootDir` (skipping dotfiles, `node_modules`, and optional ignore patterns). */
export async function collectSiteFiles(
  rootDir: string,
  ignore: readonly string[] = [],
): Promise<CollectedSiteFile[]> {
  const results: CollectedSiteFile[] = [];

  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const rel = relative(rootDir, fullPath).split(sep).join(posix.sep);
      if (isIgnoredName(entry.name, rel, ignore)) continue;
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const mime = inferMime(entry.name);
        results.push({
          route: `/${rel}`,
          absPath: fullPath,
          bytes: new Uint8Array(await readFile(fullPath)),
          contentType: mime.type,
          isText: mime.text,
        });
      }
    }
  };

  await walk(rootDir);
  return results;
}

export interface PushPagesOptions {
  spa?: boolean;
  prune?: boolean;
  alwaysAsset?: boolean;
  cacheControl?: string;
  hideChrome?: boolean;
  theme?: PageThemeMode;
  routes?: Record<string, ProjectPageRouteOverride>;
  dryRun?: boolean;
  force?: boolean;
  ignoreHtmlErrors?: boolean;
  ignore?: readonly string[];
  fetch?: typeof globalThis.fetch;
}

export interface PushPagesResult {
  uploaded: number;
  unchanged?: number;
  pruned: number;
  routes: string[];
  prunedRoutes?: string[];
  dryRun?: boolean;
}

/** The deterministic page ID of a route, so repeated pushes update pages in place. */
export async function pageIdForRoute(route: string): Promise<string> {
  return `pg_${(await sha256Hex(route)).slice(0, 20)}`;
}

async function listPageRecords(connection: FlamingoConnection, databaseId: string): Promise<RecordEnvelope[]> {
  const records: RecordEnvelope[] = [];
  let cursor: string | null = null;
  do {
    const page: QueryResponse = await connection.call("records_query", {
      databaseId,
      collection: RESERVED_PAGES_COLLECTION,
      limit: MAX_QUERY_LIMIT,
      cursor,
    });
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}

function isHtmlType(contentType: string): boolean {
  return contentType.toLowerCase().includes("text/html");
}

function isPageUnchanged(
  existing: RecordEnvelope | undefined,
  desired: {
    route: string;
    contentType: string;
    cacheControl: string;
    spaFallback: boolean;
    hideChrome: boolean;
    theme: PageThemeMode;
    inline: boolean;
    body?: string;
    sha256: string;
  },
): boolean {
  const data = existing?.data;
  if (!data || typeof data !== "object") return false;
  if (data.route !== desired.route) return false;
  if (data.contentType !== desired.contentType) return false;
  if (data.cacheControl !== desired.cacheControl) return false;
  if (Boolean(data.spaFallback) !== desired.spaFallback) return false;
  if (Boolean(data.hideChrome) !== desired.hideChrome) return false;
  const existingTheme: PageThemeMode =
    data.theme === "flamingo" || data.theme === "none" ? data.theme : "inherit";
  if (existingTheme !== desired.theme) return false;
  if (desired.inline) {
    return typeof data.body === "string" && data.body === desired.body && data.asset === undefined;
  }
  const asset = asExpandedAsset(data.asset);
  return Boolean(asset && asset.sha256 === desired.sha256 && data.body === undefined);
}

/** Run `worker` over `items` with bounded concurrency, preserving output order. */
async function mapPool<T, R>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const run = async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      out[idx] = await worker(items[idx]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return out;
}

/**
 * Push a local static directory into a database's `flamingo:pages` collection with
 * `records_mutate` (atomic batches), skipping unchanged files and storing binary/large files as assets.
 */
export async function pushPagesDirectory(
  connection: FlamingoConnection,
  databaseId: string,
  dir: string,
  options: PushPagesOptions = {},
): Promise<PushPagesResult> {
  const files = await collectSiteFiles(dir, options.ignore);

  // Pre-flight HTML linting & validation on all HTML pages (runs even in dry-run/diff unless overridden)
  if (!options.ignoreHtmlErrors) {
    const allErrors: Array<{ route: string; errors: HtmlLintDiagnostic[] }> = [];
    for (const file of files) {
      const override = options.routes?.[file.route];
      const contentType = override?.contentType ?? file.contentType;
      if (!isHtmlPage({ contentType, route: file.route })) continue;
      const html = new TextDecoder().decode(file.bytes);
      const lint = lintPageHtml(html);
      if (!lint.valid) {
        allErrors.push({ route: file.route, errors: lint.errors });
      }
    }
    if (allErrors.length > 0) {
      const summary = allErrors.map((e) => formatHtmlLintSummary(e.errors, e.route)).join("\n");
      throw new FlamingoError("INVALID_QUERY", `HTML validation failed:\n${summary}`, {
        details: { pages: allErrors },
        hint: "Fix the HTML lint errors above, or pass --no-lint (or set pages.lint: false in flamingo.jsonc) to override and push anyway.",
      });
    }
  }

  const existingRecords = await listPageRecords(connection, databaseId);
  const existingById = new Map<string, RecordEnvelope>(existingRecords.map((r) => [r.id, r]));
  const pushed = new Set<string>();
  const defaultCacheControl = options.cacheControl ?? "public, max-age=60";

  interface PlannedFile {
    file: CollectedSiteFile;
    id: string;
    contentType: string;
    cacheControl: string;
    inline: boolean;
    body?: string;
    sha256: string;
    spaFallback: boolean;
    hideChrome: boolean;
    theme: PageThemeMode;
    unchanged: boolean;
  }

  const planned: PlannedFile[] = [];
  for (const file of files) {
    const id = await pageIdForRoute(file.route);
    pushed.add(id);
    const override = options.routes?.[file.route];
    const contentType = override?.contentType ?? file.contentType;
    const cacheControl = override?.cacheControl ?? defaultCacheControl;
    const html = isHtmlType(contentType);
    const inline = !options.alwaysAsset && file.isText && file.bytes.byteLength <= INLINE_TEXT_MAX_BYTES;
    const body = inline ? new TextDecoder().decode(file.bytes) : undefined;
    const sha256 = await sha256Hex(file.bytes);
    const spaFallback = override?.spaFallback ?? Boolean(options.spa && file.route === "/index.html");
    const hideChrome = override?.hideChrome ?? Boolean(options.hideChrome && html);
    const theme: PageThemeMode = override?.theme ?? (html ? (options.theme ?? "inherit") : "inherit");
    const unchanged =
      !options.force &&
      isPageUnchanged(existingById.get(id), {
        route: file.route,
        contentType,
        cacheControl,
        spaFallback,
        hideChrome,
        theme,
        inline,
        body,
        sha256,
      });
    planned.push({
      file,
      id,
      contentType,
      cacheControl,
      inline,
      body,
      sha256,
      spaFallback,
      hideChrome,
      theme,
      unchanged,
    });
  }

  const toUpload = planned.filter((p) => !p.unchanged);
  const unchangedCount = planned.length - toUpload.length;
  const stale = options.prune ? [...existingById.keys()].filter((id) => !pushed.has(id)) : [];
  const prunedRoutes = stale.map((id) => {
    const rec = existingById.get(id);
    return typeof rec?.data?.route === "string" ? rec.data.route : `/${id}`;
  });

  if (options.dryRun) {
    return {
      uploaded: toUpload.length,
      ...(unchangedCount > 0 ? { unchanged: unchangedCount } : {}),
      pruned: stale.length,
      routes: toUpload.map((p) => p.file.route),
      ...(prunedRoutes.length > 0 ? { prunedRoutes } : {}),
      dryRun: true,
    };
  }

  // Upload asset-backed files concurrently, then build mutations in deterministic route order.
  const assetIds = await mapPool(toUpload, UPLOAD_CONCURRENCY, async (item) => {
    if (item.inline) return undefined;
    const uploaded = await uploadAssetBytes(connection, databaseId, {
      bytes: item.file.bytes,
      filename: item.file.route.replace(/^\//, ""),
      mimeType: item.contentType,
      fetch: options.fetch,
    });
    return uploaded.assetId;
  });

  const operations: BatchOperation[] = [];
  for (let i = 0; i < toUpload.length; i++) {
    const item = toUpload[i]!;
    const assetId = assetIds[i];
    const content = item.inline ? { body: item.body! } : { asset: { $asset: assetId! } };
    const data: Record<string, unknown> = {
      route: item.file.route,
      contentType: item.contentType,
      cacheControl: item.cacheControl,
      ...(item.spaFallback ? { spaFallback: true } : {}),
      ...(item.hideChrome ? { hideChrome: true } : {}),
      ...(item.theme !== "inherit" ? { theme: item.theme } : {}),
      ...content,
    };
    if (existingById.has(item.id)) {
      // An update merges: unset what this push no longer sets.
      const existingData = existingById.get(item.id)?.data;
      for (const field of [...CONTENT_FIELDS, "spaFallback"]) {
        if (!(field in data)) data[field] = { $unset: true };
      }
      if (!("hideChrome" in data) && existingData && "hideChrome" in existingData) {
        data.hideChrome = { $unset: true };
      }
      if (!("theme" in data) && existingData && "theme" in existingData) {
        data.theme = { $unset: true };
      }
      operations.push({ op: "update", path: `${RESERVED_PAGES_COLLECTION}/${item.id}`, data });
    } else {
      operations.push({ op: "create", collection: RESERVED_PAGES_COLLECTION, id: item.id, data });
    }
  }

  for (const id of stale) operations.push({ op: "delete", path: `${RESERVED_PAGES_COLLECTION}/${id}` });

  for (let i = 0; i < operations.length; i += MAX_BATCH_OPS) {
    await connection.call("records_mutate", {
      databaseId,
      operations: operations.slice(i, i + MAX_BATCH_OPS),
      ...(options.ignoreHtmlErrors ? { ignoreHtmlErrors: true } : {}),
    });
  }

  return {
    uploaded: toUpload.length,
    ...(unchangedCount > 0 ? { unchanged: unchangedCount } : {}),
    pruned: stale.length,
    routes: toUpload.map((p) => p.file.route),
    ...(prunedRoutes.length > 0 ? { prunedRoutes } : {}),
  };
}

/* ----------------------------- pages list ----------------------------- */

export interface PageSummary {
  id: string;
  route: string;
  contentType: string;
  storage: "inline" | "asset";
  sizeBytes: number | null;
  assetId?: string;
  spaFallback: boolean;
  hideChrome: boolean;
  theme: PageThemeMode;
  cacheControl?: string;
  updatedAt: string;
}

export async function listPages(connection: FlamingoConnection, databaseId: string): Promise<PageSummary[]> {
  const records = await listPageRecords(connection, databaseId);
  const pages: PageSummary[] = records.map((rec) => {
    const data = rec.data ?? {};
    const route = typeof data.route === "string" ? data.route : `/${rec.id}`;
    const contentType = typeof data.contentType === "string" ? data.contentType : "application/octet-stream";
    const asset = asExpandedAsset(data.asset);
    const body = typeof data.body === "string" ? data.body : undefined;
    const theme: PageThemeMode =
      data.theme === "flamingo" || data.theme === "none" ? data.theme : "inherit";
    return {
      id: rec.id,
      route,
      contentType,
      storage: asset ? "asset" : "inline",
      sizeBytes: asset ? (asset.sizeBytes ?? null) : body !== undefined ? Buffer.byteLength(body, "utf8") : null,
      ...(asset ? { assetId: asset.$asset } : {}),
      spaFallback: data.spaFallback === true,
      hideChrome: data.hideChrome === true,
      theme,
      ...(typeof data.cacheControl === "string" ? { cacheControl: data.cacheControl } : {}),
      updatedAt: rec.updatedAt,
    };
  });
  pages.sort((a, b) => a.route.localeCompare(b.route));
  return pages;
}

/* ----------------------------- pages pull ----------------------------- */

export interface PullPagesOptions {
  dryRun?: boolean;
  clean?: boolean;
  fetch?: typeof globalThis.fetch;
}

export interface PullPagesResult {
  pulled: number;
  removed: number;
  files: string[];
  dryRun?: boolean;
}

/** Resolve a site route (e.g. `"/"`, `"/assets/app.js"`) safely inside `targetDir`. */
function routeToLocalPath(targetDir: string, route: string): { rel: string; abs: string } {
  const clean = route.replace(/^\/+/, "");
  const rel = clean === "" || clean.endsWith("/") ? `${clean}index.html` : clean;
  const rootAbs = resolve(targetDir);
  const abs = resolve(rootAbs, rel);
  if (abs !== rootAbs && !abs.startsWith(`${rootAbs}${sep}`)) {
    throw new FlamingoError("INVALID_QUERY", `Refusing to write unsafe route '${route}' outside '${targetDir}'.`);
  }
  return { rel, abs };
}

/** Download every page from `flamingo:pages` into a local directory. */
export async function pullPagesDirectory(
  connection: FlamingoConnection,
  databaseId: string,
  dir: string,
  options: PullPagesOptions = {},
): Promise<PullPagesResult> {
  const records = await listPageRecords(connection, databaseId);
  const fetchFn = options.fetch ?? globalThis.fetch;
  const writtenRel = new Set<string>();
  const files: string[] = [];

  const sorted = [...records].sort((a, b) => {
    const ra = typeof a.data?.route === "string" ? a.data.route : a.id;
    const rb = typeof b.data?.route === "string" ? b.data.route : b.id;
    return ra.localeCompare(rb);
  });

  for (const rec of sorted) {
    const data = rec.data ?? {};
    const route = typeof data.route === "string" ? data.route : `/${rec.id}`;
    const { rel, abs } = routeToLocalPath(dir, route);
    writtenRel.add(rel.split(sep).join(posix.sep));
    files.push(rel);

    if (options.dryRun) continue;

    let bytes: Uint8Array;
    if (typeof data.body === "string") {
      bytes = new TextEncoder().encode(data.body);
    } else {
      const asset = asExpandedAsset(data.asset);
      if (!asset?.url) {
        throw new FlamingoError(
          "ASSET_NOT_UPLOADED",
          `Page '${route}' (${rec.id}) has neither inline body nor downloadable asset URL.`,
        );
      }
      const res = await fetchFn(asset.url);
      if (!res.ok) {
        throw new FlamingoError("INTERNAL_ERROR", `Downloading page '${route}' failed with HTTP ${res.status}.`);
      }
      bytes = new Uint8Array(await res.arrayBuffer());
    }

    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, bytes);
  }

  let removed = 0;
  if (options.clean) {
    try {
      const existingLocal = await collectSiteFiles(dir);
      for (const local of existingLocal) {
        const rel = local.route.replace(/^\//, "");
        if (!writtenRel.has(rel)) {
          if (!options.dryRun) await rm(local.absPath, { force: true });
          removed++;
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  return {
    pulled: files.length,
    removed,
    files,
    ...(options.dryRun ? { dryRun: true } : {}),
  };
}

/* ----------------------------- pages push --watch ----------------------------- */

export async function watchPagesDirectory(
  dir: string,
  onSync: () => Promise<void>,
  options: { debounceMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const debounceMs = options.debounceMs ?? 250;
  await onSync();

  return new Promise<void>((resolvePromise, rejectPromise) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let rerun = false;

    const trigger = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(async () => {
        if (running) {
          rerun = true;
          return;
        }
        running = true;
        try {
          await onSync();
        } catch (err) {
          watcher.close();
          rejectPromise(err);
          return;
        } finally {
          running = false;
          if (rerun) {
            rerun = false;
            trigger();
          }
        }
      }, debounceMs);
    };

    const watcher = fsWatch(dir, { recursive: true }, (_eventType, filename) => {
      if (filename && filename.split(sep).some((part) => part.startsWith(".") || DEFAULT_IGNORES.has(part))) {
        return;
      }
      trigger();
    });

    const stop = () => {
      if (timer) clearTimeout(timer);
      watcher.close();
      resolvePromise();
    };

    if (options.signal) {
      if (options.signal.aborted) stop();
      else options.signal.addEventListener("abort", stop, { once: true });
    }
  });
}
