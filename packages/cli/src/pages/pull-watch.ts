import { watch as fsWatch } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, posix, relative, resolve, sep } from "node:path";
import {
  FlamingoError,
  type PageThemeMode,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { asExpandedAsset } from "../assets.ts";
import type { FlamingoConnection } from "../connection.ts";
import { collectSiteFiles, isUnsafeLocalPageSegment, listPageRecords } from "./collect.ts";

/* ----------------------------- pages list ----------------------------- */

export interface PageSummary {
  id: string;
  route: string;
  title?: string;
  slug?: string;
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
    const title = typeof data.title === "string" && data.title.trim().length > 0 ? data.title : undefined;
    const slug = typeof data.slug === "string" && data.slug.trim().length > 0 ? data.slug : undefined;
    const contentType = typeof data.contentType === "string" ? data.contentType : "application/octet-stream";
    const asset = asExpandedAsset(data.asset);
    const body = typeof data.body === "string" ? data.body : undefined;
    const theme: PageThemeMode =
      data.theme === "flamingo" || data.theme === "none" ? data.theme : "inherit";
    return {
      id: rec.id,
      route,
      ...(title !== undefined ? { title } : {}),
      ...(slug !== undefined ? { slug } : {}),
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
  if (route.includes("\0") || route.includes("\\")) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Refusing to write unsafe route '${route}': null bytes and backslashes are not allowed.`,
      {
        details: { route },
        hint: "Delete or rename the unsafe page route in flamingo:pages before running 'pages pull'.",
      },
    );
  }
  const clean = route.replace(/^\/+/, "");
  const rawRel = clean === "" || clean.endsWith("/") ? `${clean}index.html` : clean;
  const unsafeRaw = rawRel.split("/").filter(Boolean).find((seg) => isUnsafeLocalPageSegment(seg));
  if (unsafeRaw !== undefined) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Refusing to write unsafe route '${route}': path segment '${unsafeRaw}' is not allowed in local page directories.`,
      {
        details: { route, segment: unsafeRaw },
        hint: "Remove dotfiles (e.g. '.git', '.envrc', '.vscode') and ignored directories (e.g. 'node_modules') from flamingo:pages before running 'pages pull'.",
      },
    );
  }
  const rootAbs = resolve(targetDir);
  const abs = resolve(rootAbs, rawRel);
  const rootPrefix = rootAbs.endsWith(sep) ? rootAbs : `${rootAbs}${sep}`;
  if (abs === rootAbs || !abs.startsWith(rootPrefix)) {
    throw new FlamingoError("INVALID_QUERY", `Refusing to write unsafe route '${route}' outside '${targetDir}'.`);
  }
  const rel = relative(rootAbs, abs).split(sep).join(posix.sep);
  const unsafeRel = rel.split("/").find((seg) => isUnsafeLocalPageSegment(seg));
  if (unsafeRel !== undefined) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Refusing to write unsafe route '${route}': path segment '${unsafeRel}' is not allowed in local page directories.`,
      {
        details: { route, segment: unsafeRel },
        hint: "Remove dotfiles (e.g. '.git', '.envrc', '.vscode') and ignored directories (e.g. 'node_modules') from flamingo:pages before running 'pages pull'.",
      },
    );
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
    return ra.localeCompare(rb) || a.id.localeCompare(b.id);
  });

  // Plan every destination path and detect collisions BEFORE touching disk.
  interface PlannedPull {
    rec: RecordEnvelope;
    route: string;
    rel: string;
    abs: string;
  }
  const plannedPulls: PlannedPull[] = [];
  // Reject aliases before writing, even on hosts with case-sensitive filesystems.
  const collisionKey = (rel: string) => rel.normalize("NFD").toLowerCase().toUpperCase();
  const byRel = new Map<string, PlannedPull[]>();
  for (const rec of sorted) {
    const data = rec.data ?? {};
    const route = typeof data.route === "string" ? data.route : `/${rec.id}`;
    const { rel, abs } = routeToLocalPath(dir, route);
    const entry: PlannedPull = { rec, route, rel, abs };
    plannedPulls.push(entry);
    const key = collisionKey(rel);
    const list = byRel.get(key) ?? [];
    list.push(entry);
    byRel.set(key, list);
  }

  const collisions: Array<{ file: string; pages: Array<{ id: string; route: string }> }> = [];
  for (const list of byRel.values()) {
    if (list.length > 1) {
      collisions.push({
        file: list[0]!.rel,
        pages: list.map((item) => ({ id: item.rec.id, route: item.route })),
      });
    }
  }
  // Also catch file-vs-directory prefix collisions (e.g. "/about" -> "about" and "/about/index.html" -> "about/index.html").
  for (const entry of plannedPulls) {
    const parts = entry.rel.split("/");
    for (let i = 1; i < parts.length; i++) {
      const ancestor = parts.slice(0, i).join("/");
      const ancestorHits = byRel.get(collisionKey(ancestor));
      if (ancestorHits) {
        collisions.push({
          file: ancestor,
          pages: [
            ...ancestorHits.map((item) => ({ id: item.rec.id, route: item.route })),
            { id: entry.rec.id, route: entry.route },
          ],
        });
      }
    }
  }
  if (collisions.length > 0) {
    const summary = collisions
      .map(
        (c) => `  ${c.file} <- ${c.pages.map((p) => `'${p.route}' (${p.id})`).join(", ")}`,
      )
      .join("\n");
    throw new FlamingoError(
      "INVALID_QUERY",
      `Cannot pull pages: multiple flamingo:pages records collide on the same local destination path:\n${summary}`,
      {
        details: { collisions },
        hint: "Delete or rename the colliding record(s) in flamingo:pages (e.g. 'npx @semistrict/flamingo records delete flamingo:pages/<id>') so each page maps to a unique local file, then re-run 'pages pull'.",
      },
    );
  }

  for (const { rec, route, rel, abs } of plannedPulls) {
    const data = rec.data ?? {};
    writtenRel.add(rel);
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
      if (filename && filename.split(/[\\/]/).filter(Boolean).some((part) => isUnsafeLocalPageSegment(part))) {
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
