import path from "node:path";
import type { ActiveRulesBundle, CheckpointRecord, OrgEncryptionConfig } from "@flamingo/protocol";
import { expect, test } from "./support/fixtures.ts";
import {
  bootstrapOrg,
  createDatabase,
  download,
  eventually,
  type ExpandedAsset,
  type Org,
  orgEncryption,
  pseudoRandomBytes,
  query,
  readAll,
  retryWhile,
  rulesGet,
  sha256,
  uploadInline,
  uploadThroughIntent,
  writeRecords,
} from "./support/flamingo.ts";
import { prepareOldVersion, type OldVersion } from "./support/old-version.ts";
import { signInToSite, siteUrl } from "./support/site.ts";
import { WorkerProcess } from "./support/worker-process.ts";

/**
 * The upgrade from the version before every database was encrypted: a database the previous
 * version populated (records in several collections, a full-text entry in the old rules format,
 * files uploaded both ways, a hosted page with a file, an outside API with a `$secret`, a
 * checkpoint) is served by this version from the same state. Asserted through public interfaces
 * only: everything reads back identically while the database re-encrypts itself, driven by its own
 * alarm (the test writes nothing meanwhile, and restarts the Worker in the middle), and once it is
 * done its rules show the full-text entry marked, search works, files and pages are served, new
 * work succeeds, and the plaintext checkpoint cannot be restored.
 *
 * The previous version: the last one that stored plaintext, see `support/old-version.ts`.
 */

/** Enough rows that re-encryption takes many alarm runs (at most 250 rows each), so the test sees it in progress. */
const ORDERS = 4000;
const FILES = 40;

let old: OldVersion;

/** Record what the upgrade looked like: in the report, and in the run's output. */
function note(type: string, description: string): void {
  test.info().annotations.push({ type, description });
  console.log(`[upgrade] ${type}: ${description}`);
}

test.beforeAll(async ({}, testInfo) => {
  // Checking out, installing and building the previous version: minutes, not seconds.
  test.setTimeout(20 * 60_000);
  old = await prepareOldVersion(path.join(testInfo.project.outputDir, "old-version.log"));
});

test.afterAll(async () => {
  await old?.dispose();
});

/** A record read with each file's expanded download fields (URL, expiry) left out: what must not change. */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.$asset === "string") return { $asset: obj.$asset, sizeBytes: obj.sizeBytes, mimeType: obj.mimeType };
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, stable(v)]));
  }
  return value;
}

async function snapshot(org: Org, databaseId: string, collections: string[]): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const c of collections) out[c] = stable(Object.fromEntries(await readAll(org, databaseId, c)));
  return out;
}

