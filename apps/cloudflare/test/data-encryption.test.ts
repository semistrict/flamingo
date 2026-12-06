import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_QUERY_LIMIT,
  doNames,
  ENCRYPTED_TEMPLATE_NOTICE,
  MAX_QUERY_SCAN_DOCUMENTS,
  type AgentSessionRecord,
  type AuthContext,
  type LiveQueryServerFrame,
  type LogsQueryResponse,
  type AuditLogQueryResponse,
  type QueryRequest,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { DEFAULT_RULES_SOURCE, HASHED_INDEX_VALUE_TYPE, sha256Hex } from "@flamingo/core";
import { KEY_REVALIDATE_MS, type DatabaseKeyring } from "../src/dos/database-keyring.ts";
import type { RecordStore } from "../src/dos/record-store.ts";
import { cloneDatabase } from "../src/copies.ts";
import { createDatabase, setDatabaseTemplate } from "../src/templates.ts";
import { fakeAws } from "./fake-aws.ts";
import {
  advanceKeyringClock,
  drainAlarms,
  runAlarm,
  encryptingOrg,
  type DbStub,
  keyRows,
  ORIGIN,
  recordOrgCalls,
  rejection,
  runRewraps,
  runScheduledTasksNow,
  setupOrg,
  turnOnCustomerKey,
  useFakeAws,
} from "./encryption-helpers.ts";

/**
 * Record data encryption: a database whose data key is wrapped by a customer-managed key seals
 * document bodies and every other value carrying content or user-supplied text, and stores keyed
 * hashes in its index, while behaving exactly like a plaintext database.
 */

useFakeAws();

const CANARY = "zebra-canary-7Q2x";

/**
 * Columns that stay plaintext by design and may hold the canary in these tests: document ids and
 * paths (the canary is in one document id), and the tables keyed by them.
 */
const PLAINTEXT_COLUMNS = new Set([
  "_records.id",
  "_records.path",
  "_index_entries.record_id",
  "_index_entries.record_path",
  "_vector_entries.record_path",
  "_refs.from_path",
  "_refs.to_path",
  "_secret_requests.record_path",
  "_secrets.record_path",
]);

/** Every `table.column` of the database's SQLite storage holding `needle`, in TEXT or in a BLOB. */
function findInStorage(dbStub: DbStub, needle: string) {
  return runInDurableObject(dbStub, (_instance, state) => {
    const sql = state.storage.sql;
    const tables = sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")
      .toArray()
      .map((t) => t.name);
    const found = new Set<string>();
    for (const table of tables) {
      for (const row of sql.exec<Record<string, SqlStorageValue>>(`SELECT * FROM "${table}"`).toArray()) {
        for (const [column, value] of Object.entries(row)) {
          const text =
            typeof value === "string" ? value : value instanceof ArrayBuffer ? new TextDecoder("latin1").decode(value) : String(value);
          if (text.includes(needle)) found.add(`${table}.${column}`);
        }
      }
    }
    return [...found].sort();
  });
}

/** How the canary-free columns ended up: columns that are not allowed to hold it, but do. */
async function leaks(dbStub: DbStub) {
  return (await findInStorage(dbStub, CANARY)).filter((c) => !PLAINTEXT_COLUMNS.has(c));
}

/** The request hash an idempotent create stores (SHA-256 of the request, document data included). */
function createRequestHash(collection: string, id: string, data: Record<string, unknown>) {
  return sha256Hex(JSON.stringify({ op: "create", col: collection, id, rawData: data }));
}

