import {
  MAX_BATCH_OPS,
  type BatchOperation,
} from "@flamingo/protocol";
import { uploadAsset } from "../assets.ts";
import type { FlamingoConnection } from "../connection.ts";
import { collectSiteFiles, listPageRecords } from "./collect.ts";
import {
  CONTENT_FIELDS,
  planPush,
  type PushPagesOptions,
  type PushPagesResult,
} from "./push-plan.ts";

export type { PushPagesOptions, PushPagesResult } from "./push-plan.ts";

const LEGACY_PAGES_COLLECTION = "flamingo:pages";
const UPLOAD_CONCURRENCY = 6;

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

  const existingRecords = await listPageRecords(connection, databaseId);
  const { existingById, toUpload, unchangedCount, stale, prunedRoutes } = await planPush(
    files,
    existingRecords,
    options,
  );

  if (options.dryRun) {
    return {
      uploaded: toUpload.length,
      ...(unchangedCount > 0 ? { unchanged: unchangedCount } : {}),
      pruned: stale.length,
      routes: toUpload.map((p) => p.targetRoute),
      ...(prunedRoutes.length > 0 ? { prunedRoutes } : {}),
      dryRun: true,
    };
  }

  // Upload asset-backed files concurrently, then build mutations in deterministic route order.
  const assetIds = await mapPool(toUpload, UPLOAD_CONCURRENCY, async (item) => {
    if (item.inline) return undefined;
    const uploaded = await uploadAsset(connection, databaseId, {
      body: item.file.bytes,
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
      route: item.targetRoute,
      ...(item.title !== undefined ? { title: item.title } : {}),
      ...(item.slug !== undefined ? { slug: item.slug } : {}),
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
      operations.push({ op: "update", path: `${LEGACY_PAGES_COLLECTION}/${item.id}`, data });
    } else {
      operations.push({ op: "create", collection: LEGACY_PAGES_COLLECTION, id: item.id, data });
    }
  }

  for (const id of stale) operations.push({ op: "delete", path: `${LEGACY_PAGES_COLLECTION}/${id}` });

  for (let i = 0; i < operations.length; i += MAX_BATCH_OPS) {
    await connection.call("records_mutate", {
      databaseId,
      operations: operations.slice(i, i + MAX_BATCH_OPS),
    });
  }

  return {
    uploaded: toUpload.length,
    ...(unchangedCount > 0 ? { unchanged: unchangedCount } : {}),
    pruned: stale.length,
    routes: toUpload.map((p) => p.targetRoute),
    ...(prunedRoutes.length > 0 ? { prunedRoutes } : {}),
  };
}
