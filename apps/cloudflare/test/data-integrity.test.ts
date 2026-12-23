import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { fromBase64Url, toBase64Url, utf8Bytes } from "@flamingo/core";
import { createId, type QueryRequest, type QueryResponse, type RecordEnvelope, type RecordsWatchResponse, type UsageEvent } from "@flamingo/protocol";
import { resolveAuthContext } from "../src/auth.ts";
import type { DatabaseDO } from "../src/dos/database-do.ts";
import { env } from "./env.ts";
import { rejection, setupOrg } from "./encryption-helpers.ts";

describe("write preparation", () => {
  it("rejects a conditional update if a replacement reuses the same version and timestamp", async () => {
    const org = await setupOrg("recreate");
    const { dbStub } = await org.createDatabase("docs");
    const path = "docs/item";
    const auth = org.owner;
    const first = await dbStub.createRecord(auth, "docs", { n: 1 }, { id: "item" }) as RecordEnvelope;
    const attempt = runInDurableObject(dbStub, async (instance, state) => {
      const db = instance as unknown as DatabaseDO;
      const hooks = instance as unknown as { verifyStagingAssetsInR2(ids: string[]): Promise<void> };
      const original = hooks.verifyStagingAssetsInR2;
      hooks.verifyStagingAssetsInR2 = async () => {
        hooks.verifyStagingAssetsInR2 = original;
        await db.deleteRecord(auth, path);
        await db.createRecord(auth, "docs", { n: 10 }, { id: "item" });
        state.storage.sql.exec("UPDATE _records SET created_at = ? WHERE path = ?", first.createdAt, path);
      };
      try {
        await db.updateRecord(auth, path, { n: 2 }, { ifVersion: 1 });
      } finally {
        hooks.verifyStagingAssetsInR2 = original;
      }
    });
    await expect(attempt).rejects.toThrow(/VERSION_CONFLICT/);
    expect(await dbStub.getRecord(auth, path)).toMatchObject({ version: 1, data: { n: 10 } });
  });

  for (const batch of [false, true]) {
    it(`reapplies ${batch ? "a whole batch" : "a patch"} after a concurrent increment`, async () => {
      const org = await setupOrg("drift");
      const { dbStub } = await org.createDatabase("counters");
      const auth = org.owner;
      const path = "docs/counter";
      await dbStub.createRecord(auth, "docs", { n: 0 }, { id: "counter" });

      // Force the other write to commit after this write prepared its data, before its transaction.
      await runInDurableObject(dbStub, async (instance) => {
        const db = instance as unknown as DatabaseDO;
        const hooks = instance as unknown as { verifyStagingAssetsInR2(ids: string[]): Promise<void> };
        const original = hooks.verifyStagingAssetsInR2;
        let checks = 0;
        hooks.verifyStagingAssetsInR2 = async (ids) => {
          await original.call(instance, ids);
          if (++checks === (batch ? 2 : 1)) {
            await db.updateRecord(auth, path, { n: { $inc: 1 }, other: "keep" });
          }
        };
        try {
          const data = { n: { $inc: 2 }, mine: true };
          if (batch) {
            await db.batch(auth, [
              { op: "update", path, data },
              { op: "create", collection: "log", id: "once", data: { done: true } },
            ]);
          } else {
            await db.updateRecord(auth, path, data);
          }
        } finally {
          hooks.verifyStagingAssetsInR2 = original;
        }
      });
      expect(await dbStub.getRecord(auth, path)).toMatchObject({ version: 3, data: { n: 3, other: "keep", mine: true } });
      if (batch) expect(await dbStub.getRecord(auth, "log/once")).toMatchObject({ version: 1 });
      const guarded = batch
        ? dbStub.batch(auth, [
            { op: "delete", path: "log/once" },
            { op: "update", path, data: { n: 99 }, ifVersion: 2 },
          ])
        : dbStub.updateRecord(auth, path, { n: 99 }, { ifVersion: 2 });
      expect(await rejection(guarded)).toMatchObject({ code: "VERSION_CONFLICT" });
      if (batch) expect(await dbStub.getRecord(auth, "log/once")).toMatchObject({ version: 1 });
    });

    it(`applies one strongest reference policy per source in a ${batch ? "batch" : "single"} delete`, async () => {
      const org = await setupOrg("references");
      const { dbStub } = await org.createDatabase("refs");
      const path = "docs/target";
      await dbStub.createRecord(org.owner, "docs", {}, { id: "target" });
      const ref = { $ref: path, $onDelete: "nullify" };
      await dbStub.createRecord(org.owner, "docs", { a: ref, nested: [ref] }, { id: "keep" });
      await dbStub.createRecord(org.owner, "docs", { a: ref, b: { ...ref, $onDelete: "cascade" } }, { id: "remove" });
      await dbStub.createRecord(org.owner, "docs", {
        a: { ...ref, $onDelete: "cascade" }, b: { ...ref, $onDelete: "restrict" },
      }, { id: "block" });
      const remove = () => batch ? dbStub.batch(org.owner, [{ op: "delete", path }]) : dbStub.deleteRecord(org.owner, path);
      expect(await rejection(remove())).toMatchObject({ code: "REF_RESTRICTED" });
      const before = await dbStub.deleteRecord(org.owner, "docs/block");
      const after = await remove();
      expect(after.commitSeq).toBe(before.commitSeq! + 3);
      expect(await dbStub.getRecord(org.owner, "docs/keep")).toMatchObject({ version: 2, data: { a: null, nested: [null] } });
      expect(await dbStub.getRecord(org.owner, "docs/remove")).toBeNull();
    });
  }
});

