import { resolve } from "node:path";
import {
  FlamingoError,
  MAX_BATCH_OPS,
  type BatchOperation,
  type ProjectSeedDocument,
} from "@flamingo/protocol";
import type { FlamingoConnection } from "../connection.ts";
import { findSeedFile, loadSeedDocuments } from "./load.ts";

export interface SeedProjectOptions {
  dryRun?: boolean;
  seedPath?: string;
}

export interface SeedProjectResult {
  projectDir: string;
  siteId: string;
  seedPath: string;
  dryRun: boolean;
  created: number;
  skipped: number;
  total: number;
}

/** Insert missing records from `seed.jsonc` / `seed.json` into a live site's database. */
export async function seedProject(
  connection: FlamingoConnection,
  siteId: string,
  dir: string,
  options: SeedProjectOptions = {},
): Promise<SeedProjectResult> {
  const projectDir = resolve(dir);
  const seedPath = options.seedPath ?? (await findSeedFile(projectDir));
  if (!seedPath) {
    throw new FlamingoError(
      "NOT_FOUND",
      `No seed file (seed.jsonc / seed.json) was found in '${projectDir}'.`,
      { hint: "Create seed.jsonc (or set \"seed\" in flamingo.jsonc) before running `flamingo seed` or `flamingo deploy --seed`." },
    );
  }

  const docs = await loadSeedDocuments(seedPath);
  const existingByPath = new Set<string>();
  const collectionsWithIds = [...new Set(docs.filter((d) => d.id).map((d) => d.collection))];
  for (const col of collectionsWithIds) {
    let cursor: string | null = null;
    do {
      const res = (await connection.call("records_query", {
        siteId,
        collection: col,
        limit: 100,
        cursor,
      })) as { records: Array<{ path: string }>; nextCursor: string | null };
      for (const r of res.records) existingByPath.add(r.path);
      cursor = res.nextCursor;
    } while (cursor);
  }

  const docsToCreate: ProjectSeedDocument[] = [];
  let skipped = 0;
  for (const doc of docs) {
    if (doc.id && existingByPath.has(`${doc.collection}/${doc.id}`)) {
      skipped += 1;
    } else {
      docsToCreate.push(doc);
    }
  }

  const dryRun = Boolean(options.dryRun);
  if (!dryRun && docsToCreate.length > 0) {
    const ops: BatchOperation[] = docsToCreate.map((doc) => ({
      op: "create",
      collection: doc.collection,
      ...(doc.id ? { id: doc.id } : {}),
      data: doc.data,
    }));
    for (let i = 0; i < ops.length; i += MAX_BATCH_OPS) {
      await connection.call("records_mutate", { siteId, operations: ops.slice(i, i + MAX_BATCH_OPS) });
    }
  }

  return {
    projectDir,
    siteId,
    seedPath,
    dryRun,
    created: docsToCreate.length,
    skipped,
    total: docs.length,
  };
}
