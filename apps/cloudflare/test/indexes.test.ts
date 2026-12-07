import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DEFAULT_QUERY_LIMIT, type QueryRequest, type QueryResponse, type RecordEnvelope } from "@flamingo/protocol";
import { DEFAULT_RULES_SOURCE } from "@flamingo/core";
import type { DatabaseKeyring } from "../src/dos/database-keyring.ts";
import type { RecordStore } from "../src/dos/record-store.ts";
import { type DbStub, drainAlarms, dueTasks, holdAlarms, rejection, runAlarm, setupOrg } from "./encryption-helpers.ts";

/**
 * Index maintenance: a stale index (new field settings, a new index format, a database that
 * started encrypting its data) is rebuilt in bounded batches, and no query answers from it
 * until a full pass has completed.
 */

function q(req: Partial<QueryRequest> & { collection: string }): QueryRequest {
  return { collectionGroup: false, limit: DEFAULT_QUERY_LIMIT, explain: false, ...req };
}

/** `count` orders written straight into storage, without index entries. */
function seedOrders(dbStub: DbStub, ownerId: string, count: number) {
  return runInDurableObject(dbStub, async (instance, state) => {
    const internals = instance as unknown as { keyring: DatabaseKeyring; records: RecordStore };
    await internals.keyring.prepareAll();
    const now = new Date().toISOString();
    state.storage.transactionSync(() => {
      for (let i = 0; i < count; i++) {
        const id = `o${String(i).padStart(5, "0")}`;
        const data = { status: i === 0 ? "rare" : "common", n: i };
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

const indexState = (dbStub: DbStub) =>
  runInDurableObject(dbStub, (_i, state) =>
    Object.fromEntries(
      state.storage.sql
        .exec<{ k: string; v: string }>("SELECT k, v FROM _meta WHERE k IN ('index_format', 'index_rebuild')")
        .toArray()
        .map((r) => [r.k, r.v]),
    ),
  );

describe("index maintenance", () => {
  it("rebuilds a stale index in bounded batches across alarms, keeping writes made meanwhile", async () => {
    const org = await setupOrg("rebuild");
    const { dbStub } = await org.createDatabase("large");
    await seedOrders(dbStub, org.ownerId, 6000);
    await dbStub.rulesApply(org.owner, { rules: DEFAULT_RULES_SOURCE, indexedFields: [{ match: "orders/{orderId}", fields: ["status"] }] });

    // Applying the rules rebuilt one batch, not the whole database: lookups stay off.
    const midway = await indexState(dbStub);
    expect(midway.index_format).toBeUndefined();
    expect(JSON.parse(midway.index_rebuild!)).toMatchObject({ after: expect.stringMatching(/^orders\/o/) });

    // Meanwhile a query the index will serve cannot be answered completely: retry, not "add an index".
    const rare = q({ collection: "orders", where: { status: "rare" }, explain: true });
    expect(await rejection(dbStub.queryRecords(org.owner, rare))).toMatchObject({ code: "INDEX_REBUILDING", retryable: true });

    // Writes on both sides of the rebuild's cursor.
    await dbStub.createRecord(org.owner, "orders", { status: "rare", n: -1 }, { id: "fresh" });
    await dbStub.updateRecord(org.owner, "orders/o05999", { status: "rare" });

    let runs = 0;
    while ((await indexState(dbStub)).index_format === undefined) {
      await runAlarm(dbStub);
      runs++;
    }
    expect(runs).toBeGreaterThan(1);
    expect(await indexState(dbStub)).toEqual({ index_format: expect.any(String) });
    const res = (await dbStub.queryRecords(org.owner, rare)) as QueryResponse;
    expect({ ids: res.records.map((r) => r.id).sort(), indexUsed: res.explain?.indexUsed }).toEqual({
      ids: ["fresh", "o00000", "o05999"],
      indexUsed: "idx_entries_col_field(status)",
    });
  });

  it("scans instead of trusting entries from an older index format, until an alarm rebuilds them", async () => {
    const org = await setupOrg("old-format");
    const { dbStub } = await org.createDatabase("orders");
    await dbStub.rulesApply(org.owner, { rules: DEFAULT_RULES_SOURCE, indexedFields: [{ match: "orders/{orderId}", fields: ["status"] }] });
    await dbStub.createRecord(org.owner, "orders", { status: "rare" }, { id: "a" });
    await dbStub.createRecord(org.owner, "orders", { status: "common" }, { id: "b" });
    const rare = async () => {
      const res = (await dbStub.queryRecords(org.owner, q({ collection: "orders", where: { status: "rare" }, explain: true }))) as QueryResponse;
      return { ids: res.records.map((r) => r.id), indexUsed: res.explain?.indexUsed };
    };
    expect(await rare()).toEqual({ ids: ["a"], indexUsed: "idx_entries_col_field(status)" });

    // The test runs the alarm (the runtime would run a rebuild set for "now" on its own, at any moment).
    await holdAlarms(dbStub);
    await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("UPDATE _meta SET v = '2' WHERE k = 'index_format'"));
    // The same answer, from the documents themselves; the query is what schedules the rebuild.
    expect(await rare()).toEqual({ ids: ["a"], indexUsed: "collection_scan" });
    expect(await dueTasks(dbStub)).toContain("reindex");
    await drainAlarms(dbStub);
    expect(await indexState(dbStub)).toEqual({ index_format: expect.not.stringMatching(/^2$/) });
    expect(await rare()).toEqual({ ids: ["a"], indexUsed: "idx_entries_col_field(status)" });
  });

  it("never answers full-text or vector queries from a stale index", async () => {
    const org = await setupOrg("stale-search");
    const { dbStub } = await org.createDatabase("search");
    await dbStub.rulesApply(org.owner, {
      rules: DEFAULT_RULES_SOURCE,
      fullTextFields: [{ match: "notes/{noteId}", fields: ["text"], unencrypted: true }],
      vectorFields: [{ match: "notes/{noteId}", fields: { embedding: { dimensions: 3, metric: "cosine" as const } } }],
    });
    await dbStub.createRecord(org.owner, "notes", { text: "quick fox", embedding: [1, 0, 0] }, { id: "a" });
    await dbStub.createRecord(org.owner, "notes", { text: "quick dog", embedding: [0, 1, 0] }, { id: "b" });
    await dbStub.createRecord(org.owner, "notes", { text: "slow cat", embedding: [0.9, 0.1, 0] }, { id: "c" });

    // A rebuild that failed partway: the index (full-text entries included) is stale and holds only some entries.
    const outcome = await runInDurableObject(dbStub, async (instance, state) => {
      state.storage.sql.exec("DELETE FROM _meta WHERE k IN ('index_format', 'fulltext_index')");
      state.storage.sql.exec("DELETE FROM _fts_entries WHERE record_path != 'notes/a'");
      state.storage.sql.exec("DELETE FROM _vector_entries WHERE record_path != 'notes/a'");
      const db = instance as unknown as { queryRecords(auth: unknown, req: QueryRequest): Promise<QueryResponse> };
      const search = await db.queryRecords(org.owner, q({ collection: "notes", search: { query: "quick" } })).then(
        (res) => res.records.map((r) => r.id),
        // The canonical envelope, as every entry into the database reports a failure.
        (err: Error) => {
          const { code, retryable, hint } = JSON.parse(err.message).error as { code: string; retryable: boolean; hint: string };
          return { code, retryable, hint };
        },
      );
      const vector = await db.queryRecords(org.owner, q({ collection: "notes", vector: { field: "embedding", values: [1, 0, 0] } }));
      return { search, vector: vector.records.map((r) => r.id) };
    });
    expect(outcome).toEqual({
      search: { code: "INDEX_REBUILDING", retryable: true, hint: expect.any(String) },
      // Answered from the documents themselves, best match first.
      vector: ["a", "c", "b"],
    });
  });
});