it("truncates live snapshots at 1000 and keeps ordinary pages at 100", async () => {
  const org = await setupOrg("live-limit");
  const { dbStub } = await org.createDatabase("dashboard");
  const watch = (limit: number) => dbStub.watchRecords(org.owner, { collection: "docs", limit, timeoutMs: 0 });
  for (const limit of [0, -1, 1.5, 1001]) {
    expect(await rejection(watch(limit))).toMatchObject({ code: "INVALID_QUERY" });
  }
  await runInDurableObject(dbStub, (_, state) => {
    const now = new Date().toISOString();
    state.storage.sql.exec(
      `WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM ids WHERE i < 1001)
       INSERT INTO _records (collection_path, collection_name, id, path, data_json, owner_id, created_at, updated_at)
       SELECT 'docs', 'docs', 'd' || i, 'docs/d' || i, '{}', ?, ?, ? FROM ids`,
      org.ownerId, now, now,
    );
  });
  const { snapshot } = await watch(1000) as RecordsWatchResponse;
  expect(snapshot?.records).toHaveLength(1000);
  expect(snapshot?.truncated).toBe(true);
  const query = (limit: number) => dbStub.queryRecords(org.owner, {
    collection: "docs", collectionGroup: false, recursive: false, limit, explain: false,
  });
  expect((await query(100) as QueryResponse).records).toHaveLength(100);
  expect(await rejection(query(101))).toMatchObject({ code: "INVALID_QUERY" });
});

it("resumes a group query from the ordered values and full path after deletion or mutation", async () => {
  const org = await setupOrg("paging");
  const { dbStub } = await org.createDatabase("paging");
  for (const [parent, id, rank] of [["c", "a", 3], ["b", "z", 3], ["a", "z", 3], ["d", "x", 1]] as const) {
    await dbStub.createRecord(org.owner, `rooms/${parent}/docs`, { rank }, { id });
  }
  const req: QueryRequest = {
    collection: "docs", collectionGroup: true, limit: 2, explain: false, orderBy: [{ field: "rank", dir: "desc" }],
  };
  const page = async (cursor?: string) => await dbStub.queryRecords(org.owner, { ...req, cursor }) as QueryResponse;
  const first = await page();
  expect(first.records.map((r) => r.path)).toEqual(["rooms/a/docs/z", "rooms/b/docs/z"]);
  const cursor = first.nextCursor!;
  expect(JSON.parse(new TextDecoder().decode(fromBase64Url(cursor)))).toMatchObject({ v: 2, values: [3], path: "rooms/b/docs/z" });
  await dbStub.updateRecord(org.owner, "rooms/b/docs/z", { rank: 5 });
  expect((await page(cursor)).records.map((r) => r.id)).toEqual(["a", "x"]);
  await dbStub.deleteRecord(org.owner, "rooms/b/docs/z");
  expect((await page(cursor)).records.map((r) => r.id)).toEqual(["a", "x"]);
  for (const bad of ["", "rooms/b/docs/z", "!!!!", toBase64Url(utf8Bytes('{"v":2,"values":[]}'))]) {
    expect(await rejection(page(bad))).toMatchObject({ code: "INVALID_QUERY" });
  }
});