/** Index entries holding a plain value, and vector entries holding a plain (unsealed) vector. */
function plainIndexEntries(dbStub: DbStub) {
  return runInDurableObject(dbStub, (_i, state) => ({
    values: state.storage.sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM _index_entries WHERE val_type != ${HASHED_INDEX_VALUE_TYPE} OR val_num IS NOT NULL`)
      .one().n,
    vectors: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _vector_entries WHERE length(vec_blob) = dimensions * 4").one().n,
  }));
}

/** The storage class SQLite keeps each document body in (`text` = plaintext, `blob` = sealed). */
function bodyTypes(dbStub: DbStub) {
  return runInDurableObject(dbStub, (_i, state) =>
    state.storage.sql
      .exec<{ t: string; n: number }>("SELECT typeof(data_json) AS t, COUNT(*) AS n FROM _records GROUP BY t ORDER BY t")
      .toArray(),
  );
}

const ORDER_RULES = {
  rules: DEFAULT_RULES_SOURCE,
  indexedFields: [{ match: "orders/{orderId}", fields: ["status", "address.city"] }],
  vectorFields: [{ match: "orders/{orderId}", fields: { embedding: { dimensions: 3, metric: "cosine" as const } } }],
};

/** `count` orders written straight into storage (encoded as the database encodes data now). */
function seedOrders(dbStub: DbStub, ownerId: string, count: number) {
  return runInDurableObject(dbStub, async (instance, state) => {
    const internals = instance as unknown as { keyring: DatabaseKeyring; records: RecordStore };
    await internals.keyring.prepareAll();
    const now = new Date().toISOString();
    state.storage.transactionSync(() => {
      for (let i = 0; i < count; i++) {
        const id = `o${String(i).padStart(5, "0")}`;
        const data = { status: i === 0 ? "rare" : "common", address: { city: i % 2 === 0 ? "Porto" : "Lisbon" }, n: i };
        const record: RecordEnvelope = {
          id,
          path: `orders/${id}`,
          collection: "orders",
          version: 1,
          createdAt: now,
          updatedAt: now,
          ownerId,
          sessionId: null,
          createdBy: null,
          updatedBy: null,
          data,
        };
        internals.records.insertSync(record, "orders", JSON.stringify(data));
      }
    });
  });
}

/** A query's outcome with what differs between databases (ids aside) left out. */
async function outcome(dbStub: DbStub, owner: AuthContext, req: QueryRequest) {
  try {
    const res = (await dbStub.queryRecords(owner, req)) as QueryResponse;
    return {
      records: res.records.map((r) => ({ id: r.id, data: r.data, version: r.version, score: r.score })),
      nextCursor: res.nextCursor,
      explain: res.explain,
    };
  } catch (err) {
    const text = (err as Error).message;
    const { code, details, hint } = JSON.parse(text.slice(text.indexOf("{"))).error;
    return { error: { code, details, hint } };
  }
}

/** A query request with the defaults the RPC schema would fill in. */
function q(req: Partial<QueryRequest> & { collection: string }): QueryRequest {
  return { collectionGroup: false, limit: DEFAULT_QUERY_LIMIT, explain: false, ...req };
}

const QUERY_SUITE: QueryRequest[] = [
  q({ collection: "orders", where: { status: "rare" }, explain: true }),
  q({ collection: "orders", where: { status: { $eq: "rare" } }, explain: true }),
  q({ collection: "orders", where: { "address.city": "Lisbon", n: { $gte: 4995 } }, orderBy: [{ field: "n", dir: "desc" }], explain: true }),
  q({ collection: "orders", where: { id: "o04999" }, explain: true }),
  q({ collection: "orders", where: { status: "common" }, limit: 3, orderBy: [{ field: "n", dir: "asc" }], explain: true }),
  q({ collection: "orders", where: { status: "missing" }, explain: true }),
  q({ collection: "orders", where: { n: { $gte: 0 } }, limit: 2, explain: true }),
  q({ collection: "orders", where: { status: "rare" }, collectionGroup: true, explain: true }),
  q({ collection: "orders", vector: { field: "embedding", values: [1, 0, 0] }, limit: 3, explain: true }),
  q({ collection: "orders", search: { query: "rare" } }),
];

describe("record data encryption", () => {
  it("leaves no content in plaintext anywhere in an encrypting database's storage", async () => {
    const org = await encryptingOrg("canary");
    const { databaseId, dbStub } = await org.createDatabase("canary-db");
    const owner = org.owner;
    // Everything the database tells its organization (which is outside the database's key).
    const orgCalls = await recordOrgCalls(dbStub);
    await dbStub.rulesApply(owner, {
      rules: DEFAULT_RULES_SOURCE,
      indexedFields: [{ match: "notes/{id}", fields: ["tag", "title", "nested.deep"] }],
      vectorFields: [{ match: "notes/{id}", fields: { embedding: { dimensions: 3, metric: "cosine" } } }],
    });

    // LiveQuery: a subscription filtering on the canary, open while documents change.
    const { apiKey } = await org.orgStub.issueApiKey({ principalId: org.ownerId, principalType: "user", scopes: ["*"] });
    const wsRes = await SELF.fetch(`${ORIGIN}/v1/orgs/${org.orgId}/dbs/${databaseId}/realtime`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${apiKey}` },
    });
    expect(wsRes.status).toBe(101);
    const ws = wsRes.webSocket!;
    ws.accept();
    const frames: LiveQueryServerFrame[] = [];
    ws.addEventListener("message", (evt) => frames.push(JSON.parse(String(evt.data)) as LiveQueryServerFrame));
    const frame = async (op: LiveQueryServerFrame["op"]) => {
      for (let i = 0; i < 200 && !frames.some((f) => f.op === op); i++) await new Promise((r) => setTimeout(r, 5));
      return frames.find((f) => f.op === op);
    };
    ws.send(JSON.stringify({ op: "subscribe", subId: "s1", collection: "notes", collectionGroup: false, where: { tag: CANARY } }));
    expect(await frame("subscribed")).toBeDefined();

    // Create (idempotently, retried), update with an atomic patch, batch, and delete with a cascade.
    const id = `doc-${CANARY}`;
    const body = { title: `title ${CANARY}`, tag: CANARY, count: 1, embedding: [0.1, 0.2, 0.3], nested: { deep: CANARY } };
    const created = (await dbStub.createRecord(owner, "notes", body, { id, idempotencyKey: "create-1" })) as RecordEnvelope;
    const replayed = (await dbStub.createRecord(owner, "notes", body, { id, idempotencyKey: "create-1" })) as RecordEnvelope;
    expect(replayed.data).toEqual(created.data);
    await dbStub.updateRecord(owner, `notes/${id}`, { count: { $inc: 2 }, title: `updated ${CANARY}` });
    await dbStub.batch(owner, [
      { op: "create", collection: "notes", id: "target", data: { tag: CANARY, text: `target ${CANARY}` } },
      { op: "create", collection: "notes", id: "child", data: { text: `child ${CANARY}`, link: { $ref: "notes/target", $onDelete: "cascade" } } },
    ]);
    await dbStub.deleteRecord(owner, "notes/target");
    expect((await dbStub.getRecord(owner, "notes/child")) as RecordEnvelope | null).toBeNull();
    expect(await frame("event")).toMatchObject({ op: "event", subId: "s1", record: { data: { tag: CANARY } } });

    // Sessions, logs, checkpoints, files, secret requests, pages (audited).
    const session = (await dbStub.createSession(owner, { agentId: org.ownerId, participants: [org.ownerId], metadata: { purpose: CANARY } })) as AgentSessionRecord;
    await dbStub.recordPageLogs(owner, [{ level: "error", message: `boom ${CANARY}`, route: `/r/${CANARY}`, stack: `at ${CANARY}` }]);
    await rejection(dbStub.updateRecord(owner, "notes/missing", { tag: CANARY }));
    const checkpoint = await dbStub.createCheckpoint(owner, `label ${CANARY}`);
    await dbStub.createAssetIntent(owner, { filename: `${CANARY}.txt`, mimeType: "text/plain", sizeBytes: 10 });
    await dbStub.createSecretRequest(owner, { path: `notes/${id}`, field: "apiKey", label: `label ${CANARY}` });
    await dbStub.createRecord(owner, "flamingo:pages", { route: `/${CANARY}.txt`, contentType: "text/plain", body: CANARY });
    // A site whose entry page's route is content (there is no page at `/`).
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${CANARY}</title></head><body><p>${CANARY}</p></body></html>`;
    await dbStub.createRecord(owner, "flamingo:pages", { route: `/${CANARY}/index.html`, contentType: "text/html; charset=utf-8", body: html });
    await runScheduledTasksNow(dbStub);

    // Everything reads back as written.
    const read = (await dbStub.getRecord(owner, `notes/${id}`)) as unknown as RecordEnvelope;
    expect(read.data).toMatchObject({ title: `updated ${CANARY}`, tag: CANARY, count: 3, nested: { deep: CANARY } });
    const byTag = (await dbStub.queryRecords(owner, q({ collection: "notes", where: { tag: CANARY }, explain: true }))) as QueryResponse;
    expect([byTag.records.map((r) => r.id), byTag.explain?.indexUsed]).toEqual([[id], "idx_entries_col_field(tag)"]);
    const near = (await dbStub.queryRecords(owner, q({ collection: "notes", vector: { field: "embedding", values: [0.1, 0.2, 0.3] } }))) as QueryResponse;
    expect(near.records.map((r) => r.id)).toEqual([id]);
    expect(((await dbStub.getSession(owner, session.id)) as AgentSessionRecord).metadata).toEqual({ purpose: CANARY });
    const logs = (await dbStub.queryLogs(owner, { search: CANARY.toUpperCase() })) as LogsQueryResponse;
    expect(logs.entries.map((e) => e.message)).toContain(`boom ${CANARY}`);
    expect(logs.entries.find((e) => e.message === `boom ${CANARY}`)).toMatchObject({ route: `/r/${CANARY}`, details: { stack: `at ${CANARY}` } });
    const overview = await dbStub.inspectOverview(owner);
    expect(overview.assets?.map((a) => a.filename)).toEqual([`${CANARY}.txt`]);
    expect(overview.checkpoints?.find((c) => c.checkpointId === checkpoint.checkpointId)?.label).toBe(`label ${CANARY}`);
    const audit = (await dbStub.queryAuditLog(owner, { action: "pages.publish" })) as AuditLogQueryResponse;
    expect(audit.entries.map((e) => [e.resourceName, e.details.route])).toEqual([
      [`/${CANARY}/index.html`, `/${CANARY}/index.html`],
      [`/${CANARY}.txt`, `/${CANARY}.txt`],
    ]);

    // And nothing but ids and paths holds it in storage (the subscription is still registered).
    const live = await runInDurableObject(dbStub, (_i, state) => ({
      subscriptions: state.storage.sql.exec("SELECT 1 FROM _live_subscriptions").toArray().length,
      sockets: state.storage.sql.exec("SELECT 1 FROM _live_sockets").toArray().length,
    }));
    expect(live).toEqual({ subscriptions: 1, sockets: 1 });
    expect(await leaks(dbStub)).toEqual([]);
    // No digest of content either: the idempotency entry's request hash cannot be checked against a guess.
    expect(await findInStorage(dbStub, await createRequestHash("notes", id, body))).toEqual([]);

    // Nor does anything it sent its organization hold content: the site's route stays inside.
    expect(orgCalls.some((c) => c.startsWith("setDatabaseSiteInfo(") && c.includes('"hasSite":true'))).toBe(true);
    expect(orgCalls.some((c) => c.startsWith("ingestUsageBatch("))).toBe(true);
    expect(orgCalls.filter((c) => c.includes(CANARY))).toEqual([]);
    expect(await dbStub.getSiteSummary()).toMatchObject({ hasSite: true, siteRoute: null });
    expect(await dbStub.siteEntryRoute()).toBe(`/${CANARY}/index.html`);
    ws.close();
    expect(await findInStorage(dbStub, CANARY)).toEqual(expect.arrayContaining(["_records.path", "_index_entries.record_path"]));
    const index = await runInDurableObject(dbStub, (_i, state) =>
      state.storage.sql.exec<{ val_type: number; val_num: number | null; val_text: string }>("SELECT val_type, val_num, val_text FROM _index_entries").toArray(),
    );
    expect(index.length).toBeGreaterThan(0);
    expect(index.every((e) => e.val_type === 0 && e.val_num === null && /^[A-Za-z0-9_-]{43}$/.test(e.val_text))).toBe(true);
    // Vectors are sealed too (a plain vector is exactly `dimensions * 4` bytes).
    const vectors = await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _vector_entries").one().n);
    expect(vectors).toBeGreaterThan(0);
    expect(await plainIndexEntries(dbStub)).toEqual({ values: 0, vectors: 0 });
  });

  it("answers the same query suite identically with and without encryption", async () => {
    const plainOrg = await setupOrg("parity-plain");
    const plain = await plainOrg.createDatabase("plain");
    const encOrg = await encryptingOrg("parity-encrypted");
    const enc = await encOrg.createDatabase("encrypted");

    const prepare = async (dbStub: DbStub, owner: AuthContext, ownerId: string) => {
      await seedOrders(dbStub, ownerId, MAX_QUERY_SCAN_DOCUMENTS - 1);
      await dbStub.rulesApply(owner, ORDER_RULES);
      // A large database finishes indexing for the new field settings from its alarm.
      await drainAlarms(dbStub);
      for (const [i, embedding] of [[1, 0, 0], [0, 1, 0], [0.9, 0.1, 0]].entries()) {
        await dbStub.updateRecord(owner, `orders/o0000${i}`, { embedding });
      }
      await dbStub.createRecord(owner, "orders", { status: "common", address: { city: "Lisbon" }, n: 4999 }, { id: "o04999" });
    };
    await prepare(plain.dbStub, plainOrg.owner, plainOrg.ownerId);
    await prepare(enc.dbStub, encOrg.owner, encOrg.ownerId);
    expect(await bodyTypes(plain.dbStub)).toEqual([{ t: "text", n: MAX_QUERY_SCAN_DOCUMENTS }]);
    expect(await bodyTypes(enc.dbStub)).toEqual([{ t: "blob", n: MAX_QUERY_SCAN_DOCUMENTS }]);

    const run = async (suite: QueryRequest[]) => ({
      plain: await Promise.all(suite.map((q) => outcome(plain.dbStub, plainOrg.owner, q))),
      encrypted: await Promise.all(suite.map((q) => outcome(enc.dbStub, encOrg.owner, q))),
    });
    // At the scan limit (search is the one difference: an encrypting database has no full-text index).
    const atLimit = await run(QUERY_SUITE.slice(0, -1));
    expect(atLimit.encrypted).toEqual(atLimit.plain);
    expect(atLimit.plain[0]).toMatchObject({ records: [{ id: "o00000" }], explain: { indexUsed: "idx_entries_col_field(status)", rowsScanned: 1 } });
    expect(atLimit.plain[6]).toMatchObject({ explain: { indexUsed: "collection_scan", rowsScanned: MAX_QUERY_SCAN_DOCUMENTS } });

    // Over it: the same SCAN_LIMIT_EXCEEDED errors, with the same self-healing details.
    await plain.dbStub.createRecord(plainOrg.owner, "orders", { status: "common", n: 5000 }, { id: "o05000" });
    await enc.dbStub.createRecord(encOrg.owner, "orders", { status: "common", n: 5000 }, { id: "o05000" });
    const overLimit = await run(QUERY_SUITE.slice(0, -1));
    expect(overLimit.encrypted).toEqual(overLimit.plain);
    // Exactly at the limit through the index (every "common" order), over it by scanning.
    expect(overLimit.plain[4]).toMatchObject({ explain: { indexUsed: "idx_entries_col_field(status)", rowsScanned: MAX_QUERY_SCAN_DOCUMENTS } });
    expect(overLimit.plain[6]).toMatchObject({ error: { code: "SCAN_LIMIT_EXCEEDED", details: { indexUsed: "collection_scan" } } });
  });

  it("serves equality lookups from keyed hashes, refuses tampered or moved ciphertext, and keeps older keys readable", async () => {
    const org = await encryptingOrg("hashes");
    const { dbStub } = await org.createDatabase("hashes");
    await dbStub.rulesApply(org.owner, ORDER_RULES);
    for (const [id, status] of [["a", "open"], ["b", "open"], ["c", "closed"]] as const) {
      await dbStub.createRecord(org.owner, "orders", { status, note: `${id} ${CANARY}` }, { id });
    }
    const byStatus = async (status: string) =>
      (await dbStub.queryRecords(org.owner, q({ collection: "orders", where: { status }, explain: true }))) as QueryResponse;
    const open = await byStatus("open");
    expect([open.records.map((r) => r.id), open.explain?.indexUsed, open.explain?.rowsScanned]).toEqual([
      ["a", "b"],
      "idx_entries_col_field(status)",
      2,
    ]);
    // A changed value moves the document to its new hash.
    await dbStub.updateRecord(org.owner, "orders/b", { status: "closed" });
    expect((await byStatus("closed")).records.map((r) => r.id)).toEqual(["b", "c"]);
    expect((await byStatus("open")).records.map((r) => r.id)).toEqual(["a"]);

    // A flipped bit, or a body moved to another document, fails to open (and returns nothing).
    await runInDurableObject(dbStub, (_i, state) => {
      const sql = state.storage.sql;
      const a = sql.exec<{ data_json: ArrayBuffer }>("SELECT data_json FROM _records WHERE path = 'orders/a'").one().data_json;
      sql.exec("UPDATE _records SET data_json = ? WHERE path = 'orders/b'", a);
      const c = new Uint8Array(sql.exec<{ data_json: ArrayBuffer }>("SELECT data_json FROM _records WHERE path = 'orders/c'").one().data_json);
      c[c.length - 20]! ^= 1;
      sql.exec("UPDATE _records SET data_json = ? WHERE path = 'orders/c'", c);
    });
    expect(((await dbStub.getRecord(org.owner, "orders/a")) as RecordEnvelope | null)?.data).toMatchObject({ status: "open" });
    for (const path of ["orders/b", "orders/c"]) {
      const failed = await rejection(dbStub.getRecord(org.owner, path));
      expect(failed).toMatchObject({ code: "INTERNAL_ERROR", retryable: false });
    }
    await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("DELETE FROM _records WHERE path IN ('orders/b', 'orders/c')"));

    // A new data key: rows sealed under the old one stay readable; new rows use the new key.
    await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("UPDATE _keys SET state = 'retired'"));
    await dbStub.createRecord(org.owner, "orders", { status: "open", note: "new key" }, { id: "d" });
    const keyIds = await runInDurableObject(dbStub, (_i, state) =>
      state.storage.sql
        .exec<{ path: string; body: ArrayBuffer }>("SELECT path, data_json AS body FROM _records ORDER BY path")
        .toArray()
        .map((r) => {
          const bytes = new Uint8Array(r.body);
          return [r.path, new TextDecoder().decode(bytes.subarray(2, 2 + bytes[1]!))];
        }),
    );
    expect(keyIds).toHaveLength(2);
    expect(keyIds[0]![1]).not.toBe(keyIds[1]![1]);
    expect(((await dbStub.getRecord(org.owner, "orders/a")) as RecordEnvelope | null)?.data).toMatchObject({ note: `a ${CANARY}` });
    // The index was hashed under the old key: queries scan until it is rebuilt under the new one.
    expect((await byStatus("open")).explain?.indexUsed).toBe("collection_scan");
    await drainAlarms(dbStub);
    const rebuilt = await byStatus("open");
    expect([rebuilt.records.map((r) => r.id), rebuilt.explain?.indexUsed]).toEqual([["a", "d"], "idx_entries_col_field(status)"]);
  });

  it("re-encrypts a populated database after its key moves to a customer key, staying correct throughout", async () => {
    const org = await setupOrg("migration");
    const { databaseId, dbStub } = await org.createDatabase("populated");
    await seedOrders(dbStub, org.ownerId, 600);
    await dbStub.rulesApply(org.owner, ORDER_RULES);
    await drainAlarms(dbStub);
    await dbStub.updateRecord(org.owner, "orders/o00001", { embedding: [1, 0, 0] });
    expect(await plainIndexEntries(dbStub)).toEqual({ values: expect.any(Number), vectors: 1 });
    await dbStub.createRecord(org.owner, "notes", { text: CANARY }, { id: "n1", idempotencyKey: "n1" });
    const n1Hash = await createRequestHash("notes", "n1", { text: CANARY });
    expect(await findInStorage(dbStub, n1Hash)).toEqual(["_idempotency.request_hash"]);
    await dbStub.createSession(org.owner, { agentId: org.ownerId, participants: [], metadata: { purpose: CANARY } });
    await dbStub.recordPageLogs(org.owner, [{ level: "warn", message: `before ${CANARY}` }]);
    await dbStub.createCheckpoint(org.owner, `before ${CANARY}`);
    expect((await leaks(dbStub)).length).toBeGreaterThan(0);

    const rare = async () => {
      const res = (await dbStub.queryRecords(org.owner, q({ collection: "orders", where: { status: "rare" }, explain: true }))) as QueryResponse;
      return { ids: res.records.map((r) => r.id).sort(), indexUsed: res.explain?.indexUsed };
    };
    expect(await rare()).toEqual({ ids: ["o00000"], indexUsed: "idx_entries_col_field(status)" });

    await turnOnCustomerKey(org);
    // The moment it starts encrypting, no plain index value or vector is left (not even until the rebuild).
    expect(await plainIndexEntries(dbStub)).toEqual({ values: 0, vectors: 0 });
    const pending = (await org.mcp("org_encryption_get")).body;
    expect(pending).toMatchObject({ status: "encrypting", dataEncryption: { pending: [{ databaseId, lastError: null }] } });
    const remaining = pending.dataEncryption.pending[0]!.remainingRows;
    expect(remaining).toBeGreaterThan(600);

    // Before and during the migration, results stay correct; equality lookups scan meanwhile.
    expect(await rare()).toEqual({ ids: ["o00000"], indexUsed: "collection_scan" });
    await dbStub.createRecord(org.owner, "orders", { status: "rare", n: -1 }, { id: "fresh" });
    await runAlarm(dbStub);
    const mixed = await bodyTypes(dbStub);
    expect(mixed.map((m) => m.t)).toEqual(["blob", "text"]);
    expect(await rare()).toEqual({ ids: ["fresh", "o00000"], indexUsed: "collection_scan" });
    const progress = (await org.mcp("org_encryption_get")).body.dataEncryption.pending[0]!;
    expect(progress.remainingRows).toBeLessThan(remaining);

    await drainAlarms(dbStub);
    expect(await bodyTypes(dbStub)).toEqual([{ t: "blob", n: 602 }]);
    expect(await rare()).toEqual({ ids: ["fresh", "o00000"], indexUsed: "idx_entries_col_field(status)" });
    expect(await leaks(dbStub)).toEqual([]);
    expect(await findInStorage(dbStub, n1Hash)).toEqual([]);
    expect(await plainIndexEntries(dbStub)).toEqual({ values: 0, vectors: 0 });
    const near = (await dbStub.queryRecords(org.owner, q({ collection: "orders", vector: { field: "embedding", values: [1, 0, 0] }, limit: 1 }))) as QueryResponse;
    expect(near.records.map((r) => r.id)).toEqual(["o00001"]);
    // A retry is still recognised (and a different request under the same key still refused).
    expect(((await dbStub.createRecord(org.owner, "notes", { text: CANARY }, { id: "n1", idempotencyKey: "n1" })) as RecordEnvelope).id).toBe("n1");
    expect(await rejection(dbStub.createRecord(org.owner, "notes", { text: "other" }, { id: "n1", idempotencyKey: "n1" }))).toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });
    expect((await org.mcp("org_encryption_get")).body).toMatchObject({ status: "active", dataEncryption: { pending: [] } });
    // Everything written before is still there.
    expect(((await dbStub.queryLogs(org.owner, { search: "before" })) as LogsQueryResponse).entries.map((e) => e.message)).toContain(`before ${CANARY}`);

    // It stays encrypted when the organization goes back to the platform key.
    await org.mcp("org_encryption_remove");
    await runRewraps(org.orgStub);
    await dbStub.createRecord(org.owner, "notes", { text: CANARY }, { id: "n2" });
    expect(await bodyTypes(dbStub)).toEqual([{ t: "blob", n: 603 }]);
    expect(await leaks(dbStub)).toEqual([]);
  });

  it("refuses reads, writes, LiveQuery and keyed background work once the customer key is revoked", async () => {
    const org = await encryptingOrg("revoked-data");
    const { databaseId, dbStub } = await org.createDatabase("revoked");
    await dbStub.createRecord(org.owner, "notes", { text: CANARY }, { id: "n1" });
    const { apiKey } = await org.orgStub.issueApiKey({ principalId: org.ownerId, principalType: "user", scopes: ["*"] });
    const wsRes = await SELF.fetch(`${ORIGIN}/v1/orgs/${org.orgId}/dbs/${databaseId}/realtime`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${apiKey}` },
    });
    const ws = wsRes.webSocket!;
    ws.accept();
    const frames: LiveQueryServerFrame[] = [];
    ws.addEventListener("message", (evt) => frames.push(JSON.parse(String(evt.data)) as LiveQueryServerFrame));

    fakeAws.setKeyState(org.keyArn, "access-revoked");
    // Within the revalidation window the key is still in memory.
    expect(((await dbStub.getRecord(org.owner, "notes/n1")) as RecordEnvelope | null)?.data).toEqual({ text: CANARY });
    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS + 1);

    const denied = { code: "ENCRYPTION_KEY_ACCESS_DENIED", retryable: false, details: { provider: "aws-kms", keyRef: org.keyArn } };
    expect(await rejection(dbStub.getRecord(org.owner, "notes/n1"))).toMatchObject(denied);
    expect(await rejection(dbStub.queryRecords(org.owner, q({ collection: "notes" })))).toMatchObject(denied);
    expect(await rejection(dbStub.createRecord(org.owner, "notes", { text: "new" }))).toMatchObject(denied);
    ws.send(JSON.stringify({ op: "subscribe", subId: "s1", collection: "notes", collectionGroup: false, includeInitial: true }));
    for (let i = 0; i < 200 && frames.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(frames).toEqual([expect.objectContaining({ op: "error", subId: "s1", code: "ENCRYPTION_KEY_ACCESS_DENIED" })]);
    ws.close();
    // The alarm runs no task that needs the key (and keeps itself armed: it does not throw).
    await runAlarm(dbStub);

    // Nothing fell back to plaintext, and keys can still move between providers.
    expect(await leaks(dbStub)).toEqual([]);
    expect((await dbStub.listWrappedKeys()).keys).toHaveLength(1);

    fakeAws.setKeyState(org.keyArn, "enabled");
    expect(((await dbStub.getRecord(org.owner, "notes/n1")) as RecordEnvelope | null)?.data).toEqual({ text: CANARY });
  });

  it("refuses to roll back to a checkpoint from before it encrypted its data, and rolls back to later ones encrypted", async () => {
    const org = await setupOrg("rollback");
    const { dbStub } = await org.createDatabase("rollback");
    await dbStub.rulesApply(org.owner, ORDER_RULES);
    await dbStub.createRecord(org.owner, "orders", { status: "open", note: CANARY }, { id: "a" });
    const plaintextDays = await dbStub.createCheckpoint(org.owner, "plaintext days");

    await turnOnCustomerKey(org);
    await drainAlarms(dbStub);
    const encrypted = await dbStub.createCheckpoint(org.owner, "encrypted");
    await dbStub.updateRecord(org.owner, "orders/a", { status: "closed" });
    await dbStub.createRecord(org.owner, "orders", { status: "open", note: "after" }, { id: "b" });

    // Rolling back to the plaintext checkpoint would restore the data unencrypted: refused, nothing changes.
    const refused = await rejection(dbStub.rollbackToCheckpoint(org.owner, plaintextDays.checkpointId));
    expect(refused).toMatchObject({ code: "INVALID_QUERY", details: { checkpointId: plaintextDays.checkpointId, reason: "checkpoint_before_encryption" } });
    expect(await bodyTypes(dbStub)).toEqual([{ t: "blob", n: 2 }]);
    expect(((await dbStub.getRecord(org.owner, "orders/a")) as RecordEnvelope | null)?.data).toMatchObject({ status: "closed" });
    // A checkpoint that recorded nothing (taken before checkpoints recorded it) counts as from before.
    await runInDurableObject(dbStub, (_i, state) =>
      state.storage.sql.exec("UPDATE _checkpoints SET encryption_state = NULL WHERE checkpoint_id = ?", encrypted.checkpointId),
    );
    expect(await rejection(dbStub.rollbackToCheckpoint(org.owner, encrypted.checkpointId))).toMatchObject({ code: "INVALID_QUERY" });
    await runInDurableObject(dbStub, (_i, state) =>
      state.storage.sql.exec("UPDATE _checkpoints SET encryption_state = 'encrypted' WHERE checkpoint_id = ?", encrypted.checkpointId),
    );

    // The organization going back to the platform key changes nothing: the database still encrypts.
    await org.mcp("org_encryption_remove");
    await runRewraps(org.orgStub);
    expect(await rejection(dbStub.rollbackToCheckpoint(org.owner, plaintextDays.checkpointId))).toMatchObject({ code: "INVALID_QUERY" });

    // A checkpoint taken since it encrypts restores, encrypted, with a current index.
    await dbStub.rollbackToCheckpoint(org.owner, encrypted.checkpointId);
    expect(await bodyTypes(dbStub)).toEqual([{ t: "blob", n: 1 }]);
    const open = (await dbStub.queryRecords(org.owner, q({ collection: "orders", where: { status: "open" }, explain: true }))) as QueryResponse;
    expect([open.records.map((r) => [r.id, r.data.note]), open.explain?.indexUsed]).toEqual([[["a", CANARY]], "idx_entries_col_field(status)"]);
    expect(await leaks(dbStub)).toEqual([]);
  });

  it("clones an encrypting database into one encrypted under its own data key", async () => {
    const org = await encryptingOrg("clone");
    const { databaseId, dbStub } = await org.createDatabase("source");
    await dbStub.rulesApply(org.owner, ORDER_RULES);
    await dbStub.createRecord(org.owner, "orders", { status: "open", note: CANARY }, { id: "a" });

    const clone = await cloneDatabase(env, org.owner, { databaseId });
    const cloneStub = env.DATABASE_DO.getByName(doNames.database(org.orgId, clone.database.id));
    expect(((await cloneStub.getRecord(org.owner, "orders/a")) as RecordEnvelope | null)?.data).toEqual({ status: "open", note: CANARY });
    expect(await bodyTypes(cloneStub)).toEqual([{ t: "blob", n: 1 }]);
    expect(await leaks(cloneStub)).toEqual([]);
    const keyOf = (stub: DbStub) =>
      runInDurableObject(stub, (_i, state) => state.storage.sql.exec<{ key_id: string }>("SELECT key_id FROM _keys").one().key_id);
    expect(await keyOf(cloneStub)).not.toBe(await keyOf(dbStub));
  });

  it("keeps copies of an encrypting database encrypted within its organization, after the organization removes its key", async () => {
    const org = await encryptingOrg("copies-after-remove");
    const { databaseId, dbStub } = await org.createDatabase("source");
    await dbStub.rulesApply(org.owner, { ...ORDER_RULES, fullTextFields: [] });
    await dbStub.createRecord(org.owner, "orders", { status: "open", note: CANARY }, { id: "a" });
    await org.mcp("org_encryption_remove");
    await runRewraps(org.orgStub);
    expect((await keyRows(dbStub))[0]).toMatchObject({ provider: "platform" });

    // Sharing it as a template says what that means for its contents.
    const shared = await setDatabaseTemplate(env, org.orgId, databaseId, { title: "Encrypted source" });
    expect(shared?.notice).toBe(ENCRYPTED_TEMPLATE_NOTICE);

    // A clone and a copy of the template in the same organization: new platform-wrapped keys, still encrypted.
    const clone = await cloneDatabase(env, org.owner, { databaseId });
    const fromTemplate = await createDatabase(env, org.owner, { name: "copy", template: `${org.orgId}/${databaseId}` });
    for (const id of [clone.database.id, fromTemplate.id]) {
      const copy = env.DATABASE_DO.getByName(doNames.database(org.orgId, id));
      expect((await keyRows(copy))[0]).toMatchObject({ provider: "platform" });
      expect(((await copy.getRecord(org.owner, "orders/a")) as RecordEnvelope | null)?.data).toEqual({ status: "open", note: CANARY });
      expect(await bodyTypes(copy)).toEqual([{ t: "blob", n: 1 }]);
      expect(await leaks(copy)).toEqual([]);
      // What it held before the copy (its creation's audit entries) is re-encrypted like any database's.
      await drainAlarms(copy);
      expect(await copy.dataEncryptionStatus()).toEqual({ encrypting: true, remainingRows: 0 });
    }

    // Sharing a database that does not encrypt its data carries no notice.
    const plainOrg = await setupOrg("copies-plain");
    const plain = await plainOrg.createDatabase("plain");
    expect((await setDatabaseTemplate(env, plainOrg.orgId, plain.databaseId, { title: "Plain" }))?.notice).toBeUndefined();
  });

  it("has no full-text search once it encrypts its data; vector search keeps working", async () => {
    const org = await setupOrg("fts");
    const { dbStub } = await org.createDatabase("fts");
    const withSearch = { ...ORDER_RULES, fullTextFields: [{ match: "orders/{orderId}", fields: ["note"] }] };
    await dbStub.rulesApply(org.owner, withSearch);
    await dbStub.createRecord(org.owner, "orders", { note: `quick ${CANARY}`, embedding: [1, 0, 0] }, { id: "a" });
    const search = q({ collection: "orders", search: { query: "quick" } });
    expect(((await dbStub.queryRecords(org.owner, search)) as QueryResponse).records.map((r) => r.id)).toEqual(["a"]);

    await turnOnCustomerKey(org);
    await drainAlarms(dbStub);
    const ftsRows = await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _fts_entries").one().n);
    expect(ftsRows).toBe(0);
    expect(await outcome(dbStub, org.owner, search)).toMatchObject({
      error: { code: "INVALID_QUERY", hint: expect.stringContaining("vector search") },
    });

    const plan = await dbStub.rulesPlan(org.owner, withSearch);
    expect(plan).toMatchObject({ valid: false, diagnostics: [{ message: expect.stringContaining("fullTextFields.0") }] });
    expect(plan.diagnostics[0]!.message).toContain("plaintext");
    expect(await rejection(dbStub.rulesApply(org.owner, withSearch))).toMatchObject({
      code: "INVALID_RULES",
      details: { diagnostics: [{ message: expect.stringContaining("full-text search is not available") }] },
    });

    const near = (await dbStub.queryRecords(org.owner, q({ collection: "orders", vector: { field: "embedding", values: [1, 0, 0] } }))) as QueryResponse;
    expect(near.records.map((r) => r.id)).toEqual(["a"]);
    expect(await leaks(dbStub)).toEqual([]);
  });
});
