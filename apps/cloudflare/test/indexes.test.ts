import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DEFAULT_QUERY_LIMIT, type QueryRequest, type QueryResponse, type RecordEnvelope } from "@flamingo/protocol";
import { DEFAULT_RULES_SOURCE } from "@flamingo/core";
import type { DatabaseKeyring } from "../src/dos/database-keyring.ts";
import type { RecordStore } from "../src/dos/record-store.ts";
import { type DbStub, setupOrg } from "./encryption-helpers.ts";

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

    const rare = q({ collection: "orders", where: { status: "rare" }, explain: true });

    // Writes on both sides of the rebuild's cursor.
    await dbStub.createRecord(org.owner, "orders", { status: "rare", n: -1 }, { id: "fresh" });
    await dbStub.updateRecord(org.owner, "orders/o05999", { status: "rare" });

    let runs = 0;
    while ((await indexState(dbStub)).index_format === undefined) {
      await runDurableObjectAlarm(dbStub);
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
});
