import { readdir, readFile } from "node:fs/promises";
import { extname, join, posix, relative, sep } from "node:path";
import { sha256Hex } from "@flamingo/core";
import {
  FlamingoError,
  MAX_BATCH_OPS,
  MAX_PROXY_ASSET_BYTES,
  MAX_QUERY_LIMIT,
  RESERVED_PAGES_COLLECTION,
  type BatchOperation,
  type QueryResponse,
} from "@flamingo/protocol";
import type { FlamingoConnection } from "./connection.ts";

export interface CollectedSiteFile {
  route: string;
  absPath: string;
  bytes: Uint8Array<ArrayBuffer>;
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

/** Fields of a `flamingo:pages` document that hold its content (exactly one is set). */
const CONTENT_FIELDS = ["body", "asset"] as const;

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
}

export interface PushPagesResult {
  uploaded: number;
  pruned: number;
  routes: string[];
}

/** The deterministic page ID of a route, so repeated pushes update pages in place. */
export async function pageIdForRoute(route: string): Promise<string> {
  return `pg_${(await sha256Hex(route)).slice(0, 20)}`;
}

async function listPageIds(connection: FlamingoConnection, databaseId: string): Promise<Set<string>> {
  const ids = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: QueryResponse = await connection.call("records_query", {
      databaseId,
      collection: RESERVED_PAGES_COLLECTION,
      limit: MAX_QUERY_LIMIT,
      cursor,
      select: ["route"],
    });
    for (const record of page.records) ids.add(record.id);
    cursor = page.nextCursor;
  } while (cursor);
  return ids;
}

/** Store a file as an asset (one step below 1 MiB, else a presigned upload) and return its ID. */
async function uploadAsset(
  connection: FlamingoConnection,
  databaseId: string,
  file: CollectedSiteFile,
): Promise<string> {
  const filename = file.route.replace(/^\//, "");
  if (file.bytes.byteLength < MAX_PROXY_ASSET_BYTES) {
    const staged = await connection.call("assets_upload", {
      databaseId,
      filename,
      mimeType: file.contentType,
      contentBase64: Buffer.from(file.bytes).toString("base64"),
    });
    return staged.assetId;
  }
  const intent = await connection.call("assets_upload", {
    databaseId,
    filename,
    mimeType: file.contentType,
    sizeBytes: file.bytes.byteLength,
    sha256: await sha256Hex(file.bytes),
  });
  if ("uploadUrl" in intent && intent.uploadUrl) {
    const failed = (reason: string) =>
      new FlamingoError("ASSET_NOT_UPLOADED", `Uploading ${file.route} to ${new URL(intent.uploadUrl!).host} failed: ${reason}`);
    const res = await fetch(intent.uploadUrl, { method: "PUT", headers: intent.uploadHeaders, body: file.bytes }).catch(
      (err: unknown) => {
        throw failed(err instanceof Error ? err.message : String(err));
      },
    );
    if (!res.ok) throw failed(`HTTP ${res.status}`);
  }
  return intent.assetId;
}

/**
 * Push a local static directory into a database's `flamingo:pages` collection with
 * `records_mutate` (atomic batches), storing binary and large files as assets.
 */
export async function pushPagesDirectory(
  connection: FlamingoConnection,
  databaseId: string,
  dir: string,
  options: PushPagesOptions = {},
): Promise<PushPagesResult> {
  const files = await collectSiteFiles(dir);
  const existing = await listPageIds(connection, databaseId);
  const pushed = new Set<string>();
  const operations: BatchOperation[] = [];

  for (const file of files) {
    const id = await pageIdForRoute(file.route);
    pushed.add(id);
    const inline = !options.alwaysAsset && file.isText && file.bytes.byteLength <= INLINE_TEXT_MAX_BYTES;
    const content = inline
      ? { body: new TextDecoder().decode(file.bytes) }
      : { asset: { $asset: await uploadAsset(connection, databaseId, file) } };
    const data: Record<string, unknown> = {
      route: file.route,
      contentType: file.contentType,
      cacheControl: options.cacheControl ?? "public, max-age=60",
      ...(options.spa && file.route === "/index.html" ? { spaFallback: true } : {}),
      ...content,
    };
    if (existing.has(id)) {
      // An update merges: unset what this push no longer sets.
      for (const field of [...CONTENT_FIELDS, "spaFallback"]) {
        if (!(field in data)) data[field] = { $unset: true };
      }
      operations.push({ op: "update", path: `${RESERVED_PAGES_COLLECTION}/${id}`, data });
    } else {
      operations.push({ op: "create", collection: RESERVED_PAGES_COLLECTION, id, data });
    }
  }

  const stale = options.prune ? [...existing].filter((id) => !pushed.has(id)) : [];
  for (const id of stale) operations.push({ op: "delete", path: `${RESERVED_PAGES_COLLECTION}/${id}` });

  for (let i = 0; i < operations.length; i += MAX_BATCH_OPS) {
    await connection.call("records_mutate", { databaseId, operations: operations.slice(i, i + MAX_BATCH_OPS) });
  }

  return { uploaded: files.length, pruned: stale.length, routes: files.map((f) => f.route) };
}