it("requires audiences on registration and refuses legacy providers before JWKS lookup", async () => {
  const { orgStub, orgId } = await setupOrg("audience");
  const provider = {
    id: "external", issuer: "https://identity.example", jwksUri: "https://identity.example/keys", claimMap: { uid: "sub" },
  };
  // @ts-expect-error Exercise a registration request from an older client without an audience.
  expect(await rejection(orgStub.addOidcProvider(provider))).toMatchObject({ code: "INVALID_QUERY" });
  for (const audience of ["", " ", [], ["client", " "]]) {
    expect(await rejection(orgStub.addOidcProvider({ ...provider, audience }))).toMatchObject({ code: "INVALID_QUERY" });
  }
  expect(await orgStub.getOidcProviders()).toEqual([]);
  await runInDurableObject(orgStub, (_, state) => {
    state.storage.sql.exec("INSERT INTO _oidc_providers (id, config_json) VALUES (?, ?)", provider.id, JSON.stringify(provider));
  });
  const encode = (value: unknown) => toBase64Url(utf8Bytes(JSON.stringify(value)));
  for (const alg of ["RS256", "ML-DSA-65"]) {
    const token = `${encode({ alg })}.${encode({ iss: provider.issuer, sub: "test" })}.AA`;
    await expect(resolveAuthContext(env, { orgId, token })).rejects.toMatchObject({
      code: "UNAUTHENTICATED", message: expect.stringContaining("audience"),
    });
  }
  await orgStub.addOidcProvider({ ...provider, audience: [" client "] });
  expect(await orgStub.getOidcProviders()).toEqual([{ ...provider, audience: ["client"] }]);
});

it("rolls billing forward on reads, ingestion, alarms and leases, preserving storage and late usage history", async () => {
  const { orgId, orgStub } = await setupOrg("billing");
  const expire = () => runInDurableObject(orgStub, (_, state) => {
    state.storage.sql.exec(`UPDATE _org_meta SET period_start = '2000-01-01T00:00:00.000Z',
      period_end = '2000-02-01T00:00:00.000Z', ops_used = 10, ops_leased = ops_limit, storage_used_bytes = 42`);
  });
  const now = new Date();
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  await expire();
  expect(await orgStub.getInternalOverview()).toMatchObject({ quota: { opsUsed: 0, resetsAt: end } });
  await expire();
  expect((await orgStub.getUsageReport()).quota).toMatchObject({ opsUsed: 0, resetsAt: end });
  await expire();
  await runInDurableObject(orgStub, async (instance, state) => {
    await (instance as unknown as { alarm(): Promise<void> }).alarm();
    expect(state.storage.sql.exec("SELECT ops_leased, period_end FROM _org_meta").one()).toEqual({ ops_leased: 0, period_end: end });
  });
  await expire();
  expect(await orgStub.requestQuotaLease({ databaseId: "db", requestedOps: 17 })).toMatchObject({ grantedOps: 17, resetsAt: end });
  await expire();
  const event: UsageEvent = {
    orgId, siteId: "site_1", eventId: createId("event"), principalId: null, sessionId: null,
    metric: "op.read", units: 3, ts: Date.now(),
  };
  const late = { ...event, eventId: createId("event"), ts: Date.UTC(2000, 0, 1) };
  expect(await orgStub.ingestUsageBatch([late, event, event])).toEqual({ ingested: 2 });
  expect(await orgStub.getUsageReport({ siteId: "site_1" })).toMatchObject({
    periodEnd: end, quota: { opsUsed: 3, storageBytesUsed: 42 }, totals: { "op.read": 3 },
  });
});

it("discards an expired local balance and shares one lease across concurrent reads", async () => {
  const org = await setupOrg("lease");
  const { dbStub } = await org.createDatabase("lease");
  const leased = () => runInDurableObject(org.orgStub, (_, state) =>
    state.storage.sql.exec<{ ops_leased: number }>("SELECT ops_leased FROM _org_meta").one().ops_leased);
  // Trigger initial lazy lease before expiring quota_resets_at.
  await dbStub.getRecord(org.owner, "docs/initial-lease");
  const initial = await leased();
  expect(initial).toBeGreaterThan(0);
  await runInDurableObject(dbStub, async (instance, state) => {
    state.storage.sql.exec("UPDATE _meta SET v = '2000-01-01T00:00:00.000Z' WHERE k = 'quota_resets_at'");
    const db = instance as unknown as DatabaseDO;
    await Promise.all(Array.from({ length: 10 }, () => db.getRecord(org.owner, "docs/absent")));
    const balance = state.storage.sql.exec<{ v: string }>("SELECT v FROM _meta WHERE k = 'quota_ops_remaining'").one();
    expect(Number(balance.v)).toBe(initial - 10);
  });
  expect(await leased()).toBe(initial * 2);
});
