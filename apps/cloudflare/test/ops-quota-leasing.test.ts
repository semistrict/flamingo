import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  type AuthContext,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import {
  OPS_LEASE_RETURN_METRIC,
  TEMPORARY_MAX_DATABASES,
  TEMPORARY_OPS_LIMIT,
} from "../src/dos/org-quota.ts";
import { IDLE_OPS_LEASE_RETURN_MS, USAGE_FLUSH_INTERVAL_MS } from "../src/dos/lifecycle/types.ts";
import type { ScheduledTasks } from "../src/dos/scheduled-tasks.ts";
import { env } from "./env.ts";
import { holdAlarms, rejection, type DbStub, type OrgStub } from "./encryption-helpers.ts";

async function setupOpsOrg(
  label: string,
  opts: {
    temporary?: boolean;
    opsLimit?: number;
    hardLimit?: boolean;
  } = {},
) {
  const orgId = createId("org");
  const ownerId = createId("user");
  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  await orgStub.initOrg({
    orgId,
    name: `Ops Quota ${label}`,
    ...opts,
  });
  await env.MEMBER_DO.getByName(doNames.member(orgId, ownerId)).upsertMember({
    orgId,
    principalId: ownerId,
    principalType: "user",
    roles: ["member"],
    dbGrants: ["*"],
  });
  const owner: AuthContext = {
    orgId,
    principalType: "user",
    uid: ownerId,
    issuer: null,
    member: { id: `mem_${orgId}:${ownerId}`, roles: ["member"], dbGrants: ["*"] },
    dbRoles: [],
    agent: null,
    session: null,
    claims: {},
    scopes: ["*"],
  };

  const createDatabase = async (name: string) => {
    const meta = await orgStub.createDatabase({ name, ownerId });
    const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, meta.id));
    await holdAlarms(dbStub);
    return { databaseId: meta.id, dbStub };
  };

  return { orgId, ownerId, owner, orgStub, createDatabase };
}

function readOrgOpsState(orgStub: OrgStub) {
  return runInDurableObject(orgStub, (_instance, state) =>
    state.storage.sql
      .exec<{ ops_limit: number; ops_leased: number; ops_used: number; period_start: string; period_end: string }>(
        "SELECT ops_limit, ops_leased, ops_used, period_start, period_end FROM _org_meta LIMIT 1",
      )
      .one(),
  );
}

function readDbOpsRemaining(dbStub: DbStub) {
  return runInDurableObject(dbStub, (_instance, state) =>
    Number(state.storage.sql.exec<{ v: string }>("SELECT v FROM _meta WHERE k = 'quota_ops_remaining'").one().v),
  );
}

/** Advance the database's task clock by `advanceMs` and run its alarm. */
async function triggerUsageFlushAlarm(dbStub: DbStub, advanceMs = USAGE_FLUSH_INTERVAL_MS + 1_000) {
  await runInDurableObject(dbStub, async (instance) => {
    const db = instance as unknown as { tasks: ScheduledTasks; alarm(): Promise<void> };
    const prevClock = db.tasks.clock;
    db.tasks.clock = { now: () => Date.now() + advanceMs };
    try {
      await db.alarm();
    } finally {
      db.tasks.clock = prevClock;
    }
  });
}

function readScheduledUsageFlushAt(dbStub: DbStub) {
  return runInDurableObject(dbStub, (_instance, state) => {
    const row = state.storage.sql
      .exec<{ run_at: number }>("SELECT run_at FROM _scheduled_tasks WHERE kind = 'usage_flush'")
      .toArray()[0];
    return row?.run_at ?? null;
  });
}

