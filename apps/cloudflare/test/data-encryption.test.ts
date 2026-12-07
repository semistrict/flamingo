import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "./env.ts";
import { describe, expect, it } from "vitest";
import {
  createId,
  CUSTOMER_KEY_TEMPLATE_NOTICE,
  DEFAULT_QUERY_LIMIT,
  doNames,
  MAX_QUERY_SCAN_DOCUMENTS,
  type AgentSessionRecord,
  type AuthContext,
  type LiveQueryServerFrame,
  type LogsQueryResponse,
  type AuditLogQueryResponse,
  type DatabaseRulesBundle,
  type QueryRequest,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import {
  DEFAULT_RULES_SOURCE,
  extractFullTextValue,
  fullTextFieldsFor,
  HASHED_INDEX_VALUE_TYPE,
  type PreparedRulesBundle,
  sha256Hex,
} from "@flamingo/core";
import { KEY_REVALIDATE_MS, type DatabaseKeyring } from "../src/dos/database-keyring.ts";
import type { DataEncryption } from "../src/dos/data-encryption.ts";
import { INDEX_REBUILD_BATCH_RECORDS } from "../src/dos/index-rebuild.ts";
import type { RecordStore } from "../src/dos/record-store.ts";
import { cloneDatabase, createDatabaseCopy } from "../src/copies.ts";
import { createDatabase, setDatabaseTemplate } from "../src/templates.ts";
import { fakeAws } from "./fake-aws.ts";
import {
  advanceKeyringClock,
  drainAlarms,
  dueTasks,
  runAlarm,
  encryptingOrg,
  type DbStub,
  ORIGIN,
  recordOrgCalls,
  rejection,
  runRewraps,
  runScheduledTasksNow,
  setupOrg,
  statementsDuring,
  useFakeAws,
} from "./encryption-helpers.ts";
import { storeAsLegacy, wakeUnderNewCode } from "./legacy-storage.ts";

/**
 * Record data encryption: every database seals document bodies and every other value carrying
 * content or user-supplied text with its data key, and stores keyed hashes in its index, whichever
 * provider wraps that key. A database the previous version stored in plaintext moves to this form
 * the first time it is woken, and stays correct while it re-encrypts what it held.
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
  // LiveQuery bookkeeping: documents delivered to a subscription, and documents its rules read.
  "_live_sub_members.record_path",
  "_live_sub_deps.dep_path",
  // The full-text index and its content table (`c0` = record_path).
  "_fts_entries.record_path",
  "_fts_entries_content.c0",
]);

type StoredRow = Record<string, SqlStorageValue>;

/** Every `table.column` of the database's SQLite storage holding `needle`, in TEXT or in a BLOB, with its row. */
function occurrencesInStorage(dbStub: DbStub, needle: string) {
  return runInDurableObject(dbStub, (instance, state) => {
    const sql = state.storage.sql;
    const tables = sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")
      .toArray()
      .map((t) => t.name);
    const found: Array<{ column: string; allowlisted: boolean }> = [];
    for (const table of tables) {
      for (const row of sql.exec<StoredRow>(`SELECT * FROM "${table}"`).toArray()) {
        for (const [column, value] of Object.entries(row)) {
          const text =
            typeof value === "string" ? value : value instanceof ArrayBuffer ? new TextDecoder("latin1").decode(value) : String(value);
          if (text.includes(needle)) found.push({ column: `${table}.${column}`, allowlisted: allowlistedSearchText(instance, table, column, row) });
        }
      }
    }
    return found;
  });
}

/**
 * Whether `column` of a full-text index row holds what the rules allowlist to be stored
 * unencrypted for search: the text of a field of an entry marked `unencrypted: true`, for a
 * document that entry covers, exactly as the document holds it now. Anything else there (another
 * field's text, another document's, a stale value) is a leak.
 */
function allowlistedSearchText(instance: unknown, table: string, column: string, row: StoredRow): boolean {
  const entry =
    table === "_fts_entries" && column === "content"
      ? { path: row.record_path, field: row.field, content: row.content }
      : table === "_fts_entries_content" && column === "c4"
        ? { path: row.c0, field: row.c3, content: row.c4 }
        : null;
  if (!entry) return false;
  const internals = instance as {
    loadRulesSync(): { bundle: PreparedRulesBundle };
    records: RecordStore;
  };
  const allowlisted = internals.loadRulesSync().bundle.fullTextFields.filter((spec) => spec.unencrypted === true);
  if (!fullTextFieldsFor(allowlisted, String(entry.path)).includes(String(entry.field))) return false;
  const record = internals.records.getSync(String(entry.path));
  return record !== null && extractFullTextValue(record.data, String(entry.field)) === entry.content;
}

/** Every `table.column` of the database's SQLite storage holding `needle`, in TEXT or in a BLOB. */
async function findInStorage(dbStub: DbStub, needle: string) {
  return [...new Set((await occurrencesInStorage(dbStub, needle)).map((o) => o.column))].sort();
}

/** Columns holding the canary that may not: neither plaintext by design nor allowlisted search text. */
async function leaks(dbStub: DbStub) {
  const found = await occurrencesInStorage(dbStub, CANARY);
  return [...new Set(found.filter((o) => !PLAINTEXT_COLUMNS.has(o.column) && !o.allowlisted).map((o) => o.column))].sort();
}

/**
 * The invariant of every database: every full-text index row holds allowlisted
 * text ({@link allowlistedSearchText}) under the rules in force. Returns the rows that do not, as
 * `path#field` (whatever their text: unlike {@link leaks}, it needs no canary).
 */
function disallowedFullTextRows(dbStub: DbStub) {
  return runInDurableObject(dbStub, (instance, state) =>
    state.storage.sql
      .exec<StoredRow>("SELECT record_path, field, content FROM _fts_entries ORDER BY record_path, field")
      .toArray()
      .filter((row) => !allowlistedSearchText(instance, "_fts_entries", "content", row))
      .map((row) => `${row.record_path}#${row.field}`),
  );
}

/** The database's full-text index entries, as `path#field`. */
function fullTextEntries(dbStub: DbStub) {
  return runInDurableObject(dbStub, (_i, state) =>
    state.storage.sql
      .exec<{ record_path: string; field: string }>("SELECT record_path, field FROM _fts_entries ORDER BY record_path, field")
      .toArray()
      .map((r) => `${r.record_path}#${r.field}`),
  );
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

/** How much a database still has to re-encrypt of what it stored in plaintext. */
function remainingRows(dbStub: DbStub) {
  return runInDurableObject(dbStub, (instance) => (instance as unknown as { dataEncryption: DataEncryption }).dataEncryption.statusSync().remainingRows);
}

/** The rules version and full-text entries of the stored rules, read straight from storage. */
function storedRules(dbStub: DbStub) {
  return runInDurableObject(dbStub, (_i, state) => {
    const row = state.storage.sql.exec<{ bundle_json: string; version: number }>("SELECT bundle_json, version FROM _rules").one();
    return { version: row.version, fullTextFields: (JSON.parse(row.bundle_json) as DatabaseRulesBundle).fullTextFields };
  });
}

/** A query's outcome with what differs between databases (ids aside) left out. */
async function outcome(dbStub: DbStub, owner: AuthContext, req: QueryRequest) {
  try {
    const res = (await dbStub.queryRecords(owner, req)) as QueryResponse;
    // Sealed bodies are a few dozen bytes larger as stored.
    const { bytesScanned: _bytes, ...explain } = res.explain ?? {};
    return {
      records: res.records.map((r) => ({ id: r.id, data: r.data, version: r.version, score: r.score })),
      nextCursor: res.nextCursor,
      explain: res.explain ? explain : undefined,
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
  it("leaves no content in plaintext anywhere in a new database's storage", async () => {
    // Flamingo's platform key wraps this database's data key: it encrypts all the same.
    const org = await setupOrg("canary");
    const { databaseId, dbStub } = await org.createDatabase("canary-db");
    const owner = org.owner;
    // Everything the database tells its organization (which is outside the database's key).
    const orgCalls = await recordOrgCalls(dbStub);
    await dbStub.rulesApply(owner, {
      rules: DEFAULT_RULES_SOURCE,
      indexedFields: [{ match: "notes/{id}", fields: ["tag", "title", "nested.deep"] }],
      vectorFields: [{ match: "notes/{id}", fields: { embedding: { dimensions: 3, metric: "cosine" } } }],
      // The one exception: titles are allowlisted to be stored unencrypted for search.
      fullTextFields: [{ match: "notes/{id}", fields: ["title"], unencrypted: true }],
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
    const searched = (await dbStub.queryRecords(owner, q({ collection: "notes", search: { query: "updated" }, explain: true }))) as QueryResponse;
    expect([searched.records.map((r) => r.id), searched.explain?.indexUsed]).toEqual([[id], "fts5_bm25"]);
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
    expect(await disallowedFullTextRows(dbStub)).toEqual([]);
    // The full-text index holds the allowlisted title, as it is now, and nothing else of any note.
    expect(await fullTextEntries(dbStub)).toEqual([`notes/${id}#title`]);
    expect(await findInStorage(dbStub, `updated ${CANARY}`)).toEqual(
      expect.arrayContaining(["_fts_entries.content", "_fts_entries_content.c4"]),
    );
    // The allow-list admits exactly that text: another field's text, or a stale title, is a leak.
    const planted = async (field: string, content: string) => {
      const rowid = await runInDurableObject(dbStub, (_i, state) => {
        state.storage.sql.exec(
          "INSERT INTO _fts_entries (record_path, collection_path, collection_name, field, content) VALUES (?, 'notes', 'notes', ?, ?)",
          `notes/${id}`,
          field,
          content,
        );
        return state.storage.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id;
      });
      const found = await leaks(dbStub);
      await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("DELETE FROM _fts_entries WHERE rowid = ?", rowid));
      return found;
    };
    expect(await planted("tag", CANARY)).toEqual(["_fts_entries.content", "_fts_entries_content.c4"]);
    expect(await planted("title", `title ${CANARY}`)).toEqual(["_fts_entries.content", "_fts_entries_content.c4"]);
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

  it("answers the same query suite in a database that re-encrypted what it stored in plaintext as in a new one", async () => {
    const org = await setupOrg("parity");
    const fresh = await org.createDatabase("new");
    const upgraded = await org.createDatabase("upgraded");
    const rules = { ...ORDER_RULES, fullTextFields: [{ match: "orders/{orderId}", fields: ["status"], unencrypted: true }] };
    const ORDERS = 600;

    const prepare = async (dbStub: DbStub) => {
      await seedOrders(dbStub, org.ownerId, ORDERS);
      await dbStub.rulesApply(org.owner, rules);
      await drainAlarms(dbStub);
      for (const [i, embedding] of [[1, 0, 0], [0, 1, 0], [0.9, 0.1, 0]].entries()) {
        await dbStub.updateRecord(org.owner, `orders/o0000${i}`, { embedding });
      }
      await dbStub.createRecord(org.owner, "orders", { status: "common", address: { city: "Lisbon" }, n: 4999 }, { id: "o04999" });
    };
    await prepare(fresh.dbStub);
    await prepare(upgraded.dbStub);
    await storeAsLegacy(upgraded.dbStub);
    expect(await bodyTypes(upgraded.dbStub)).toEqual([{ t: "text", n: ORDERS + 1 }]);
    await wakeUnderNewCode(upgraded.dbStub);

    const run = () => Promise.all([fresh, upgraded].map(({ dbStub }) => Promise.all(QUERY_SUITE.map((req) => outcome(dbStub, org.owner, req)))));
    // While it re-encrypts, the same documents answer; only how they are found differs (no index
    // yet: vectors are scored from the documents themselves, at full precision).
    await runAlarm(upgraded.dbStub);
    const [expected, during] = await run();
    const found = (outcomes: Awaited<ReturnType<typeof outcome>>[]) => outcomes.map((o) => (o.error ? o.error.code : o.records!.map((r) => [r.id, r.data])));
    expect(found(during!)).toEqual(found(expected!).map((o, i) => (i === QUERY_SUITE.length - 1 ? "INDEX_REBUILDING" : o)));

    // Once done, everything is the same, how it was found included.
    await drainAlarms(upgraded.dbStub);
    for (const { dbStub } of [fresh, upgraded]) expect(await bodyTypes(dbStub)).toEqual([{ t: "blob", n: ORDERS + 1 }]);
    const [fromNew, fromUpgraded] = await run();
    expect(fromUpgraded).toEqual(fromNew);
    expect(fromNew![0]).toMatchObject({ records: [{ id: "o00000" }], explain: { indexUsed: "idx_entries_col_field(status)", rowsScanned: 1 } });
    expect(fromNew![6]).toMatchObject({ explain: { indexUsed: "collection_scan" } });
    expect(fromNew![8]).toMatchObject({ records: [{ id: "o00000" }, { id: "o00002" }, { id: "o00001" }] });
    expect(fromNew![9]).toMatchObject({ records: [{ id: "o00000" }] });
  });

  it("serves equality lookups from keyed hashes, refuses tampered or moved ciphertext, and keeps older keys readable", async () => {
    const org = await setupOrg("hashes");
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

  it("re-encrypts what a database stored in plaintext once woken under this version, staying correct throughout", async () => {
    const org = await setupOrg("migration");
    const { databaseId, dbStub } = await org.createDatabase("populated");
    await seedOrders(dbStub, org.ownerId, 600);
    await dbStub.rulesApply(org.owner, ORDER_RULES);
    await drainAlarms(dbStub);
    await dbStub.updateRecord(org.owner, "orders/o00001", { embedding: [1, 0, 0] });
    await dbStub.createRecord(org.owner, "notes", { text: CANARY }, { id: "n1", idempotencyKey: "n1" });
    const n1Hash = await createRequestHash("notes", "n1", { text: CANARY });
    await dbStub.createSession(org.owner, { agentId: org.ownerId, participants: [], metadata: { purpose: CANARY } });
    await dbStub.recordPageLogs(org.owner, [{ level: "warn", message: `before ${CANARY}` }]);
    await dbStub.createCheckpoint(org.owner, `before ${CANARY}`);

    // What the previous version stored: content, index values and vectors in plaintext.
    await storeAsLegacy(dbStub);
    expect((await leaks(dbStub)).length).toBeGreaterThan(0);
    expect(await findInStorage(dbStub, n1Hash)).toEqual(["_idempotency.request_hash"]);
    expect(await plainIndexEntries(dbStub)).toEqual({ values: expect.any(Number), vectors: 1 });

    await wakeUnderNewCode(dbStub);
    // The moment it is woken it encrypts: no plain index value or vector is left (not even until
    // the rebuild), and every value written from now on is sealed.
    expect(await plainIndexEntries(dbStub)).toEqual({ values: 0, vectors: 0 });
    const remaining = await remainingRows(dbStub);
    expect(remaining).toBeGreaterThan(600);
    expect(await dueTasks(dbStub)).toContain("encrypt_data");

    const rare = async () => {
      const res = (await dbStub.queryRecords(org.owner, q({ collection: "orders", where: { status: "rare" }, explain: true }))) as QueryResponse;
      return { ids: res.records.map((r) => r.id).sort(), indexUsed: res.explain?.indexUsed };
    };
    // While it re-encrypts, results stay correct; equality lookups scan meanwhile.
    expect(await rare()).toEqual({ ids: ["o00000"], indexUsed: "collection_scan" });
    await dbStub.createRecord(org.owner, "orders", { status: "rare", n: -1 }, { id: "fresh" });
    await runAlarm(dbStub);
    const mixed = await bodyTypes(dbStub);
    expect(mixed.map((m) => m.t)).toEqual(["blob", "text"]);
    expect(await rare()).toEqual({ ids: ["fresh", "o00000"], indexUsed: "collection_scan" });
    // Its organization shows the progress.
    const pending = ((await org.mcp("org_inspect", { section: "encryption" })).body as { status: string; dataEncryption: { pending: Array<{ databaseId: string; remainingRows: number; lastError: string | null }> } });
    expect(pending).toMatchObject({ status: "encrypting", dataEncryption: { pending: [{ databaseId, lastError: null }] } });
    expect(pending.dataEncryption.pending[0]!.remainingRows).toBeLessThan(remaining);

    // An idle database carries on by itself: each batch schedules the next from its alarm.
    expect(await dueTasks(dbStub)).toContain("encrypt_data");
    await drainAlarms(dbStub);
    expect(await remainingRows(dbStub)).toBe(0);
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
    expect((await org.mcp("org_inspect", { section: "encryption" })).body).toMatchObject({ status: "active", dataEncryption: { pending: [] } });
    // Everything written before is still there.
    expect(((await dbStub.queryLogs(org.owner, { search: "before" })) as LogsQueryResponse).entries.map((e) => e.message)).toContain(`before ${CANARY}`);

    // Waking it again changes nothing.
    await wakeUnderNewCode(dbStub);
    expect(await dueTasks(dbStub)).not.toContain("encrypt_data");
    expect(await rare()).toEqual({ ids: ["fresh", "o00000"], indexUsed: "idx_entries_col_field(status)" });
  });

  it("starts encrypting when woken even while its key cannot be used, and re-encrypts once it can", async () => {
    const org = await encryptingOrg("upgrade-key-revoked");
    const { databaseId, dbStub } = await org.createDatabase("upgrade");
    await dbStub.rulesApply(org.owner, ORDER_RULES);
    await seedOrders(dbStub, org.ownerId, 20);
    await drainAlarms(dbStub);
    await storeAsLegacy(dbStub);
    fakeAws.setKeyState(org.keyArn, "access-revoked");
    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS + 1);

    // The move to encrypted storage needs no key: it happens as the database is woken.
    await wakeUnderNewCode(dbStub);
    expect(await plainIndexEntries(dbStub)).toEqual({ values: 0, vectors: 0 });
    const meta = await runInDurableObject(dbStub, (_i, state) =>
      state.storage.sql.exec<{ k: string }>("SELECT k FROM _meta WHERE k IN ('data_encryption', 'data_encryption_migration') ORDER BY k").toArray().map((r) => r.k),
    );
    expect(meta).toEqual(["data_encryption", "data_encryption_migration"]);
    // Re-encrypting does: the alarm backs it off, runs what needs no key, and the organization shows why.
    await runAlarm(dbStub);
    expect(await bodyTypes(dbStub)).toEqual([{ t: "text", n: 20 }]);
    const blocked = ((await org.mcp("org_inspect", { section: "encryption" })).body as { dataEncryption: { pending: Array<{ databaseId: string; lastError: string | null }> } }).dataEncryption.pending;
    expect(blocked).toEqual([expect.objectContaining({ databaseId, lastError: expect.stringContaining("AccessDeniedException") })]);

    fakeAws.setKeyState(org.keyArn, "enabled");
    await runScheduledTasksNow(dbStub);
    expect(await bodyTypes(dbStub)).toEqual([{ t: "blob", n: 20 }]);
    expect(await leaks(dbStub)).toEqual([]);
    expect((await org.mcp("org_inspect", { section: "encryption" })).body).toMatchObject({ status: "active", dataEncryption: { pending: [] } });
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

    // Removing the organization's key rewraps the data key under the platform key: the data stays encrypted.
    await org.mcp("org_manage", { action: "remove_encryption" });
    await runRewraps(org.orgStub);
    await dbStub.createRecord(org.owner, "notes", { text: CANARY }, { id: "n2" });
    expect(await bodyTypes(dbStub)).toEqual([{ t: "blob", n: 2 }]);
    expect(await leaks(dbStub)).toEqual([]);
  });

  it("refuses to roll back to a checkpoint from before its data was fully encrypted, and rolls back to later ones", async () => {
    const org = await setupOrg("rollback");
    const { dbStub } = await org.createDatabase("rollback");
    await dbStub.rulesApply(org.owner, ORDER_RULES);
    await seedOrders(dbStub, org.ownerId, 300);
    await dbStub.createRecord(org.owner, "orders", { status: "open", note: CANARY }, { id: "a" });
    const plaintextDays = await dbStub.createCheckpoint(org.owner, "plaintext days");
    await storeAsLegacy(dbStub);

    await wakeUnderNewCode(dbStub);
    await runAlarm(dbStub);
    const during = await dbStub.createCheckpoint(org.owner, "while re-encrypting");
    await drainAlarms(dbStub);
    const encrypted = await dbStub.createCheckpoint(org.owner, "encrypted");
    await dbStub.updateRecord(org.owner, "orders/a", { status: "closed" });
    await dbStub.createRecord(org.owner, "orders", { status: "open", note: "after" }, { id: "b" });

    // Rolling back to the plaintext checkpoint would restore the data unencrypted: refused, saying
    // why, and nothing changes.
    const refused = await rejection(dbStub.rollbackToCheckpoint(org.owner, plaintextDays.checkpointId));
    expect(refused).toMatchObject({ code: "INVALID_QUERY", details: { checkpointId: plaintextDays.checkpointId, reason: "checkpoint_before_encryption" } });
    expect((refused as unknown as { message: string }).message).toContain("taken before this database encrypted its data");
    expect((refused as unknown as { hint: string }).hint).toContain("Every database now encrypts its data");
    expect(await rejection(dbStub.rollbackToCheckpoint(org.owner, during.checkpointId))).toMatchObject({
      code: "INVALID_QUERY",
      details: { reason: "checkpoint_during_reencryption" },
    });
    expect(await bodyTypes(dbStub)).toEqual([{ t: "blob", n: 302 }]);
    expect(((await dbStub.getRecord(org.owner, "orders/a")) as RecordEnvelope | null)?.data).toMatchObject({ status: "closed" });

    // A checkpoint taken since it finished restores, encrypted, and its index is rebuilt.
    await dbStub.rollbackToCheckpoint(org.owner, encrypted.checkpointId);
    await drainAlarms(dbStub);
    expect(await bodyTypes(dbStub)).toEqual([{ t: "blob", n: 301 }]);
    const open = (await dbStub.queryRecords(org.owner, q({ collection: "orders", where: { status: "open" }, explain: true }))) as QueryResponse;
    expect([open.records.map((r) => [r.id, r.data.note]), open.explain?.indexUsed]).toEqual([[["a", CANARY]], "idx_entries_col_field(status)"]);
    expect(await leaks(dbStub)).toEqual([]);
  });

  it("clones a database into one encrypted under its own data key", async () => {
    const org = await setupOrg("clone");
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

  it("says what sharing a database as a template means only while its organization's own key wraps its data key", async () => {
    const org = await encryptingOrg("template-notice");
    const { databaseId, dbStub } = await org.createDatabase("source");
    await dbStub.createRecord(org.owner, "orders", { status: "open", note: CANARY }, { id: "a" });
    expect((await setDatabaseTemplate(env, org.orgId, databaseId, { title: "Customer key" }))?.notice).toBe(CUSTOMER_KEY_TEMPLATE_NOTICE);
    expect((await dbStub.inspectOverview(org.owner)).database.customerManagedKey).toBe(true);

    // Under the platform key, a copy leaves no key of the organization's: no notice.
    await org.mcp("org_manage", { action: "remove_encryption" });
    await runRewraps(org.orgStub);
    expect((await setDatabaseTemplate(env, org.orgId, databaseId, { title: "Platform key" }))?.notice).toBeUndefined();
    expect((await dbStub.inspectOverview(org.owner)).database.customerManagedKey).toBe(false);
    // Its copies are encrypted all the same, each under its own data key.
    const fromTemplate = await createDatabase(env, org.owner, { name: "copy", template: `${org.orgId}/${databaseId}` });
    const copy = env.DATABASE_DO.getByName(doNames.database(org.orgId, fromTemplate.id));
    expect(((await copy.getRecord(org.owner, "orders/a")) as RecordEnvelope | null)?.data).toEqual({ status: "open", note: CANARY });
    expect(await bodyTypes(copy)).toEqual([{ t: "blob", n: 1 }]);
    expect(await leaks(copy)).toEqual([]);
  });

  it("searches only fields allowlisted with unencrypted: true, and refuses entries without it", async () => {
    const org = await setupOrg("fts-allowlist");
    const { dbStub } = await org.createDatabase("fts");
    const marked = { match: "orders/{orderId}", fields: ["note"], unencrypted: true };
    await dbStub.rulesApply(org.owner, { ...ORDER_RULES, fullTextFields: [marked] });
    await dbStub.createRecord(org.owner, "orders", { note: "quick fox", secret: `quick ${CANARY}`, embedding: [1, 0, 0] }, { id: "a" });
    await dbStub.createRecord(org.owner, "orders", { note: ["lazy", "quick dog"], status: "open" }, { id: "b" });

    const ids = async (req: QueryRequest) => ((await dbStub.queryRecords(org.owner, req)) as QueryResponse).records.map((r) => r.id).sort();
    expect(await ids(q({ collection: "orders", search: { query: "quick" } }))).toEqual(["a", "b"]);
    expect(await ids(q({ collection: "orders", search: { query: '"quick dog"', fields: ["note"] } }))).toEqual(["b"]);
    // Only the allowlisted field's text is in the index; the other field's canary never is.
    expect(await fullTextEntries(dbStub)).toEqual(["orders/a#note", "orders/b#note"]);
    expect(await leaks(dbStub)).toEqual([]);

    // Naming a field that is not allowlisted, or searching where nothing is, fails with a hint.
    expect(await outcome(dbStub, org.owner, q({ collection: "orders", search: { query: "quick", fields: ["secret"] } }))).toMatchObject({
      error: { code: "INVALID_QUERY", details: { fields: ["secret"], allowlistedFields: ["note"] }, hint: expect.stringContaining("unencrypted: true") },
    });
    expect(await outcome(dbStub, org.owner, q({ collection: "tickets", search: { query: "quick" } }))).toMatchObject({
      error: { code: "INVALID_QUERY", details: { allowlistedFields: [] }, hint: expect.stringContaining("unencrypted: true") },
    });

    // An entry without the marker is refused, and says what to add; the allowlist is reported.
    const unmarked = { ...ORDER_RULES, fullTextFields: [marked, { match: "orders/{orderId}", fields: ["secret"] }] };
    const plan = await dbStub.rulesPlan(org.owner, unmarked);
    expect(plan).toMatchObject({ valid: false, diagnostics: [{ message: expect.stringContaining("fullTextFields.1") }] });
    expect(plan.diagnostics).toHaveLength(1);
    expect(plan.diagnostics[0]!.message).toContain('Add "unencrypted": true to this entry');
    expect(await rejection(dbStub.rulesApply(org.owner, unmarked))).toMatchObject({
      code: "INVALID_RULES",
      details: { diagnostics: [{ message: expect.stringContaining("fullTextFields.1") }] },
    });
    const valid = await dbStub.rulesPlan(org.owner, { ...ORDER_RULES, fullTextFields: [marked] });
    expect(valid).toMatchObject({
      valid: true,
      fullTextEncryption: { unencrypted: [{ index: 0, match: "orders/{orderId}", fields: ["note"] }], notice: expect.stringContaining("unencrypted") },
    });
    expect((await dbStub.rulesGet(org.owner)).fullTextEncryption).toEqual({
      unencrypted: [{ index: 0, match: "orders/{orderId}", fields: ["note"] }],
      notice: expect.any(String),
    });

    // Vector search keeps working, encrypted.
    expect(await ids(q({ collection: "orders", vector: { field: "embedding", values: [1, 0, 0] } }))).toEqual(["a"]);
  });

  it("marks the full-text entries of a database that stored plaintext as it starts encrypting, keeping its search", async () => {
    const org = await setupOrg("fts-upgrade");
    const { dbStub } = await org.createDatabase("fts");
    const entries = [
      { match: "orders/{orderId}", fields: ["note"], unencrypted: true },
      { match: "orders/{orderId}", fields: ["body"], unencrypted: true },
      { match: "tickets/{ticketId}", fields: ["note"], unencrypted: true },
    ];
    await dbStub.rulesApply(org.owner, { ...ORDER_RULES, fullTextFields: entries });
    await seedOrders(dbStub, org.ownerId, 300);
    await dbStub.createRecord(org.owner, "orders", { note: "quick fox", body: "quick body", embedding: [1, 0, 0] }, { id: "a" });
    await dbStub.createRecord(org.owner, "tickets", { note: "quick ticket" }, { id: "t" });
    await drainAlarms(dbStub);

    // The previous version stored its rules without the marker, and indexed every entry in plaintext.
    await storeAsLegacy(dbStub);
    const before = await storedRules(dbStub);
    expect(before.fullTextFields!.every((e) => e.unencrypted === undefined)).toBe(true);
    const indexedBefore = await fullTextEntries(dbStub);
    expect(indexedBefore).toEqual(["orders/a#body", "orders/a#note", "tickets/t#note"]);

    // Woken, it marks every entry in the same transaction that starts its encryption: the rules
    // now say exactly what its search stores unencrypted, which is what it stored before.
    const wake = await statementsDuring(dbStub, () => wakeUnderNewCode(dbStub));
    expect(wake.filter(changesFullText)).toEqual(["DELETE FROM _fts_entries"]);
    const after = await storedRules(dbStub);
    expect(after.fullTextFields).toEqual(entries);
    expect(after.version).toBe(before.version + 1);
    const active = await dbStub.rulesGet(org.owner);
    expect(active.version).toBe(after.version);
    expect(active.fullTextFields).toEqual(entries);
    expect(active.fullTextEncryption).toMatchObject({
      unencrypted: [{ index: 0 }, { index: 1 }, { index: 2 }],
      marked: [
        { index: 0, match: "orders/{orderId}", fields: ["note"] },
        { index: 1, match: "orders/{orderId}", fields: ["body"] },
        { index: 2, match: "tickets/{ticketId}", fields: ["note"] },
      ],
      notice: expect.stringContaining("Flamingo added `unencrypted: true` to fullTextFields.0, fullTextFields.1, fullTextFields.2"),
    });

    const search = (collection: string, fields?: string[]) => q({ collection, search: { query: "quick", ...(fields ? { fields } : {}) } });
    const found = async (req: QueryRequest) => {
      const res = await outcome(dbStub, org.owner, req);
      return "error" in res ? res : res.records.map((r) => r.id).sort();
    };
    // Searches wait (retryably) for the rebuild, which follows the re-encryption of existing rows;
    // a write meanwhile indexes its own text at once.
    expect(await fullTextEntries(dbStub)).toEqual([]);
    expect(await found(search("orders"))).toMatchObject({ error: { code: "INDEX_REBUILDING" } });
    await runAlarm(dbStub);
    await dbStub.createRecord(org.owner, "orders", { note: "quick hare" }, { id: "b" });
    expect(await fullTextEntries(dbStub)).toEqual(["orders/b#note"]);
    await drainAlarms(dbStub);
    expect(await found(search("orders"))).toEqual(["a", "b"]);
    expect(await found(search("orders", ["body"]))).toEqual(["a"]);
    expect(await found(search("tickets"))).toEqual(["t"]);
    expect(await fullTextEntries(dbStub)).toEqual([...indexedBefore.slice(0, 2), "orders/b#note", indexedBefore[2]]);
    expect(await disallowedFullTextRows(dbStub)).toEqual([]);

    // Applying rules again is the owner's own choice: the note goes.
    const applied = await dbStub.rulesApply(org.owner, { ...ORDER_RULES, fullTextFields: entries.slice(0, 1) });
    expect(applied.fullTextEncryption).toEqual({ unencrypted: [{ index: 0, match: "orders/{orderId}", fields: ["note"] }], notice: expect.any(String) });
    expect((await dbStub.rulesGet(org.owner)).fullTextEncryption?.marked).toBeUndefined();
  });

  it("removes the full-text entries a database that already encrypted its data ignored", async () => {
    const org = await encryptingOrg("fts-inactive");
    const { dbStub } = await org.createDatabase("fts");
    const allowlisted = { match: "orders/{orderId}", fields: ["note"], unencrypted: true };
    await dbStub.rulesApply(org.owner, { ...ORDER_RULES, fullTextFields: [allowlisted] });
    await dbStub.createRecord(org.owner, "orders", { note: "quick fox", body: `quick ${CANARY}` }, { id: "a" });
    // The previous version encrypted this database already (under its organization's key), and
    // ignored an entry applied without the marker: nothing was indexed for it.
    await runInDurableObject(dbStub, (_i, state) => {
      const sql = state.storage.sql;
      const bundle = JSON.parse(sql.exec<{ bundle_json: string }>("SELECT bundle_json FROM _rules").one().bundle_json) as DatabaseRulesBundle;
      bundle.fullTextFields = [...bundle.fullTextFields!, { match: "orders/{orderId}", fields: ["body"] }];
      sql.exec("UPDATE _rules SET bundle_json = ?", JSON.stringify(bundle));
      sql.exec("DELETE FROM _meta WHERE k = 'fulltext_markers'");
    });
    const before = await storedRules(dbStub);

    const wake = await statementsDuring(dbStub, () => wakeUnderNewCode(dbStub));
    // Nothing it indexed changes: the index is neither deleted nor rebuilt, and search answers at once.
    expect(wake.filter(changesFullText)).toEqual([]);
    expect(await storedRules(dbStub)).toEqual({ version: before.version + 1, fullTextFields: [allowlisted] });
    expect((await dbStub.rulesGet(org.owner)).fullTextEncryption).toMatchObject({
      unencrypted: [{ index: 0, fields: ["note"] }],
      removed: [{ index: 1, match: "orders/{orderId}", fields: ["body"] }],
      notice: expect.stringContaining("Flamingo removed full-text entries without `unencrypted: true`"),
    });
    const searched = (await dbStub.queryRecords(org.owner, q({ collection: "orders", search: { query: "quick" } }))) as QueryResponse;
    expect(searched.records.map((r) => r.id)).toEqual(["a"]);
    expect(await fullTextEntries(dbStub)).toEqual(["orders/a#note"]);
    expect(await leaks(dbStub)).toEqual([]);
    expect(await dueTasks(dbStub)).not.toContain("reindex");
  });

  it("rebuilds allowlisted full-text entries in batches, refusing searches until they are complete", async () => {
    const org = await setupOrg("fts-rebuild");
    const { dbStub } = await org.createDatabase("fts");
    await seedOrders(dbStub, org.ownerId, INDEX_REBUILD_BATCH_RECORDS + 50);
    await dbStub.rulesApply(org.owner, { ...ORDER_RULES, fullTextFields: [{ match: "orders/{orderId}", fields: ["status"], unencrypted: true }] });
    const rare = q({ collection: "orders", search: { query: "rare" } });
    expect(await outcome(dbStub, org.owner, rare)).toMatchObject({ error: { code: "INDEX_REBUILDING", details: { indexUsed: "fts5_bm25" } } });
    await drainAlarms(dbStub);
    expect(await outcome(dbStub, org.owner, rare)).toMatchObject({ records: [{ id: "o00000" }] });
    expect((await fullTextEntries(dbStub)).length).toBe(INDEX_REBUILD_BATCH_RECORDS + 50);
  });

  it("keeps full-text entries in clones and copies, and marks those of rules copied from a database not woken since", async () => {
    const org = await setupOrg("fts-copies");
    const { databaseId, dbStub } = await org.createDatabase("source");
    const rules = {
      ...ORDER_RULES,
      fullTextFields: [
        { match: "orders/{orderId}", fields: ["note"], unencrypted: true },
        { match: "orders/{orderId}", fields: ["body"], unencrypted: true },
      ],
    };
    await dbStub.rulesApply(org.owner, rules);
    await dbStub.createRecord(org.owner, "orders", { note: "quick fox", body: "quick body" }, { id: "a" });

    const clone = await cloneDatabase(env, org.owner, { databaseId });
    await setDatabaseTemplate(env, org.orgId, databaseId, { title: "Source" });
    const fromTemplate = await createDatabase(env, org.owner, { name: "copy", template: `${org.orgId}/${databaseId}` });
    // A source still serving rules stored before every database encrypted (an object of the
    // previous version, while a deploy rolls out): the copy marks them, as an upgrade would.
    const legacyCopyId = createId("database");
    const manifest = await dbStub.exportCloneManifest(org.owner, { databaseId: legacyCopyId, name: "legacy copy" });
    const unmarked = { ...manifest, bundle: { ...manifest.bundle, fullTextFields: rules.fullTextFields.map(({ match, fields }) => ({ match, fields })) } };
    const fromLegacy = await createDatabaseCopy(
      env,
      org.owner,
      { name: "legacy copy", id: legacyCopyId, folderId: null, manifest: unmarked, copiedFrom: { kind: "clone", databaseId } },
      "api",
    );
    for (const id of [clone.database.id, fromTemplate.id, fromLegacy.database.id]) {
      const copy = env.DATABASE_DO.getByName(doNames.database(org.orgId, id));
      await drainAlarms(copy);
      const active = await copy.rulesGet(org.owner);
      expect(active.fullTextFields).toEqual(rules.fullTextFields);
      expect(active.fullTextEncryption?.unencrypted).toHaveLength(2);
      expect(active.fullTextEncryption?.marked).toEqual(id === fromLegacy.database.id ? [{ index: 0, match: "orders/{orderId}", fields: ["note"] }, { index: 1, match: "orders/{orderId}", fields: ["body"] }] : undefined);
      const searched = (await copy.queryRecords(org.owner, q({ collection: "orders", search: { query: "quick" } }))) as QueryResponse;
      expect(searched.records.map((r) => r.id)).toEqual(["a"]);
      expect(await fullTextEntries(copy)).toEqual(["orders/a#body", "orders/a#note"]);
      expect(await leaks(copy)).toEqual([]);
    }
  });
});

/** `count` records of `collection` written straight into storage, without index entries; `data(i)` is the i-th body. */
function seedRecords(dbStub: DbStub, ownerId: string, collection: string, count: number, data: (i: number) => Record<string, unknown>) {
  return runInDurableObject(dbStub, async (instance, state) => {
    const internals = instance as unknown as { keyring: DatabaseKeyring; records: RecordStore };
    await internals.keyring.prepareAll();
    const now = new Date().toISOString();
    state.storage.transactionSync(() => {
      for (let i = 0; i < count; i++) {
        const id = `r${String(i).padStart(5, "0")}`;
        const body = data(i);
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
          data: body,
        };
        internals.records.insertSync(record, collection, JSON.stringify(body));
      }
    });
  });
}

/** Index entries per field (`_index_entries`, `_vector_entries`, `_fts_entries`), as `table:field` → count. */
function entryFields(dbStub: DbStub) {
  return runInDurableObject(dbStub, (_i, state) =>
    Object.fromEntries(
      ["_index_entries", "_vector_entries", "_fts_entries"].flatMap((table) =>
        state.storage.sql
          .exec<{ field: string; n: number }>(`SELECT field, COUNT(*) AS n FROM ${table} GROUP BY field ORDER BY field`)
          .toArray()
          .map((r) => [`${table.slice(1, -8)}:${r.field}`, r.n]),
      ),
    ),
  );
}

/** Statements changing the full-text index (its schema setup aside). */
const changesFullText = (statement: string) => statement.includes("_fts_entries") && !statement.includes("CREATE");

describe("the full-text index", () => {
  // More records than one rebuild batch: a rules change leaves the rebuild unfinished.
  const MANY = INDEX_REBUILD_BATCH_RECORDS + 50;
  const marked = (match: string, fields: string[]) => ({ match, fields, unencrypted: true });
  const quick = (collection: string, fields?: string[]) =>
    q({ collection, search: { query: "quick", ...(fields ? { fields } : {}) } });

  it("holds only text allowlisted under the rules in force after every transaction that changes them", async () => {
    // A database whose entries are changed, mid-rebuild, before it is stored as the previous
    // version stored it, and woken under this one.
    const org = await setupOrg("fts-invariant");
    const { dbStub } = await org.createDatabase("fts");
    await seedRecords(dbStub, org.ownerId, "orders", MANY, (i) => ({ note: `quick ${i}`, body: `quick body ${i}` }));
    await seedRecords(dbStub, org.ownerId, "tickets", MANY, (i) => ({ note: `quick ticket ${i}` }));
    await dbStub.rulesApply(org.owner, {
      rules: DEFAULT_RULES_SOURCE,
      fullTextFields: [marked("orders/{orderId}", ["note", "body"]), marked("tickets/{ticketId}", ["note"])],
    });
    await drainAlarms(dbStub);
    expect(await entryFields(dbStub)).toEqual({ "fts:body": MANY, "fts:note": 2 * MANY });

    // Tickets' entry moves to another path template; the rebuild has not reached the tickets.
    await dbStub.rulesApply(org.owner, {
      rules: DEFAULT_RULES_SOURCE,
      fullTextFields: [marked("orders/{orderId}", ["note", "body"]), marked("archive/{ticketId}", ["note"])],
    });
    // It starts encrypting: nothing of the earlier index survives the transaction, and that
    // transaction's work on the index does not depend on how many rows it holds.
    await storeAsLegacy(dbStub);
    const wake = await statementsDuring(dbStub, () => wakeUnderNewCode(dbStub));
    expect(wake.filter(changesFullText)).toEqual(["DELETE FROM _fts_entries"]);
    expect(await fullTextEntries(dbStub)).toEqual([]);
    expect(await disallowedFullTextRows(dbStub)).toEqual([]);
    await drainAlarms(dbStub);
    expect(await entryFields(dbStub)).toEqual({ "fts:body": MANY, "fts:note": MANY });
    expect(await disallowedFullTextRows(dbStub)).toEqual([]);

    // Narrowed while encrypting: at once, before the rebuild has gone past the first batch.
    await dbStub.rulesApply(org.owner, { rules: DEFAULT_RULES_SOURCE, fullTextFields: [marked("orders/{orderId}", ["note"])] });
    expect(await outcome(dbStub, org.owner, quick("orders", ["note"]))).toMatchObject({ error: { code: "INDEX_REBUILDING" } });
    expect(await disallowedFullTextRows(dbStub)).toEqual([]);
    await drainAlarms(dbStub);
    expect(await entryFields(dbStub)).toEqual({ "fts:note": MANY });
    expect(await disallowedFullTextRows(dbStub)).toEqual([]);
  });

  it("drops the text of fields removed from an entry (narrowing it), and the entries of other indexes no longer declared", async () => {
    const org = await setupOrg("fts-narrow");
    const { dbStub } = await org.createDatabase("fts");
    await seedRecords(dbStub, org.ownerId, "orders", MANY, (i) => ({
      note: `quick ${i}`,
      body: `quick body ${i}`,
      status: "open",
      address: { city: "Porto" },
      embedding: [1, 0, 0],
    }));
    await dbStub.rulesApply(org.owner, { ...ORDER_RULES, fullTextFields: [marked("orders/{orderId}", ["note", "body"])] });
    await drainAlarms(dbStub);
    expect(await entryFields(dbStub)).toEqual({ "fts:body": MANY, "fts:note": MANY, "index:address.city": MANY, "index:status": MANY, "vector:embedding": MANY });

    await dbStub.rulesApply(org.owner, {
      rules: DEFAULT_RULES_SOURCE,
      indexedFields: [{ match: "orders/{orderId}", fields: ["status"] }],
      fullTextFields: [marked("orders/{orderId}", ["note"])],
    });
    // Only what the first rebuild batch wrote under the new settings is left.
    expect(await entryFields(dbStub)).toEqual({ "fts:note": INDEX_REBUILD_BATCH_RECORDS, "index:status": INDEX_REBUILD_BATCH_RECORDS });
    expect(await disallowedFullTextRows(dbStub)).toEqual([]);
    expect(await outcome(dbStub, org.owner, quick("orders", ["note"]))).toMatchObject({ error: { code: "INDEX_REBUILDING" } });
    await drainAlarms(dbStub);
    expect(await entryFields(dbStub)).toEqual({ "fts:note": MANY, "index:status": MANY });
    expect(await outcome(dbStub, org.owner, { ...quick("orders", ["note"]), limit: 1 })).toMatchObject({ records: [expect.anything()] });
  });

  it("drops the text of a removed entry", async () => {
    const org = await setupOrg("fts-remove");
    const { dbStub } = await org.createDatabase("fts");
    await seedRecords(dbStub, org.ownerId, "tickets", MANY, (i) => ({ note: `quick ticket ${i}` }));
    await dbStub.rulesApply(org.owner, {
      rules: DEFAULT_RULES_SOURCE,
      fullTextFields: [marked("orders/{orderId}", ["note"]), marked("tickets/{ticketId}", ["note"])],
    });
    await dbStub.createRecord(org.owner, "orders", { note: "quick order" }, { id: "a" });
    await drainAlarms(dbStub);
    expect((await fullTextEntries(dbStub)).length).toBe(MANY + 1);

    await dbStub.rulesApply(org.owner, { rules: DEFAULT_RULES_SOURCE, fullTextFields: [marked("orders/{orderId}", ["note"])] });
    // No ticket's text is left, though the rebuild has not gone past its first batch.
    expect(await fullTextEntries(dbStub)).toEqual(["orders/a#note"]);
    expect(await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("SELECT v FROM _meta WHERE k = 'index_rebuild'").toArray())).toHaveLength(1);
    await drainAlarms(dbStub);
    expect(await fullTextEntries(dbStub)).toEqual(["orders/a#note"]);
    expect(await disallowedFullTextRows(dbStub)).toEqual([]);
  });

  it("drops the text of documents a changed path template no longer covers", async () => {
    const org = await setupOrg("fts-template");
    const { dbStub } = await org.createDatabase("fts");
    await seedRecords(dbStub, org.ownerId, "orders", MANY, (i) => ({ note: `quick ${i}` }));
    await dbStub.rulesApply(org.owner, { rules: DEFAULT_RULES_SOURCE, fullTextFields: [marked("orders/{orderId}", ["note"])] });
    await drainAlarms(dbStub);
    expect((await fullTextEntries(dbStub)).length).toBe(MANY);

    await dbStub.rulesApply(org.owner, { rules: DEFAULT_RULES_SOURCE, fullTextFields: [marked("archive/{orderId}", ["note"])] });
    expect(await fullTextEntries(dbStub)).toEqual([]);
    await dbStub.createRecord(org.owner, "archive", { note: "quick archived" }, { id: "x" });
    await drainAlarms(dbStub);
    expect(await fullTextEntries(dbStub)).toEqual(["archive/x#note"]);
    expect(await disallowedFullTextRows(dbStub)).toEqual([]);
  });

  it("drops every full-text entry when a database that stored plaintext is woken mid-rebuild, in one statement however many rows", async () => {
    const org = await setupOrg("fts-mid-rebuild");
    const { dbStub } = await org.createDatabase("fts");
    await seedRecords(dbStub, org.ownerId, "tickets", MANY, (i) => ({ note: `quick ticket ${i}` }));
    await dbStub.rulesApply(org.owner, { rules: DEFAULT_RULES_SOURCE, fullTextFields: [marked("tickets/{ticketId}", ["note"])] });
    await drainAlarms(dbStub);
    // The entry moves to another path template; the rebuild stops after one batch.
    await dbStub.rulesApply(org.owner, { rules: DEFAULT_RULES_SOURCE, fullTextFields: [marked("archive/{ticketId}", ["note"])] });
    await seedRecords(dbStub, org.ownerId, "archive", 1, () => ({ note: "quick archived" }));
    await storeAsLegacy(dbStub);

    // Woken, it deletes them all with one statement, not row by row.
    const wake = await statementsDuring(dbStub, () => wakeUnderNewCode(dbStub));
    expect(wake.filter(changesFullText)).toEqual(["DELETE FROM _fts_entries"]);
    expect(await fullTextEntries(dbStub)).toEqual([]);
    await drainAlarms(dbStub);
    expect(await fullTextEntries(dbStub)).toEqual(["archive/r00000#note"]);
    expect(await disallowedFullTextRows(dbStub)).toEqual([]);
  });

  it("leaves no text of a removed entry while the key is unavailable and the rebuild cannot run", async () => {
    const org = await encryptingOrg("fts-key-gone");
    const { dbStub } = await org.createDatabase("fts");
    await seedRecords(dbStub, org.ownerId, "tickets", MANY, (i) => ({ note: `quick ticket ${CANARY} ${i}` }));
    await dbStub.rulesApply(org.owner, {
      rules: DEFAULT_RULES_SOURCE,
      fullTextFields: [marked("orders/{orderId}", ["note"]), marked("tickets/{ticketId}", ["note"])],
    });
    await drainAlarms(dbStub);
    expect((await fullTextEntries(dbStub)).length).toBe(MANY);

    await dbStub.rulesApply(org.owner, { rules: DEFAULT_RULES_SOURCE, fullTextFields: [marked("orders/{orderId}", ["note"])] });
    fakeAws.setKeyState(org.keyArn, "access-revoked");
    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS + 1);
    // The rebuild needs the key: it does not get past its first batch.
    await runAlarm(dbStub);
    expect(await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("SELECT v FROM _meta WHERE k = 'index_format'").toArray())).toEqual([]);
    expect(await fullTextEntries(dbStub)).toEqual([]);
    expect(await findInStorage(dbStub, CANARY)).toEqual([]);

    fakeAws.setKeyState(org.keyArn, "enabled");
    await runScheduledTasksNow(dbStub);
    await drainAlarms(dbStub);
    expect(await fullTextEntries(dbStub)).toEqual([]);
  });

  it("rebuilds only what the restored rules allowlist after a rollback", async () => {
    const org = await setupOrg("fts-rollback");
    const { dbStub } = await org.createDatabase("fts");
    await dbStub.rulesApply(org.owner, { rules: DEFAULT_RULES_SOURCE, fullTextFields: [marked("orders/{orderId}", ["note"])] });
    await dbStub.createRecord(org.owner, "orders", { note: "quick", body: "quick body" }, { id: "a" });
    const checkpoint = await dbStub.createCheckpoint(org.owner, "notes only");
    await dbStub.rulesApply(org.owner, { rules: DEFAULT_RULES_SOURCE, fullTextFields: [marked("orders/{orderId}", ["body"])] });
    expect(await fullTextEntries(dbStub)).toEqual(["orders/a#body"]);

    await dbStub.rollbackToCheckpoint(org.owner, checkpoint.checkpointId);
    expect(await fullTextEntries(dbStub)).toEqual(["orders/a#note"]);
    expect(await disallowedFullTextRows(dbStub)).toEqual([]);
  });
});