test("a database the previous version populated re-encrypts itself and keeps working", async ({ page, stateRoot }) => {
  // Populating ~4,000 records through the old Worker, two Worker starts and a restart, and the
  // re-encryption itself.
  test.setTimeout(8 * 60_000);
  note("previous version", `${old.ref} (${old.sha})`);
  const stateDir = path.join(stateRoot, "state");
  const logFile = path.join(stateRoot, "worker.log");

  /* ------------------------------ The previous version ------------------------------ */

  const oldWorker = await WorkerProcess.start({ name: "previous-version", appDir: old.appDir, stateVia: "symlink", stateDir, logFile });
  const port = oldWorker.port;
  let org: Org;
  let databaseId: string;
  const collections = ["orders", "customers", "articles", "files", "flamingo:pages"];
  let before: Record<string, unknown>;
  let checkpoint: CheckpointRecord;
  const inlineBytes = pseudoRandomBytes(200 * 1024, 11);
  const intentBytes = pseudoRandomBytes(3 * 1024 * 1024 + 5, 12);
  const openOrders = new Set<string>();
  try {
    org = await bootstrapOrg(oldWorker.url, "Upgrade");
    // Note: oldWorker runs the pre-consolidation commit's MCP tool names (database_create, assets_upload, etc.).
    databaseId = (await org.mcp.call<{ id: string }>("database_create", { name: "from-the-previous-version" })).id;

    // Old rules format: full-text entries had no `unencrypted` marker (and every field was indexed).
    const oldRules = await org.mcp.call<{ rules: string }>("rules_get", { databaseId });
    await org.mcp.call("rules_apply", {
      databaseId,
      bundle: { rules: oldRules.rules, fullTextFields: [{ match: "articles/{articleId}", fields: ["title"] }] },
    });

    await writeRecords(
      org,
      databaseId,
      "customers",
      Array.from({ length: 50 }, (_, i) => ({ id: `c_${i}`, data: { name: `Customer ${i}`, tier: i % 2 ? "gold" : "silver" } })),
    );
    await writeRecords(org, databaseId, "articles", [
      { id: "a1", data: { title: "Migrating pelicans", body: "not searchable" } },
      { id: "a2", data: { title: "Herons only", body: "pelicans in the body" } },
      { id: "a3", data: { title: "Pelicans return", body: "" } },
    ]);

    // A checkpoint of the plaintext database (taken before the bulk of the data: locally a
    // checkpoint stores the documents as one SQLite value, which SQLite caps at 2 MB).
    checkpoint = await org.mcp.call<CheckpointRecord>("database_checkpoint", { databaseId, label: "before the upgrade" });
    note("checkpoint bookmark", checkpoint.bookmark);

    const orders = Array.from({ length: ORDERS }, (_, i) => {
      const status = i % 7 === 0 ? "open" : "closed";
      if (status === "open") openOrders.add(`o_${i}`);
      return { id: `o_${i}`, data: { status, customer: `c_${i % 50}`, total: i, nested: { tags: ["a", `t${i % 3}`], n: i } } };
    });
    await writeRecords(org, databaseId, "orders", orders);

    // Files: one inline upload and one through an upload intent, each referenced by a record, plus
    // more small ones so that re-encrypting files takes several batches too.
    const oldUploadInline = async (filename: string, mimeType: string, bytes: Uint8Array<ArrayBuffer>): Promise<string> =>
      (
        await org.mcp.call<{ assetId: string }>("assets_upload", {
          databaseId,
          filename,
          mimeType,
          contentBase64: Buffer.from(bytes).toString("base64"),
        })
      ).assetId;
    const oldUploadThroughIntent = async (filename: string, mimeType: string, bytes: Uint8Array<ArrayBuffer>): Promise<string> => {
      const intent = await org.mcp.call<{ assetId: string; uploadUrl?: string; uploadHeaders?: Record<string, string> }>(
        "assets_upload",
        { databaseId, filename, mimeType, sizeBytes: bytes.byteLength },
      );
      const put = await fetch(intent.uploadUrl!, { method: "PUT", headers: intent.uploadHeaders, body: bytes });
      if (!put.ok) throw new Error(`oldWorker upload PUT failed: ${put.status}`);
      return intent.assetId;
    };
    const inlineId = await oldUploadInline("inline.bin", "application/octet-stream", inlineBytes);
    const intentId = await oldUploadThroughIntent("intent.bin", "application/octet-stream", intentBytes);
    const smallFiles = await Promise.all(
      Array.from({ length: FILES }, (_, i) => oldUploadInline(`small-${i}.txt`, "text/plain", new TextEncoder().encode(`file ${i}`))),
    );
    await writeRecords(org, databaseId, "files", [
      { id: "inline", data: { file: { $asset: inlineId } } },
      { id: "intent", data: { file: { $asset: intentId } } },
      ...smallFiles.map((id, i) => ({ id: `small_${i}`, data: { file: { $asset: id } } })),
    ]);

    // A hosted page and its script, served from a file.
    const script = new TextEncoder().encode(`document.getElementById("from-script").textContent = "script ran";`);
    const scriptId = await oldUploadInline("app.js", "application/javascript; charset=utf-8", script);
    await org.mcp.call("records_mutate", {
      databaseId,
      operations: [
        {
          op: "create",
          collection: "flamingo:pages",
          id: "pg_index",
          data: {
            route: "/",
            contentType: "text/html; charset=utf-8",
            body: `<!doctype html><html><head><meta charset="utf-8"><title>Upgraded site</title></head><body><h1>Upgraded site</h1><div id="from-script">waiting</div><script type="module" src="./app.js"></script></body></html>`,
          },
        },
        { op: "create", collection: "flamingo:pages", id: "pg_app", data: { route: "/app.js", contentType: "application/javascript; charset=utf-8", asset: { $asset: scriptId } } },
      ],
    });

    // An outside API with a write-only `$secret` credential.
    await org.mcp.call("apis_install", {
      databaseId,
      id: "echo",
      api: { hosts: ["api.example.com"], auth: { type: "headers", headers: { "X-Api-Key": { $secret: "upgrade-secret-4242" } } } },
    });

    before = await snapshot(org, databaseId, collections);
  } finally {
    await oldWorker.stop();
  }

  /* ------------------------------ This version ------------------------------ */

  const worker = await WorkerProcess.start({ name: "this-version", stateDir, logFile, port });
  try {
    expect(worker.url).toBe(org.baseUrl);
    const statuses: string[] = [];
    const record = (s: OrgEncryptionConfig) => {
      const mine = s.dataEncryption.pending.find((p) => p.databaseId === databaseId);
      statuses.push(`${s.status}${mine ? ` remaining=${mine.remainingRows} lastError=${mine.lastError}` : ""}`);
      return mine;
    };

    // The first request to the database wakes it, and it starts encrypting.
    const first = await org.client(databaseId).collection("orders").get("o_1");
    expect(stable(first?.data)).toEqual((before.orders as Record<string, unknown>)["o_1"]);

    const inProgress = await eventually(
      "the organization to report the database re-encrypting",
      async () => {
        const s = await orgEncryption(org);
        const mine = record(s);
        return s.status === "encrypting" && mine && mine.remainingRows > 0 ? mine : undefined;
      },
      { timeoutMs: 30_000, intervalMs: 50 },
    );
    expect(inProgress.lastError).toBeNull();

    // During re-encryption: an equality query (scanning, the index being rebuilt) answers correctly.
    const during = await query(org, databaseId, { collection: "orders", where: { customer: { $eq: "c_7" } }, limit: 100 });
    expect(during.records.map((r) => r.id).sort()).toEqual(
      Array.from({ length: ORDERS }, (_, i) => i).filter((i) => i % 50 === 7).map((i) => `o_${i}`).sort(),
    );

    // Restart the Worker in the middle, as a crash would, and leave the database alone: its own
    // alarm must carry the re-encryption on to the end.
    const midway = record(await orgEncryption(org));
    note("restart", `killed with ${midway?.remainingRows ?? 0} rows remaining`);
    expect(midway?.remainingRows ?? 0).toBeGreaterThan(0);
    await worker.restart("SIGKILL");

    const done = await eventually(
      "the database to finish re-encrypting by itself",
      async () => {
        const s = await orgEncryption(org);
        record(s);
        return s.status === "active" && s.dataEncryption.pending.length === 0 ? s : undefined;
      },
      { timeoutMs: 180_000, intervalMs: 250 },
    );
    expect(done.provider).toBe("platform");
    note("statuses", [...new Set(statuses)].slice(0, 40).join(" | "));

    // Every record reads back identically.
    expect(await snapshot(org, databaseId, collections)).toEqual(before);

    // Equality queries answer correctly.
    const open = await readAll(org, databaseId, "orders", { status: { $eq: "open" } });
    expect([...open.keys()].sort()).toEqual([...openOrders].sort());
    const gold = await query(org, databaseId, { collection: "customers", where: { tier: { $eq: "gold" } }, limit: 100 });
    expect(gold.records.map((r) => r.id).sort()).toEqual(Array.from({ length: 25 }, (_, i) => `c_${2 * i + 1}`).sort());

    // Full-text search works once the index is rebuilt, with the entry marked in the rules.
    const found = await retryWhile("INDEX_REBUILDING", () => query(org, databaseId, { collection: "articles", search: { query: "pelicans" } }), 120_000);
    expect(found.records.map((r) => r.id).sort()).toEqual(["a1", "a3"]);
    const rules: ActiveRulesBundle = await rulesGet(org, databaseId);
    expect(rules.fullTextFields).toEqual([{ match: "articles/{articleId}", fields: ["title"], unencrypted: true }]);
    expect(rules.fullTextEncryption?.marked).toEqual([{ index: 0, match: "articles/{articleId}", fields: ["title"] }]);
    expect(rules.fullTextEncryption?.notice).toBeTruthy();

    // Both files download with the right bytes.
    const files = await readAll(org, databaseId, "files");
    expect(sha256((await download((files.get("inline")!.file as ExpandedAsset).url)).bytes)).toBe(sha256(inlineBytes));
    expect(sha256((await download((files.get("intent")!.file as ExpandedAsset).url)).bytes)).toBe(sha256(intentBytes));
    const small = (await download((files.get("small_3")!.file as ExpandedAsset).url)).bytes;
    expect(new TextDecoder().decode(small)).toBe("file 3");

    // The hosted page and its script are served.
    await signInToSite(page, org, databaseId);
    await page.goto(siteUrl(org, databaseId));
    const site = page.frameLocator("#flamingo-site");
    await expect(site.locator("h1")).toHaveText("Upgraded site");
    await expect(site.locator("#from-script")).toHaveText("script ran");

    // The outside API and its secret survived (write-only: listed, never shown).
    const apis = await org.mcp.call<unknown>("apis_manage", { action: "list", databaseId });
    expect(JSON.stringify(apis)).toContain("echo");
    expect(JSON.stringify(apis)).not.toContain("upgrade-secret-4242");

    // New writes, a new upload and a new checkpoint work.
    await writeRecords(org, databaseId, "orders", [{ id: "o_new", data: { status: "open", note: "after the upgrade" } }]);
    expect((await org.client(databaseId).collection("orders").get("o_new"))?.data.note).toBe("after the upgrade");
    const newBytes = pseudoRandomBytes(1024 * 1024 + 3, 13);
    const newId = await uploadThroughIntent(org, databaseId, "new.bin", "application/octet-stream", newBytes);
    await writeRecords(org, databaseId, "files", [{ id: "new", data: { file: { $asset: newId } } }]);
    const newFile = (await org.client(databaseId).collection("files").get("new"))!.data.file as ExpandedAsset;
    expect(sha256((await download(newFile.url)).bytes)).toBe(sha256(newBytes));
    const after = await org.mcp.call<CheckpointRecord>("database_manage", { action: "checkpoint", databaseId, label: "after the upgrade" });
    expect(after.checkpointId).toBeTruthy();

    // The checkpoint from before the upgrade holds plaintext: restoring it is refused.
    const refused = await org.mcp.fails("database_manage", { action: "rollback", databaseId, checkpointId: checkpoint.checkpointId });
    expect(refused.code).toBe("INVALID_QUERY");
    expect(refused.details).toMatchObject({ checkpointId: checkpoint.checkpointId, reason: "checkpoint_before_encryption" });
    // Nothing was restored.
    expect((await org.client(databaseId).collection("orders").get("o_new"))?.data.note).toBe("after the upgrade");
  } finally {
    await worker.stop();
  }
});
