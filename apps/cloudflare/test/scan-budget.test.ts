import { runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_QUERY_LIMIT,
  MAX_QUERY_SCAN_BYTES,
  MAX_QUERY_SCAN_DOCUMENTS,
  type AuthContext,
  type LiveQueryServerFrame,
  type QueryRequest,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { DEFAULT_RULES_SOURCE, indexKeyFor, type IndexKeyHasher } from "@flamingo/core";
import type { DatabaseKeyring } from "../src/dos/database-keyring.ts";
import type { RecordStore } from "../src/dos/record-store.ts";
import { type DbStub, ORIGIN, rejection, setupOrg, statementsDuring, useFakeAws } from "./encryption-helpers.ts";

/**
 * The scan byte budget: within the document limit, a query's candidates may hold at most
 * `MAX_QUERY_SCAN_BYTES` as stored (bodies, and the vector entries a vector query scores). One
 * over it fails before any of them is loaded, on every path that loads candidates.
 */

useFakeAws();

function q(req: Partial<QueryRequest> & { collection: string }): QueryRequest {
  return { collectionGroup: false, limit: DEFAULT_QUERY_LIMIT, explain: false, ...req };
}

/** Bytes of padding per large document: 17 of them exceed the budget, 16 fit. */
const PAD = 1_000_000;
const OVER_BUDGET = Math.floor(MAX_QUERY_SCAN_BYTES / PAD) + 1;

/**
 * `count` large documents in `collection`, written straight into storage (encoded as the database
 * encodes data now, without index entries), each `{ status, pad }` with `PAD` bytes of padding.
 */
function seedLarge(dbStub: DbStub, ownerId: string, collection: string, count: number, status = "big") {
  return runInDurableObject(dbStub, async (instance, state) => {
    const internals = instance as unknown as { keyring: DatabaseKeyring; records: RecordStore };
    await internals.keyring.prepareAll();
    const now = new Date().toISOString();
    const pad = "x".repeat(PAD);
    state.storage.transactionSync(() => {
      for (let i = 0; i < count; i++) {
        const id = `d${String(i).padStart(3, "0")}`;
        const data = { status, pad };
        const record: RecordEnvelope = {
          id,
          path: `${collection}/${id}`,
          collection,
          version: 1,
          createdAt: now,
          updatedAt: now,
          ownerId,
          sessionId: null,
          createdBy: null,
          updatedBy: null,
          data,
        };
        internals.records.insertSync(record, collection.split("/").at(-1)!, JSON.stringify(data));
      }
    });
  });
}

/** Whether a statement loads document bodies or vectors (rather than measuring them). */
const loadsCandidates = (statement: string) =>
  /SELECT \* FROM _records/.test(statement) || /SELECT record_path, dimensions, metric, vec_blob/.test(statement) || statement.includes("bm25(");

const overBytes = (indexUsed: string) => ({
  code: "SCAN_LIMIT_EXCEEDED",
  retryable: false,
  details: { reason: "bytes", limit: MAX_QUERY_SCAN_DOCUMENTS, limitBytes: MAX_QUERY_SCAN_BYTES, indexUsed },
  hint: expect.stringContaining("into files"),
});

/** Refused over the byte budget, before loading any candidate. */
async function expectRefusedOverBytes(dbStub: DbStub, owner: AuthContext, req: QueryRequest, indexUsed: string) {
  let refused: unknown;
  const statements = await statementsDuring(dbStub, async () => {
    refused = await rejection(dbStub.queryRecords(owner, req));
  });
  expect(refused).toMatchObject(overBytes(indexUsed));
  expect(statements.filter(loadsCandidates)).toEqual([]);
}

describe("scan byte budget", () => {
  it("refuses a collection scan over the byte budget before loading any document", async () => {
    const org = await setupOrg("bytes-scan");
    const { dbStub } = await org.createDatabase("large");
    await seedLarge(dbStub, org.ownerId, "docs", OVER_BUDGET);

    const scan = q({ collection: "docs", where: { status: "big" }, explain: true });
    await expectRefusedOverBytes(dbStub, org.owner, scan, "collection_scan");
    const refused = (await rejection(dbStub.queryRecords(org.owner, scan))) as { message?: string; details: unknown };
    expect(refused.message).toContain(`${MAX_QUERY_SCAN_BYTES / 1024 / 1024} MiB`);
    expect(refused.details).toMatchObject({ suggestedIndexedFields: { match: "docs/{docsId}", fields: ["status"] } });

    // Within the budget it answers, and explain reports the bytes against the limit.
    await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("DELETE FROM _records WHERE id > 'd001'"));
    const res = (await dbStub.queryRecords(org.owner, { ...scan, limit: 1 })) as QueryResponse;
    expect(res.explain).toMatchObject({ indexUsed: "collection_scan", rowsScanned: 2, scanLimitBytes: MAX_QUERY_SCAN_BYTES });
    // Each sealed body: its JSON plus the envelope's fixed header and tag.
    const json = JSON.stringify({ status: "big", pad: "x".repeat(PAD) }).length;
    expect(res.explain!.bytesScanned).toBeGreaterThan(2 * json);
    expect(res.explain!.bytesScanned).toBeLessThan(2 * (json + 100));
  });

  it("measures bodies as stored, sealed or still in plaintext, and refuses before opening any", async () => {
    const org = await setupOrg("bytes-sealed");
    const { dbStub } = await org.createDatabase("sealed");
    const data = { status: "small", note: "y".repeat(1000) };
    await dbStub.createRecord(org.owner, "docs", data, { id: "a" });
    await dbStub.createRecord(org.owner, "docs", data, { id: "b" });
    const measured = async () => ((await dbStub.queryRecords(org.owner, q({ collection: "docs", explain: true }))) as QueryResponse).explain!.bytesScanned;
    // Each sealed body: its JSON plus the envelope's fixed header and tag.
    const json = JSON.stringify(data).length;
    const sealed = await measured();
    expect(sealed).toBeGreaterThan(2 * json);
    expect(sealed).toBeLessThan(2 * (json + 100));
    // A body the previous version stored in plaintext (not re-encrypted yet) measures its JSON.
    await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("UPDATE _records SET data_json = ? WHERE id = 'b'", JSON.stringify(data)));
    expect(await measured()).toBe(sealed / 2 + json);

    // Bodies over the budget that are not even valid envelopes: refused from their size, none opened.
    await runInDurableObject(dbStub, (_i, state) => {
      const now = new Date().toISOString();
      const blob = new Uint8Array(PAD);
      for (let i = 0; i < OVER_BUDGET; i++) {
        state.storage.sql.exec(
          `INSERT INTO _records (collection_path, collection_name, id, path, data_json, owner_id, created_at, updated_at)
           VALUES ('docs', 'docs', ?, ?, ?, ?, ?, ?)`,
          `x${i}`,
          `docs/x${i}`,
          blob,
          org.ownerId,
          now,
          now,
        );
      }
    });
    await expectRefusedOverBytes(dbStub, org.owner, q({ collection: "docs" }), "collection_scan");
  });

  it("bounds collection-group and subtree scans", async () => {
    const org = await setupOrg("bytes-group");
    const { dbStub } = await org.createDatabase("large");
    await seedLarge(dbStub, org.ownerId, "a/1/docs", 9);
    await seedLarge(dbStub, org.ownerId, "a/2/docs", OVER_BUDGET - 9);
    await expectRefusedOverBytes(dbStub, org.owner, q({ collection: "docs", collectionGroup: true }), "idx_records_col_name");
    await expectRefusedOverBytes(dbStub, org.owner, q({ collection: "a", recursive: true }), "idx_records_path_prefix");
    // A narrower collection fits.
    const one = (await dbStub.queryRecords(org.owner, q({ collection: "a/1/docs", limit: 1 }))) as QueryResponse;
    expect(one.records).toHaveLength(1);
  });

  it("bounds equality-index lookups, and answers INDEX_REBUILDING while a rebuilt index would narrow the scan", async () => {
    const org = await setupOrg("bytes-index");
    const { dbStub } = await org.createDatabase("large");
    await dbStub.rulesApply(org.owner, { rules: DEFAULT_RULES_SOURCE, indexedFields: [{ match: "docs/{docId}", fields: ["status"] }] });
    await seedLarge(dbStub, org.ownerId, "docs", OVER_BUDGET);
    // The bulk-written documents' entries, as writing them would have made them (keyed hashes).
    await runInDurableObject(dbStub, async (instance, state) => {
      const internals = instance as unknown as { keyring: DatabaseKeyring; indexHasherSync(): IndexKeyHasher };
      await internals.keyring.prepareAll();
      const key = indexKeyFor("status", "big", internals.indexHasherSync())!;
      for (let i = 0; i < OVER_BUDGET; i++) {
        const id = `d${String(i).padStart(3, "0")}`;
        state.storage.sql.exec(
          `INSERT INTO _index_entries (collection_path, collection_name, field, val_type, val_num, val_text, record_id, record_path)
           VALUES ('docs', 'docs', 'status', ?, NULL, ?, ?, ?)`,
          key.valType,
          key.valText,
          id,
          `docs/${id}`,
        );
      }
    });
    await seedLarge(dbStub, org.ownerId, "small", 1, "rare");

    const big = q({ collection: "docs", where: { status: "big" } });
    await expectRefusedOverBytes(dbStub, org.owner, big, "idx_entries_col_field(status)");
    // The index narrows the scan to nothing here: within the budget.
    const none = (await dbStub.queryRecords(org.owner, q({ collection: "docs", where: { status: "rare" }, explain: true }))) as QueryResponse;
    expect(none.explain).toMatchObject({ indexUsed: "idx_entries_col_field(status)", rowsScanned: 0, bytesScanned: 0 });

    // With the index stale, the scan over the budget is one the rebuilt index would narrow: retry.
    await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("UPDATE _meta SET v = '2' WHERE k = 'index_format'"));
    expect(await rejection(dbStub.queryRecords(org.owner, q({ collection: "docs", where: { status: "rare" } })))).toMatchObject({
      code: "INDEX_REBUILDING",
      retryable: true,
      details: { indexUsed: "collection_scan" },
    });
  });

  it("bounds the documents a full-text search loads, before ranking any", async () => {
    const org = await setupOrg("bytes-search");
    const { dbStub } = await org.createDatabase("large");
    await dbStub.rulesApply(org.owner, { rules: DEFAULT_RULES_SOURCE, fullTextFields: [{ match: "docs/{docId}", fields: ["status"], unencrypted: true }] });
    await seedLarge(dbStub, org.ownerId, "docs", OVER_BUDGET);
    await runInDurableObject(dbStub, (_i, state) => {
      for (let i = 0; i < OVER_BUDGET; i++) {
        state.storage.sql.exec(
          "INSERT INTO _fts_entries (record_path, collection_path, collection_name, field, content) VALUES (?, 'docs', 'docs', 'status', 'big')",
          `docs/d${String(i).padStart(3, "0")}`,
        );
      }
    });
    await expectRefusedOverBytes(dbStub, org.owner, q({ collection: "docs", search: { query: "big" } }), "fts5_bm25");
  });

  it("bounds vector search by the vector entries it scores and the documents it loads, and the stale-index fallback", async () => {
    const org = await setupOrg("bytes-vector");
    const { dbStub } = await org.createDatabase("vectors");
    const dimensions = 4096;
    await dbStub.rulesApply(org.owner, {
      rules: DEFAULT_RULES_SOURCE,
      vectorFields: [{ match: "docs/{docId}", fields: { embedding: { dimensions, metric: "cosine" } } }],
    });
    // Small documents, large vectors: entries alone over the budget (each 16 KiB as stored).
    const entries = Math.floor(MAX_QUERY_SCAN_BYTES / (dimensions * 4)) + 1;
    expect(entries).toBeLessThanOrEqual(MAX_QUERY_SCAN_DOCUMENTS);
    await runInDurableObject(dbStub, (_i, state) => {
      const now = new Date().toISOString();
      const blob = new Uint8Array(dimensions * 4);
      for (let i = 0; i < entries; i++) {
        const id = `v${String(i).padStart(5, "0")}`;
        state.storage.sql.exec(
          `INSERT INTO _records (collection_path, collection_name, id, path, data_json, owner_id, created_at, updated_at)
           VALUES ('docs', 'docs', ?, ?, '{}', ?, ?, ?)`,
          id,
          `docs/${id}`,
          org.ownerId,
          now,
          now,
        );
        state.storage.sql.exec(
          `INSERT INTO _vector_entries (record_path, collection_path, collection_name, field, dimensions, metric, vec_blob)
           VALUES (?, 'docs', 'docs', 'embedding', ?, 'cosine', ?)`,
          `docs/${id}`,
          dimensions,
          blob,
        );
      }
    });
    const near = q({ collection: "docs", vector: { field: "embedding", values: Array.from({ length: dimensions }, () => 1) } });
    await expectRefusedOverBytes(dbStub, org.owner, near, "idx_vec(embedding)");

    // Large documents, while the vector entries are stale: the documents scored from their data count.
    await seedLarge(dbStub, org.ownerId, "docs", OVER_BUDGET);
    await runInDurableObject(dbStub, (_i, state) => {
      state.storage.sql.exec("DELETE FROM _vector_entries");
      state.storage.sql.exec("DELETE FROM _records WHERE path LIKE 'docs/v%'");
      state.storage.sql.exec("UPDATE _meta SET v = '2' WHERE k = 'index_format'");
    });
    expect(await rejection(dbStub.queryRecords(org.owner, near))).toMatchObject({ code: "INDEX_REBUILDING", details: { indexUsed: "collection_scan" } });
  });

  it("shares the budget with LiveQuery snapshots and records_watch", async () => {
    const org = await setupOrg("bytes-live");
    const { databaseId, dbStub } = await org.createDatabase("large");
    await seedLarge(dbStub, org.ownerId, "docs", OVER_BUDGET);

    expect(await rejection(dbStub.watchRecords(org.owner, { collection: "docs", includeInitial: true, timeoutMs: 0 }))).toMatchObject(
      overBytes("collection_scan"),
    );

    const { apiKey } = await org.orgStub.issueApiKey({ principalId: org.ownerId, principalType: "user", scopes: ["*"] });
    const wsRes = await SELF.fetch(`${ORIGIN}/v1/orgs/${org.orgId}/dbs/${databaseId}/realtime`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${apiKey}` },
    });
    const ws = wsRes.webSocket!;
    ws.accept();
    const frame = new Promise<LiveQueryServerFrame>((resolve) =>
      ws.addEventListener("message", (evt) => resolve(JSON.parse(String(evt.data)) as LiveQueryServerFrame), { once: true }),
    );
    ws.send(JSON.stringify({ op: "subscribe", subId: "docs", collection: "docs", collectionGroup: false, includeInitial: true }));
    const failure = await frame;
    expect(failure.op === "error" && [failure.subId, failure.code]).toEqual(["docs", "SCAN_LIMIT_EXCEEDED"]);
    ws.close();
  });
});
