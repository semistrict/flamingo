import { readdir, readFile } from "node:fs/promises";
import { extname, join, posix, relative, sep } from "node:path";
import { Asset, type FlamingoClient } from "@flamingo/client";
import { sha256Hex } from "@flamingo/core";
import { RESERVED_PAGES_COLLECTION } from "@flamingo/protocol";

export interface CollectedSiteFile {
  route: string;
  absPath: string;
  bytes: Uint8Array;
  contentType: string;
  isText: boolean;
}

const MIME_BY_EXT: Record<string, { type: string; text: boolean }> = {
  ".html": { type: "text/html; charset=utf-8", text: true },
  ".htm": { type: "text/html; charset=utf-8", text: true },
  ".js": { type: "application/javascript; charset=utf-8", text: true },
  ".mjs": { type: "application/javascript; charset=utf-8", text: true },
  ".css": { type: "text/css; charset=utf-8", text: true },
  ".json": { type: "application/json; charset=utf-8", text: true },
  ".svg": { type: "image/svg+xml", text: true },
  ".txt": { type: "text/plain; charset=utf-8", text: true },
  ".md": { type: "text/markdown; charset=utf-8", text: true },
  ".xml": { type: "application/xml; charset=utf-8", text: true },
  ".png": { type: "image/png", text: false },
  ".jpg": { type: "image/jpeg", text: false },
  ".jpeg": { type: "image/jpeg", text: false },
  ".webp": { type: "image/webp", text: false },
  ".gif": { type: "image/gif", text: false },
  ".ico": { type: "image/x-icon", text: false },
  ".woff2": { type: "font/woff2", text: false },
  ".woff": { type: "font/woff", text: false },
  ".wasm": { type: "application/wasm", text: false },
};

const INLINE_TEXT_MAX_BYTES = 64 * 1024;

export function inferMime(filename: string): { type: string; text: boolean } {
  const ext = extname(filename).toLowerCase();
  return MIME_BY_EXT[ext] ?? { type: "application/octet-stream", text: false };
}

/** Recursively collect static files under `rootDir` (skipping dotfiles/directories). */
export async function collectSiteFiles(rootDir: string): Promise<CollectedSiteFile[]> {
  const results: CollectedSiteFile[] = [];

  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const rel = relative(rootDir, fullPath).split(sep).join(posix.sep);
        const route = `/${rel}`;
        const bytes = new Uint8Array(await readFile(fullPath));
        const mime = inferMime(entry.name);
        results.push({
          route,
          absPath: fullPath,
          bytes,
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
}

export interface PushPagesResult {
  uploaded: number;
  pruned: number;
  routes: string[];
}

/**
 * Push a local static directory into a Flamingo database's `flamingo:pages` collection.
 * Uses deterministic route-derived IDs so repeated pushes update cleanly in place.
 */
export async function pushPagesDirectory(
  client: FlamingoClient,
  dir: string,
  options: PushPagesOptions = {},
): Promise<PushPagesResult> {
  const files = await collectSiteFiles(dir);
  const pagesCol = client.collection(RESERVED_PAGES_COLLECTION);
  const existingPageIds = new Set<string>();

  if (options.prune) {
    let cursor: string | null = null;
    do {
      const page = await pagesCol.query({ limit: 100, cursor });
      for (const rec of page.records) existingPageIds.add(rec.id);
      cursor = page.nextCursor;
    } while (cursor);
  }

  const pushedIds = new Set<string>();
  const routes: string[] = [];

  for (const file of files) {
    const pageId = `pg_${(await sha256Hex(file.route)).slice(0, 20)}`;
    pushedIds.add(pageId);
    routes.push(file.route);

    const useInline =
      !options.alwaysAsset && file.isText && file.bytes.byteLength <= INLINE_TEXT_MAX_BYTES;

    const payload: Record<string, unknown> = {
      route: file.route,
      contentType: file.contentType,
      cacheControl: options.cacheControl ?? "public, max-age=60",
      ...(options.spa && file.route === "/index.html" ? { spaFallback: true } : {}),
      ...(useInline
        ? { body: new TextDecoder().decode(file.bytes) }
        : { asset: Asset.fromBytes(file.bytes, file.route.replace(/^\//, ""), file.contentType) }),
    };

    const existing = await pagesCol.get(pageId);
    if (existing) {
      await pagesCol.update(pageId, payload);
    } else {
      await pagesCol.create(payload, { id: pageId });
    }
  }

  let pruned = 0;
  if (options.prune) {
    for (const staleId of existingPageIds) {
      if (!pushedIds.has(staleId)) {
        await pagesCol.delete(staleId);
        pruned++;
      }
    }
  }

  return { uploaded: files.length, pruned, routes };
}