describe("ops quota lazy leasing, fair chunking, and idle return", () => {
  it("Test 1: all 5 databases in a 10k hard-limit / temporary org can read and write without starving at ops_used === 0", async () => {
    const tempOrg = await setupOpsOrg("temp-5-dbs", { temporary: true });
    const dbs = await Promise.all(
      Array.from({ length: TEMPORARY_MAX_DATABASES }, (_, i) => tempOrg.createDatabase(`temp-db-${i + 1}`)),
    );

    // Creating 5 databases lazily must not pre-lease any ops before their first request.
    const beforeUse = await readOrgOpsState(tempOrg.orgStub);
    expect(beforeUse.ops_limit).toBe(TEMPORARY_OPS_LIMIT);
    expect(beforeUse.ops_used).toBe(0);
    expect(beforeUse.ops_leased).toBe(0);

    // Every database (including DB3, DB4, and DB5) must write immediately without QUOTA_EXCEEDED.
    const recs = await Promise.all(
      dbs.map((db, i) =>
        db.dbStub.createRecord(
          tempOrg.owner,
          "notes",
          { index: i + 1 },
          { id: `n-${i + 1}` },
        ) as unknown as Promise<RecordEnvelope>,
      ),
    );
    expect(recs.map((r) => r.id)).toEqual(["n-1", "n-2", "n-3", "n-4", "n-5"]);

    // Under fair 10% chunk sizing (1,000 ops per DB on a 10,000-op org), 5 active DBs lease 5,000 total.
    const afterUse = await readOrgOpsState(tempOrg.orgStub);
    expect(afterUse.ops_leased).toBe(5_000);

    // Also verify a non-temporary 10k hard-limit org behaves identically across 5 DBs.
    const hardOrg = await setupOpsOrg("hard-10k-5-dbs", { opsLimit: 10_000, hardLimit: true });
    const hardDbs = await Promise.all(
      Array.from({ length: 5 }, (_, i) => hardOrg.createDatabase(`hard-db-${i + 1}`)),
    );
    const hardRecs = await Promise.all(
      hardDbs.map((db, i) =>
        db.dbStub.createRecord(
          hardOrg.owner,
          "items",
          { n: i + 1 },
          { id: `item-${i + 1}` },
        ) as unknown as Promise<RecordEnvelope>,
      ),
    );
    expect(hardRecs.map((r) => r.id)).toEqual(["item-1", "item-2", "item-3", "item-4", "item-5"]);
    expect((await readOrgOpsState(hardOrg.orgStub)).ops_leased).toBe(5_000);
  });

  it("Test 2: idle usage_flush returns unused ops leases across 25 DBs on a 10k hard-limit org", async () => {
    const org = await setupOpsOrg("idle-return-25-dbs", {
      opsLimit: 10_000,
      hardLimit: true,
    });

    // Run 5 batches of 5 databases (= 25 DBs total), triggering the 60s usage_flush alarm between batches.
    for (let batchIdx = 0; batchIdx < 5; batchIdx++) {
      const batch = await Promise.all(
        Array.from({ length: 5 }, (_, j) => org.createDatabase(`db-${batchIdx * 5 + j + 1}`)),
      );
      const written = await Promise.all(
        batch.map((db, j) => {
          const idx = batchIdx * 5 + j;
          return db.dbStub.createRecord(
            org.owner,
            "items",
            { i: idx },
            { id: `rec-${idx}` },
          ) as unknown as Promise<RecordEnvelope>;
        }),
      );
      expect(written).toHaveLength(5);

      // Hot-path flushUsageOutbox() must keep the local ops lease intact (only the 60s alarm returns it).
      if (batchIdx === 0) {
        await batch[0]!.dbStub.flushUsageOutbox();
        expect(await readDbOpsRemaining(batch[0]!.dbStub)).toBe(999);
      }

      // Trigger the idle usage_flush alarm (past 5m idle threshold) so idle leases return to OrgDO before the next batch.
      await Promise.all(
        batch.map(async (db) => {
          await triggerUsageFlushAlarm(db.dbStub, IDLE_OPS_LEASE_RETURN_MS + 1_000);
          expect(await readDbOpsRemaining(db.dbStub)).toBe(0);
        }),
      );
    }

    const finalState = await readOrgOpsState(org.orgStub);
    expect(finalState.ops_used).toBe(25);
    expect(finalState.ops_leased).toBe(25);

    // Internal ops.lease_return events must not pollute user-facing _usage_rollups.
    const rollupCount = await runInDurableObject(org.orgStub, (_instance, state) =>
      state.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM _usage_rollups WHERE metric = 'ops.lease_return'")
        .one().cnt,
    );
    expect(rollupCount).toBe(0);
  });

  it("Test 3: hard limit is still strictly enforced once 10,000 real ops are consumed", async () => {
    const org = await setupOpsOrg("hard-limit-enforced", {
      opsLimit: 10_000,
      hardLimit: true,
    });
    const [db1, db2] = await Promise.all([
      org.createDatabase("heavy-db"),
      org.createDatabase("peer-db"),
    ]);

    // 1 batch of 100 writes = 100 ops.
    const createOps = Array.from({ length: 100 }, (_, i) => ({
      op: "create" as const,
      collection: "items",
      id: `k-${String(i).padStart(3, "0")}`,
      data: { i },
    }));
    await db1.dbStub.batch(org.owner, createOps);

    // 99 queries returning 100 records each = 9,900 ops -> total 10,000 ops consumed.
    // Run in chunks of 10 sequentially-leased chunks (1,000 ops per lease chunk) to stay fast.
    for (let remainingQueries = 99; remainingQueries > 0; ) {
      const chunk = Math.min(9, remainingQueries);
      const results = await Promise.all(
        Array.from({ length: chunk }, () =>
          db1.dbStub.queryRecords(org.owner, {
            collection: "items",
            collectionGroup: false,
            limit: 100,
            explain: false,
          }) as unknown as Promise<QueryResponse>,
        ),
      );
      for (const res of results) expect(res.records).toHaveLength(100);
      remainingQueries -= chunk;
    }

    await triggerUsageFlushAlarm(db1.dbStub);
    const exhausted = await readOrgOpsState(org.orgStub);
    expect(exhausted.ops_used).toBe(10_000);
    expect(exhausted.ops_leased).toBe(10_000);

    // The 10,001st op on either database must fail with QUOTA_EXCEEDED.
    expect(
      await rejection(db1.dbStub.createRecord(org.owner, "items", { overflow: true }, { id: "over-1" })),
    ).toMatchObject({
      code: "QUOTA_EXCEEDED",
      details: { metric: "ops", scope: "org" },
    });
    expect(
      await rejection(db2.dbStub.getRecord(org.owner, "items/k-000")),
    ).toMatchObject({
      code: "QUOTA_EXCEEDED",
      details: { metric: "ops", scope: "org" },
    });

    // Also verify minOps prevents hoarding a partial lease that cannot satisfy a caller's batch.
    const partialOrg = await setupOpsOrg("no-partial-hoard", {
      opsLimit: 50,
      hardLimit: true,
    });
    const [p1, p2] = await Promise.all([
      partialOrg.createDatabase("p1"),
      partialOrg.createDatabase("p2"),
    ]);
    // Consume 45 ops via a 45-op batch on p1, leaving only 5 ops free on the org.
    await p1.dbStub.batch(
      partialOrg.owner,
      Array.from({ length: 45 }, (_, i) => ({
        op: "create" as const,
        collection: "items",
        id: `p-${i}`,
        data: { i },
      })),
    );
    await triggerUsageFlushAlarm(p1.dbStub);
    expect((await readOrgOpsState(partialOrg.orgStub)).ops_leased).toBe(45);

    // p2 asks for a 10-op batch (needs 10 > 5 remaining) -> fails AND must not hoard the 5 remaining ops.
    expect(
      await rejection(
        p2.dbStub.batch(
          partialOrg.owner,
          Array.from({ length: 10 }, (_, i) => ({
            op: "create" as const,
            collection: "items",
            id: `fail-${i}`,
            data: { i },
          })),
        ),
      ),
    ).toMatchObject({
      code: "QUOTA_EXCEEDED",
      details: { metric: "ops", scope: "org" },
    });
    expect((await readOrgOpsState(partialOrg.orgStub)).ops_leased).toBe(45);

    // Those 5 remaining ops are still available to satisfy a 5-op batch on p1.
    await p1.dbStub.batch(
      partialOrg.owner,
      Array.from({ length: 5 }, (_, i) => ({
        op: "create" as const,
        collection: "items",
        id: `fit-${i}`,
        data: { i },
      })),
    );
    await triggerUsageFlushAlarm(p1.dbStub);
    expect((await readOrgOpsState(partialOrg.orgStub)).ops_used).toBe(50);
  });

  it("Test 4: billing period rollover ignores prior-period ops.lease_return and delete handles pending outbox returns cleanly", async () => {
    const org = await setupOpsOrg("rollover-and-delete", {
      opsLimit: 10_000,
      hardLimit: true,
    });
    const db1 = await org.createDatabase("db-rollover");
    const db2 = await org.createDatabase("db-delete-pending");

    // DB1 leases 1,000 ops in the current billing period.
    await db1.dbStub.createRecord(org.owner, "items", { v: 1 }, { id: "a" });
    const beforeStale = await readOrgOpsState(org.orgStub);
    expect(beforeStale.ops_leased).toBe(1_000);

    // An ops.lease_return event from a PRIOR billing period must NOT subtract from the current period's ops_leased.
    const priorPeriodTs = Date.parse(beforeStale.period_start) - 60_000;
    const staleRes = await org.orgStub.ingestUsageBatch([
      {
        eventId: createId("event"),
        orgId: org.orgId,
        databaseId: db1.databaseId,
        principalId: null,
        sessionId: null,
        metric: OPS_LEASE_RETURN_METRIC,
        units: 500,
        ts: priorPeriodTs,
      },
    ]);
    expect(staleRes.ingested).toBe(1);
    expect((await readOrgOpsState(org.orgStub)).ops_leased).toBe(1_000);

    // DB2 leases 1,000 ops and writes 1 record (remaining = 999), then queues ops.lease_return
    // in _usage_outbox WITHOUT flushing it before DB2 is deleted.
    await db2.dbStub.createRecord(org.owner, "items", { v: 2 }, { id: "b" });
    expect((await readOrgOpsState(org.orgStub)).ops_leased).toBe(2_000);

    const lateEventId = createId("event");
    await runInDurableObject(db2.dbStub, (_instance, state) => {
      // Simulate returnUnusedOpsLeaseSync having run (quota_ops_remaining -> 0, current-period ops.lease_return queued)
      // plus an older prior-period ops.lease_return row that must NOT be returned on purge.
      state.storage.sql.exec("UPDATE _meta SET v = '0' WHERE k = 'quota_ops_remaining'");
      state.storage.sql.exec(
        "INSERT INTO _usage_outbox (event_id, principal_id, session_id, metric, units, ts) VALUES (?, NULL, NULL, 'ops.lease_return', ?, ?)",
        lateEventId,
        999,
        Date.now(),
      );
      state.storage.sql.exec(
        "INSERT INTO _usage_outbox (event_id, principal_id, session_id, metric, units, ts) VALUES (?, NULL, NULL, 'ops.lease_return', ?, ?)",
        createId("event"),
        500,
        priorPeriodTs,
      );
    });

    // Deleting DB2 must return the exact 999 pending current-period ops (NOT 0, and NOT 999 + 500 = 1499).
    await org.orgStub.deleteDatabase({ databaseId: db2.databaseId, confirmDatabaseId: db2.databaseId });
    expect((await readOrgOpsState(org.orgStub)).ops_leased).toBe(1_001);

    // A late in-flight ops.lease_return for the deleted DB2 must be ignored (no double-subtraction).
    const lateReplay = await org.orgStub.ingestUsageBatch([
      {
        eventId: lateEventId,
        orgId: org.orgId,
        databaseId: db2.databaseId,
        principalId: null,
        sessionId: null,
        metric: OPS_LEASE_RETURN_METRIC,
        units: 999,
        ts: Date.now(),
      },
    ]);
    expect(lateReplay.ingested).toBe(0);
    expect((await readOrgOpsState(org.orgStub)).ops_leased).toBe(1_001);
  });

  it("Test 5 (M1): checkpoint rollback zeroes resurrected PITR ops lease and returns unused ops lease without beating ops_limit", async () => {
    const org = await setupOpsOrg("checkpoint-rollback-ops-lease", {
      opsLimit: 10_000,
      hardLimit: true,
    });
    const db = await org.createDatabase("db-pitr-ops");

    // 1. Lease 1,000 ops via first write (remaining = 999), then take a checkpoint while lease is active.
    await db.dbStub.createRecord(org.owner, "items", { v: 1 }, { id: "a" });
    expect(await readDbOpsRemaining(db.dbStub)).toBe(999);
    expect((await readOrgOpsState(org.orgStub)).ops_leased).toBe(1_000);
    const cp = await db.dbStub.createCheckpoint(org.owner, "with-active-lease");

    // 2. Return unused ops lease via idle flush -> OrgDO.ops_leased drops back to 1.
    await triggerUsageFlushAlarm(db.dbStub, IDLE_OPS_LEASE_RETURN_MS + 1_000);
    expect(await readDbOpsRemaining(db.dbStub)).toBe(0);
    expect((await readOrgOpsState(org.orgStub)).ops_leased).toBe(1);

    // 3. Simulate a platform PITR bookmark restore rewinding _meta.quota_ops_remaining back to '1000',
    //    then run recordRestoredRollback(). It must force quota_ops_remaining to 0 so the DB cannot
    //    resurrect already-returned ops and bypass ops_limit.
    await runInDurableObject(db.dbStub, (_instance, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO _meta (k, v) VALUES ('quota_ops_remaining', '1000')");
    });
    await db.dbStub.recordRestoredRollback(org.owner, {
      restored: true,
      checkpointId: cp.checkpointId,
      bookmark: cp.bookmark,
      label: cp.label ?? null,
    });
    expect(await readDbOpsRemaining(db.dbStub)).toBe(0);
    expect((await readOrgOpsState(org.orgStub)).ops_leased).toBe(1);

    // 4. Local snapshot rollback path: lease a fresh 1,000 ops (remaining = 999), then roll back to checkpoint.
    //    beginRestoreRollback + restoreSnapshotSync must return the unused 999 ops cleanly and leave
    //    quota_ops_remaining === 0 without inflating ops_leased or beating ops_limit.
    await db.dbStub.createRecord(org.owner, "items", { v: 2 }, { id: "b" });
    expect(await readDbOpsRemaining(db.dbStub)).toBe(999);
    expect((await readOrgOpsState(org.orgStub)).ops_leased).toBe(1_001);

    const rb = await db.dbStub.rollbackToCheckpoint(org.owner, cp.checkpointId);
    expect(rb).toMatchObject({ restored: true, checkpointId: cp.checkpointId });
    expect(await readDbOpsRemaining(db.dbStub)).toBe(0);
    const afterRollback = await readOrgOpsState(org.orgStub);
    expect(afterRollback.ops_used).toBe(2);
    expect(afterRollback.ops_leased).toBe(2);
  });

  it("Test 6 (M2): usage_flush preserves ops lease on busy DB at 60s and returns it only after 5m idle", async () => {
    const org = await setupOpsOrg("idle-threshold-ops-lease", {
      opsLimit: 10_000,
      hardLimit: true,
    });
    const db = await org.createDatabase("db-busy-vs-idle");

    const opStart = Date.now();
    await db.dbStub.createRecord(org.owner, "items", { v: 1 }, { id: "busy-1" });
    const opEnd = Date.now();
    expect(await readDbOpsRemaining(db.dbStub)).toBe(999);
    expect((await readOrgOpsState(org.orgStub)).ops_leased).toBe(1_000);

    // Busy DB: running usage_flush at T + 60s must flush usage events, PRESERVE the ops lease,
    // and reschedule usage_flush for ~T + 5m.
    await triggerUsageFlushAlarm(db.dbStub, USAGE_FLUSH_INTERVAL_MS + 1_000);
    expect(await readDbOpsRemaining(db.dbStub)).toBe(999);
    const after60s = await readOrgOpsState(org.orgStub);
    expect(after60s.ops_used).toBe(1);
    expect(after60s.ops_leased).toBe(1_000);

    const nextFlushAt = await readScheduledUsageFlushAt(db.dbStub);
    expect(nextFlushAt).not.toBeNull();
    expect(nextFlushAt!).toBeGreaterThanOrEqual(opStart + IDLE_OPS_LEASE_RETURN_MS);
    expect(nextFlushAt!).toBeLessThanOrEqual(opEnd + IDLE_OPS_LEASE_RETURN_MS + 1_000);

    // Idle DB: once T + 5m + 1s elapses with no further ops, usage_flush returns the unused 999 ops.
    await triggerUsageFlushAlarm(db.dbStub, IDLE_OPS_LEASE_RETURN_MS + 1_000);
    expect(await readDbOpsRemaining(db.dbStub)).toBe(0);
    const afterIdle = await readOrgOpsState(org.orgStub);
    expect(afterIdle.ops_used).toBe(1);
    expect(afterIdle.ops_leased).toBe(1);
    expect(await readScheduledUsageFlushAt(db.dbStub)).toBeNull();
  });
});
