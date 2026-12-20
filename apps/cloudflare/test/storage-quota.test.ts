import { runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  RESTORE_WINDOW_MS,
  type AssetIntentResponse,
  type AuthContext,
  type QuotaLease,
} from "@flamingo/protocol";
import { ASSET_STAGING_TTL_MS } from "../src/dos/assets/types.ts";
import type { DatabaseLifecycleDependencies, DatabaseLifecycleStore } from "../src/dos/database-lifecycle.ts";
import { TEMPORARY_STORAGE_LIMIT_BYTES } from "../src/dos/org-quota.ts";
import { env } from "./env.ts";
import { holdAlarms, ORIGIN, rejection, type DbStub } from "./encryption-helpers.ts";
import { useFakeSsec } from "./fake-r2-ssec.ts";

useFakeSsec();

const KiB = 1024;
const MiB = 1024 * 1024;
const absolute = (url: string) => (url.startsWith("/") ? `${ORIGIN}${url}` : url);

async function setupCustomOrg(
  label: string,
  opts: {
    temporary?: boolean;
    storageLimitBytes?: number;
    opsLimit?: number;
    hardLimit?: boolean;
  } = {},
) {
  const orgId = createId("org");
  const ownerId = createId("user");
  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  await orgStub.initOrg({
    orgId,
    name: `Storage Quota ${label}`,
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

function runAssetGc(dbStub: DbStub, now: number) {
  return runInDurableObject(dbStub, (instance) =>
    (instance as unknown as { runAssetGc(now: number): Promise<{ deletedAssets: number }> }).runAssetGc(now),
  );
}

describe("end-to-end storage quota enforcement", () => {
  it("enforces the 50 MiB storage cap on a temporary org for intents and small uploads", async () => {
    const org = await setupCustomOrg("temp-cap", { temporary: true });
    const { dbStub } = await org.createDatabase("temp-db");

    const usageBefore = await org.orgStub.getUsageReport();
    expect(usageBefore.quota.storageBytesLimit).toBe(TEMPORARY_STORAGE_LIMIT_BYTES);

    // 50 x 1 MiB intents fill the entire 50 MiB temporary workspace storage budget.
    for (let i = 0; i < 50; i++) {
      const intent = (await dbStub.createAssetIntent(org.owner, {
        filename: `chunk-${i}.bin`,
        mimeType: "application/octet-stream",
        sizeBytes: 1 * MiB,
      })) as AssetIntentResponse;
      expect(intent.status).toBe("staging");
    }

    // 51st 1 MiB intent must be rejected with QUOTA_EXCEEDED (metric: storage).
    expect(
      await rejection(
        dbStub.createAssetIntent(org.owner, {
          filename: "overflow.bin",
          mimeType: "application/octet-stream",
          sizeBytes: 1 * MiB,
        }),
      ),
    ).toMatchObject({
      code: "QUOTA_EXCEEDED",
      details: { metric: "storage", scope: "org" },
    });

    // Small proxy upload must also be rejected with QUOTA_EXCEEDED (metric: storage).
    expect(
      await rejection(
        dbStub.uploadSmallAsset(org.owner, {
          filename: "tiny.txt",
          mimeType: "text/plain",
          bytes: new Uint8Array(64 * KiB),
        }),
      ),
    ).toMatchObject({
      code: "QUOTA_EXCEEDED",
      details: { metric: "storage", scope: "org" },
    });
  });

  it("enforces hard-limit storage across multiple databases via OrgDO storage_leased_bytes", async () => {
    const org = await setupCustomOrg("multi-db", {
      hardLimit: true,
      storageLimitBytes: 2 * MiB,
    });
    const db1 = await org.createDatabase("db-one");
    const db2 = await org.createDatabase("db-two");

    // DB1 reserves 1.5 MiB -> succeeds.
    const intent1 = (await db1.dbStub.createAssetIntent(org.owner, {
      filename: "db1-file.bin",
      mimeType: "application/octet-stream",
      sizeBytes: 1.5 * MiB,
    })) as AssetIntentResponse;
    expect(intent1.status).toBe("staging");

    // DB2 attempts 1 MiB -> exceeds remaining 0.5 MiB org budget -> QUOTA_EXCEEDED.
    expect(
      await rejection(
        db2.dbStub.createAssetIntent(org.owner, {
          filename: "db2-too-big.bin",
          mimeType: "application/octet-stream",
          sizeBytes: 1 * MiB,
        }),
      ),
    ).toMatchObject({
      code: "QUOTA_EXCEEDED",
      details: { metric: "storage", scope: "org" },
    });

    // DB2 uploading 400 KiB fits within the remaining 0.5 MiB -> succeeds.
    const small = await db2.dbStub.uploadSmallAsset(org.owner, {
      filename: "db2-fits.bin",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array(400 * KiB),
    });
    expect(small.status).toBe("staged_verified");
    expect(small.sizeBytes).toBe(400 * KiB);
  });

  it("frees leased storage when a multipart upload intent is aborted", async () => {
    const partBytes = 5 * MiB;
    const org = await setupCustomOrg("abort-frees", {
      hardLimit: true,
      storageLimitBytes: 10 * MiB,
    });
    const db1 = await org.createDatabase("db-abort-1");
    const db2 = await org.createDatabase("db-abort-2");

    await runInDurableObject(db1.dbStub, (instance) => {
      (instance as unknown as { objects: { uploadPartBytes: number } }).objects.uploadPartBytes = partBytes;
    });

    const intent = (await db1.dbStub.createAssetIntent(org.owner, {
      filename: "big.bin",
      mimeType: "application/octet-stream",
      sizeBytes: 6 * MiB,
    })) as AssetIntentResponse;
    expect(intent.multipart).toBeDefined();

    // Only 4 MiB remains, so DB2 cannot reserve 5 MiB.
    expect(
      await rejection(
        db2.dbStub.createAssetIntent(org.owner, {
          filename: "blocked.bin",
          mimeType: "application/octet-stream",
          sizeBytes: 5 * MiB,
        }),
      ),
    ).toMatchObject({
      code: "QUOTA_EXCEEDED",
      details: { metric: "storage", scope: "org" },
    });

    // Abort DB1's multipart upload -> releases 6 MiB back to the org.
    const abortRes = await SELF.fetch(absolute(intent.multipart!.abort.url), {
      method: intent.multipart!.abort.method,
    });
    expect(abortRes.status).toBe(200);

    // DB2 can now reserve 5 MiB.
    const allowed = (await db2.dbStub.createAssetIntent(org.owner, {
      filename: "now-fits.bin",
      mimeType: "application/octet-stream",
      sizeBytes: 5 * MiB,
    })) as AssetIntentResponse;
    expect(allowed.status).toBe("staging");
  });

  it("frees storage when expired staging intents or orphaned committed assets are collected by GC", async () => {
    const org = await setupCustomOrg("gc-frees", {
      hardLimit: true,
      storageLimitBytes: 2 * MiB,
    });
    const db1 = await org.createDatabase("db-gc-1");
    const db2 = await org.createDatabase("db-gc-2");

    // 1. Expired staging intent (1.5 MiB) blocks DB2's 1 MiB intent until GC runs.
    await db1.dbStub.createAssetIntent(org.owner, {
      filename: "abandoned.bin",
      mimeType: "application/octet-stream",
      sizeBytes: 1.5 * MiB,
    });
    expect(
      await rejection(
        db2.dbStub.createAssetIntent(org.owner, {
          filename: "blocked-by-staging.bin",
          mimeType: "application/octet-stream",
          sizeBytes: 1 * MiB,
        }),
      ),
    ).toMatchObject({
      code: "QUOTA_EXCEEDED",
      details: { metric: "storage", scope: "org" },
    });

    expect(await runAssetGc(db1.dbStub, Date.now() + ASSET_STAGING_TTL_MS + 60_000)).toEqual({
      deletedAssets: 1,
    });

    // Now DB2 uploads 2 x 700 KiB = 1.4 MiB via uploadSmallAsset, commits both, then deletes them.
    const a1 = await db2.dbStub.uploadSmallAsset(org.owner, {
      filename: "a1.bin",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array(700 * KiB),
    });
    const a2 = await db2.dbStub.uploadSmallAsset(org.owner, {
      filename: "a2.bin",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array(700 * KiB),
    });
    await db2.dbStub.createRecord(org.owner, "files", { f1: { $asset: a1.assetId }, f2: { $asset: a2.assetId } }, { id: "pair" });
    await db2.dbStub.flushUsageOutbox();

    // Only ~648 KiB remains -> DB1 cannot reserve 1 MiB.
    expect(
      await rejection(
        db1.dbStub.createAssetIntent(org.owner, {
          filename: "blocked-by-committed.bin",
          mimeType: "application/octet-stream",
          sizeBytes: 1 * MiB,
        }),
      ),
    ).toMatchObject({
      code: "QUOTA_EXCEEDED",
      details: { metric: "storage", scope: "org" },
    });

    // Delete record so assets become orphans, advance past restore window, and run GC.
    await db2.dbStub.deleteRecord(org.owner, "files/pair");
    expect(await runAssetGc(db2.dbStub, Date.now() + RESTORE_WINDOW_MS + 60_000)).toEqual({
      deletedAssets: 2,
    });

    // Freed storage is immediately available to DB1 and storageBytesUsed drops back to 0.
    const freedIntent = (await db1.dbStub.createAssetIntent(org.owner, {
      filename: "after-orphan-gc.bin",
      mimeType: "application/octet-stream",
      sizeBytes: 1.5 * MiB,
    })) as AssetIntentResponse;
    expect(freedIntent.status).toBe("staging");
    expect((await org.orgStub.getUsageReport()).quota.storageBytesUsed).toBe(0);
  });

  it("returns leased and used storage when a database is deleted", async () => {
    const org = await setupCustomOrg("purge-frees", {
      hardLimit: true,
      storageLimitBytes: 2 * MiB,
    });
    const db1 = await org.createDatabase("db-purge-1");
    const db2 = await org.createDatabase("db-purge-2");

    await db1.dbStub.uploadSmallAsset(org.owner, {
      filename: "u1.bin",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array(800 * KiB),
    });
    await db1.dbStub.uploadSmallAsset(org.owner, {
      filename: "u2.bin",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array(800 * KiB),
    });
    await db1.dbStub.flushUsageOutbox();

    expect(
      await rejection(
        db2.dbStub.createAssetIntent(org.owner, {
          filename: "blocked.bin",
          mimeType: "application/octet-stream",
          sizeBytes: 1 * MiB,
        }),
      ),
    ).toMatchObject({
      code: "QUOTA_EXCEEDED",
      details: { metric: "storage", scope: "org" },
    });

    await org.orgStub.deleteDatabase({ databaseId: db1.databaseId, confirmDatabaseId: db1.databaseId });

    const ok = (await db2.dbStub.createAssetIntent(org.owner, {
      filename: "after-delete.bin",
      mimeType: "application/octet-stream",
      sizeBytes: 1.5 * MiB,
    })) as AssetIntentResponse;
    expect(ok.status).toBe("staging");
    expect((await org.orgStub.getUsageReport()).quota.storageBytesUsed).toBe(0);
  });

  it("does not burn storage quota when ops leases refresh repeatedly", async () => {
    const org = await setupCustomOrg("ops-independent", {
      hardLimit: true,
      storageLimitBytes: 2 * MiB,
      opsLimit: 50_000,
    });
    const db1 = await org.createDatabase("db-ops-1");
    const db2 = await org.createDatabase("db-ops-2");

    // Force multiple ops lease refreshes on DB1.
    for (let i = 0; i < 4; i++) {
      await runInDurableObject(db1.dbStub, (_instance, state) => {
        state.storage.sql.exec("UPDATE _meta SET v = '0' WHERE k = 'quota_ops_remaining'");
      });
      expect(await db1.dbStub.getRecord(org.owner, "docs/missing")).toBeNull();
    }

    // Ops refreshes must never consume OrgDO storage_leased_bytes.
    const leasedAfterOps = await runInDurableObject(
      org.orgStub,
      (_instance, state) =>
        state.storage.sql.exec<{ storage_leased_bytes: number }>("SELECT storage_leased_bytes FROM _org_meta").one()
          .storage_leased_bytes,
    );
    expect(leasedAfterOps).toBe(0);

    // Full 2 MiB storage budget must still be untouched and available to DB2.
    const full = (await db2.dbStub.createAssetIntent(org.owner, {
      filename: "full-2mb.bin",
      mimeType: "application/octet-stream",
      sizeBytes: 2 * MiB,
    })) as AssetIntentResponse;
    expect(full.status).toBe("staging");

    // Even 1 extra byte after 2 MiB is rejected.
    expect(
      await rejection(
        db1.dbStub.uploadSmallAsset(org.owner, {
          filename: "one-more.txt",
          mimeType: "text/plain",
          bytes: new Uint8Array(1),
        }),
      ),
    ).toMatchObject({
      code: "QUOTA_EXCEEDED",
      details: { metric: "storage", scope: "org" },
    });
  });

  it("allows uploads beyond storageLimitBytes on soft-limit orgs while tracking storage_used_bytes", async () => {
    const org = await setupCustomOrg("soft-limit", {
      hardLimit: false,
      storageLimitBytes: 100 * KiB,
    });
    const { dbStub } = await org.createDatabase("soft-db");

    const first = await dbStub.uploadSmallAsset(org.owner, {
      filename: "soft-1.bin",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array(200 * KiB),
    });
    const second = await dbStub.uploadSmallAsset(org.owner, {
      filename: "soft-2.bin",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array(200 * KiB),
    });
    expect(first.status).toBe("staged_verified");
    expect(second.status).toBe("staged_verified");

    await dbStub.flushUsageOutbox();
    const report = await org.orgStub.getUsageReport();
    expect(report.quota.storageBytesLimit).toBe(100 * KiB);
    expect(report.quota.storageBytesUsed).toBe(400 * KiB);
  });

  it("enforces storage quota on editRecordAsset", async () => {
    const org = await setupCustomOrg("text-edit-cap", {
      hardLimit: true,
      storageLimitBytes: 150 * KiB,
    });
    const { dbStub } = await org.createDatabase("edit-db");

    const initialText = "HEAD" + "a".repeat(100 * KiB);
    const uploaded = await dbStub.uploadSmallAsset(org.owner, {
      filename: "doc.txt",
      mimeType: "text/plain",
      bytes: new TextEncoder().encode(initialText),
    });
    await dbStub.createRecord(org.owner, "notes", { body: { $asset: uploaded.assetId } }, { id: "n1" });

    // Editing creates a new ~100 KiB object, which would exceed the 150 KiB org cap.
    expect(
      await rejection(
        dbStub.editRecordAsset(org.owner, {
          path: "notes/n1",
          field: "body",
          edits: [{ target: "HEAD", replacement: "TAIL" }],
        }),
      ),
    ).toMatchObject({
      code: "QUOTA_EXCEEDED",
      details: { metric: "storage", scope: "org" },
    });
  });

  it("H-1: allows parallel uploads exceeding a single lease chunk without spurious QUOTA_EXCEEDED", async () => {
    const org = await setupCustomOrg("parallel-intents", {
      hardLimit: true,
      storageLimitBytes: 20 * MiB,
    });
    const { dbStub } = await org.createDatabase("parallel-db");

    // 4 parallel 2 MiB intents on a fresh DB (chunk = 5 MiB, org 10% cap = 2 MiB).
    const intents = (await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        dbStub.createAssetIntent(org.owner, {
          filename: `parallel-${i}.bin`,
          mimeType: "application/octet-stream",
          sizeBytes: 2 * MiB,
        }),
      ),
    )) as AssetIntentResponse[];
    expect(intents.every((intent) => intent.status === "staging")).toBe(true);

    const orgStateAfterIntents = await runInDurableObject(org.orgStub, (_instance, state) =>
      state.storage.sql
        .exec<{ storage_limit_bytes: number; storage_leased_bytes: number }>(
          "SELECT storage_limit_bytes, storage_leased_bytes FROM _org_meta",
        )
        .one(),
    );
    expect(orgStateAfterIntents.storage_limit_bytes - orgStateAfterIntents.storage_leased_bytes).toBe(
      20 * MiB - 8 * MiB,
    );

    // Also test 4 parallel 500 KiB uploadSmallAsset calls when local lease has only 1.5 MiB remaining.
    const db2 = await org.createDatabase("parallel-small-db");
    // Prime DB2 with a 2 MiB lease and spend 500 KiB so exactly 1.5 MiB remains locally.
    const prime = await db2.dbStub.uploadSmallAsset(org.owner, {
      filename: "prime.bin",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array(500 * KiB),
    });
    expect(prime.status).toBe("staged_verified");
    const remainingBefore = await runInDurableObject(db2.dbStub, (_instance, state) =>
      Number(state.storage.sql.exec<{ v: string }>("SELECT v FROM _meta WHERE k = 'quota_storage_remaining'").one().v),
    );
    expect(remainingBefore).toBe(2 * MiB - 500 * KiB);

    const smallUploads = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        db2.dbStub.uploadSmallAsset(org.owner, {
          filename: `small-${i}.bin`,
          mimeType: "application/octet-stream",
          bytes: new Uint8Array(500 * KiB),
        }),
      ),
    );
    expect(smallUploads.every((u) => u.status === "staged_verified")).toBe(true);
  });

  it("M-2: resets legacy untracked pre-v2 local storage lease before spending or purging", async () => {
    const org = await setupCustomOrg("legacy-v2", {
      hardLimit: true,
      storageLimitBytes: 2 * MiB,
    });
    const { dbStub } = await org.createDatabase("legacy-db");

    // Simulate a pre-Wave-36 database carrying an untracked 50 MiB local storage lease.
    await runInDurableObject(dbStub, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM _meta WHERE k = 'storage_lease_v2'");
      state.storage.sql.exec("INSERT OR REPLACE INTO _meta (k, v) VALUES ('quota_storage_remaining', ?)", String(50 * MiB));
    });

    // Must NOT spend the untracked 50 MiB balance — OrgDO only has a 2 MiB limit.
    expect(
      await rejection(
        dbStub.createAssetIntent(org.owner, {
          filename: "too-big.bin",
          mimeType: "application/octet-stream",
          sizeBytes: 3 * MiB,
        }),
      ),
    ).toMatchObject({
      code: "QUOTA_EXCEEDED",
      details: { metric: "storage", scope: "org" },
    });

    const migrated = await runInDurableObject(dbStub, (_instance, state) => ({
      v2: state.storage.sql.exec<{ v: string }>("SELECT v FROM _meta WHERE k = 'storage_lease_v2'").toArray()[0]?.v ?? null,
      remaining: Number(
        state.storage.sql.exec<{ v: string }>("SELECT v FROM _meta WHERE k = 'quota_storage_remaining'").one().v,
      ),
    }));
    expect(migrated).toEqual({ v2: "1", remaining: 0 });
  });

  it("M-3: delivers storage lease returns idempotently through the usage outbox", async () => {
    const partBytes = 5 * MiB;
    const org = await setupCustomOrg("idempotent-return", {
      hardLimit: true,
      storageLimitBytes: 10 * MiB,
    });
    const db1 = await org.createDatabase("db-idem-1");
    await runInDurableObject(db1.dbStub, (instance) => {
      (instance as unknown as { objects: { uploadPartBytes: number } }).objects.uploadPartBytes = partBytes;
    });

    const intent = (await db1.dbStub.createAssetIntent(org.owner, {
      filename: "abort-me.bin",
      mimeType: "application/octet-stream",
      sizeBytes: 6 * MiB,
    })) as AssetIntentResponse;

    const abortRes = await SELF.fetch(absolute(intent.multipart!.abort.url), {
      method: intent.multipart!.abort.method,
    });
    expect(abortRes.status).toBe(200);

    // An idempotent storage.lease_return event must have been ingested by OrgDO.
    const recordedEvent = await runInDurableObject(org.orgStub, (_instance, state) =>
      state.storage.sql
        .exec<{ event_id: string; database_id: string; metric: string; units: number; ts: number }>(
          "SELECT event_id, database_id, metric, units, ts FROM _usage_events WHERE metric = 'storage.lease_return'",
        )
        .toArray(),
    );
    expect(recordedEvent).toHaveLength(1);
    expect(recordedEvent[0]!.units).toBe(6 * MiB);

    // Reserve another 5 MiB, then replay the exact same lease_return event -> must NOT double-credit.
    await db1.dbStub.createAssetIntent(org.owner, {
      filename: "keep-me.bin",
      mimeType: "application/octet-stream",
      sizeBytes: 5 * MiB,
    });
    const ev = recordedEvent[0]!;
    const replay = await org.orgStub.ingestUsageBatch([
      {
        eventId: ev.event_id,
        orgId: org.orgId,
        databaseId: ev.database_id,
        principalId: null,
        sessionId: null,
        metric: ev.metric as never,
        units: ev.units,
        ts: ev.ts,
      },
    ]);
    expect(replay.ingested).toBe(0);

    const leasedAfterReplay = await runInDurableObject(
      org.orgStub,
      (_instance, state) =>
        state.storage.sql.exec<{ storage_leased_bytes: number }>("SELECT storage_leased_bytes FROM _org_meta").one()
          .storage_leased_bytes,
    );
    expect(leasedAfterReplay).toBe(5 * MiB);
  });

  it("M-1: accurately returns storage on delete with mixed outbox rows and ignores late flushes for deleted DBs", async () => {
    const org = await setupCustomOrg("purge-mixed-outbox", {
      hardLimit: true,
      storageLimitBytes: 10 * MiB,
    });
    const db1 = await org.createDatabase("db-mixed-1");
    const db2 = await org.createDatabase("db-mixed-2");

    // Upload 500 KiB and flush so OrgDO has storage_used_bytes = 500 KiB.
    const a1 = await db1.dbStub.uploadSmallAsset(org.owner, {
      filename: "a1.bin",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array(500 * KiB),
    });
    await db1.dbStub.flushUsageOutbox();
    // Upload another 700 KiB (leaves +700 KiB unflushed in _usage_outbox).
    await db1.dbStub.uploadSmallAsset(org.owner, {
      filename: "a2.bin",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array(700 * KiB),
    });
    // Simulate a1 being GC'd (deleted from _assets, -500 KiB in _usage_outbox) BEFORE flush runs.
    await runInDurableObject(db1.dbStub, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM _assets WHERE id = ?", a1.assetId);
      state.storage.sql.exec(
        "INSERT INTO _usage_outbox (event_id, principal_id, session_id, metric, units, ts) VALUES (?, NULL, NULL, 'asset.ingress_bytes', ?, ?)",
        createId("event"),
        -(500 * KiB),
        Date.now(),
      );
    });

    // Delete DB1 while _usage_outbox has BOTH +700 KiB and -500 KiB rows.
    await org.orgStub.deleteDatabase({ databaseId: db1.databaseId, confirmDatabaseId: db1.databaseId });

    const afterDelete = await runInDurableObject(org.orgStub, (_instance, state) =>
      state.storage.sql
        .exec<{ storage_used_bytes: number; storage_leased_bytes: number }>(
          "SELECT storage_used_bytes, storage_leased_bytes FROM _org_meta",
        )
        .one(),
    );
    expect(afterDelete).toEqual({ storage_used_bytes: 0, storage_leased_bytes: 0 });

    // A late in-flight usage flush from the deleted DB must be ignored for storage accounting.
    await org.orgStub.ingestUsageBatch([
      {
        eventId: createId("event"),
        orgId: org.orgId,
        databaseId: db1.databaseId,
        principalId: null,
        sessionId: null,
        metric: "asset.ingress_bytes",
        units: 700 * KiB,
        ts: Date.now(),
      },
    ]);
    const afterLateFlush = await runInDurableObject(org.orgStub, (_instance, state) =>
      state.storage.sql
        .exec<{ storage_used_bytes: number; storage_leased_bytes: number }>(
          "SELECT storage_used_bytes, storage_leased_bytes FROM _org_meta",
        )
        .one(),
    );
    expect(afterLateFlush).toEqual({ storage_used_bytes: 0, storage_leased_bytes: 0 });

    // DB2 can use the entire 10 MiB org budget cleanly.
    const full = (await db2.dbStub.createAssetIntent(org.owner, {
      filename: "full-10m.bin",
      mimeType: "application/octet-stream",
      sizeBytes: 10 * MiB,
    })) as AssetIntentResponse;
    expect(full.status).toBe("staging");
  });

  it("M-4: resets stale local storage lease on checkpoint rollback", async () => {
    const org = await setupCustomOrg("checkpoint-reset", {
      hardLimit: true,
      storageLimitBytes: 10 * MiB,
    });
    const { dbStub } = await org.createDatabase("db-checkpoint");

    // Acquire a local storage lease (upload 500 KiB -> 1 MiB leased under 10% cap, 512 KiB left).
    await dbStub.uploadSmallAsset(org.owner, {
      filename: "before-cp.bin",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array(500 * KiB),
    });
    const beforeRemaining = await runInDurableObject(dbStub, (_instance, state) =>
      Number(state.storage.sql.exec<{ v: string }>("SELECT v FROM _meta WHERE k = 'quota_storage_remaining'").one().v),
    );
    expect(beforeRemaining).toBeGreaterThan(0);

    const cp = await dbStub.createCheckpoint(org.owner, "snap-1");
    await dbStub.rollbackToCheckpoint(org.owner, cp.checkpointId);

    const afterRollback = await runInDurableObject(dbStub, (_instance, state) => ({
      remaining: Number(
        state.storage.sql.exec<{ v: string }>("SELECT v FROM _meta WHERE k = 'quota_storage_remaining'").one().v,
      ),
      v2: state.storage.sql.exec<{ v: string }>("SELECT v FROM _meta WHERE k = 'storage_lease_v2'").toArray()[0]?.v ?? null,
    }));
    expect(afterRollback).toEqual({ remaining: 0, v2: "1" });
  });

  it("H2(a): returns unused storage lease on checkpoint rollback and leaves OrgDO at 0 after delete", async () => {
    const org = await setupCustomOrg("rollback-return", {
      hardLimit: true,
      storageLimitBytes: 10 * MiB,
    });
    const { databaseId, dbStub } = await org.createDatabase("db-rollback-return");

    await dbStub.uploadSmallAsset(org.owner, {
      filename: "file.bin",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array(500 * KiB),
    });
    await dbStub.flushUsageOutbox();

    const cp = await dbStub.createCheckpoint(org.owner, "cp-1");
    await dbStub.rollbackToCheckpoint(org.owner, cp.checkpointId);

    const orgAfterRollback = await runInDurableObject(org.orgStub, (_instance, state) =>
      state.storage.sql
        .exec<{ storage_used_bytes: number; storage_leased_bytes: number }>(
          "SELECT storage_used_bytes, storage_leased_bytes FROM _org_meta",
        )
        .one(),
    );
    expect(orgAfterRollback.storage_leased_bytes).toBe(orgAfterRollback.storage_used_bytes);

    await org.orgStub.deleteDatabase({ databaseId, confirmDatabaseId: databaseId });
    const orgAfterDelete = await runInDurableObject(org.orgStub, (_instance, state) =>
      state.storage.sql
        .exec<{ storage_used_bytes: number; storage_leased_bytes: number }>(
          "SELECT storage_used_bytes, storage_leased_bytes FROM _org_meta",
        )
        .one(),
    );
    expect(orgAfterDelete).toEqual({ storage_used_bytes: 0, storage_leased_bytes: 0 });
  });

  it("H2(a): repeated upload -> checkpoint -> rollback cycles on a 50 MiB temporary org do not leak capacity", async () => {
    const tempOrg = await setupCustomOrg("temp-rollback-loop", { temporary: true });
    const tempDb = await tempOrg.createDatabase("temp-rollback-db");
    const peerDb = await tempOrg.createDatabase("temp-peer-db");

    // Peer DB occupies 35 MiB of the 50 MiB temporary org, leaving 15 MiB free.
    // Each upload in tempDb leases a 5 MiB chunk; 4 rollbacks would leak ~19.6 MiB and fail on cycle 4 if leaked.
    await peerDb.dbStub.createAssetIntent(tempOrg.owner, {
      filename: "peer-35m.bin",
      mimeType: "application/octet-stream",
      sizeBytes: 35 * MiB,
    });

    for (let i = 0; i < 4; i++) {
      const uploaded = await tempDb.dbStub.uploadSmallAsset(tempOrg.owner, {
        filename: `iter-${i}.bin`,
        mimeType: "application/octet-stream",
        bytes: new Uint8Array(100 * KiB),
      });
      expect(uploaded.status).toBe("staged_verified");
      const cp = await tempDb.dbStub.createCheckpoint(tempOrg.owner, `snap-${i}`);
      await tempDb.dbStub.rollbackToCheckpoint(tempOrg.owner, cp.checkpointId);
    }

    await tempDb.dbStub.flushUsageOutbox();
    const tempOrgState = await runInDurableObject(tempOrg.orgStub, (_instance, state) =>
      state.storage.sql
        .exec<{ storage_used_bytes: number; storage_leased_bytes: number }>(
          "SELECT storage_used_bytes, storage_leased_bytes FROM _org_meta",
        )
        .one(),
    );
    expect(tempOrgState.storage_used_bytes).toBe(4 * 100 * KiB);
    expect(tempOrgState.storage_leased_bytes).toBe(35 * MiB + 4 * 100 * KiB);

    // Remaining ~14.6 MiB of the 50 MiB temporary org must still be usable.
    const remainingIntent = (await peerDb.dbStub.createAssetIntent(tempOrg.owner, {
      filename: "peer-14m.bin",
      mimeType: "application/octet-stream",
      sizeBytes: 14 * MiB,
    })) as AssetIntentResponse;
    expect(remainingIntent.status).toBe("staging");
  });

  it("H2(b): does not double-return storage lease when PITR rollback resurrects an aborted staging asset", async () => {
    const partBytes = 5 * MiB;
    const org = await setupCustomOrg("pitr-resurrect-staging", {
      hardLimit: true,
      storageLimitBytes: 20 * MiB,
    });
    const db1 = await org.createDatabase("db-pitr-1");
    const db2 = await org.createDatabase("db-pitr-2");

    await runInDurableObject(db1.dbStub, (instance) => {
      (instance as unknown as { objects: { uploadPartBytes: number } }).objects.uploadPartBytes = partBytes;
    });

    // DB2 holds an active 6 MiB lease so OrgDO.storage_leased_bytes does not clamp at 0 on a double-return.
    await db2.dbStub.createAssetIntent(org.owner, {
      filename: "db2-active.bin",
      mimeType: "application/octet-stream",
      sizeBytes: 6 * MiB,
    });

    // DB1 creates a 6 MiB multipart staging intent -> total OrgDO storage_leased_bytes = 12 MiB.
    const victim = (await db1.dbStub.createAssetIntent(org.owner, {
      filename: "victim.bin",
      mimeType: "application/octet-stream",
      sizeBytes: 6 * MiB,
    })) as AssetIntentResponse;
    expect(victim.multipart).toBeDefined();

    // Capture the staging _assets row as a PITR bookmark taken before abort would hold it.
    const capturedRow = await runInDurableObject(db1.dbStub, (_instance, state) =>
      state.storage.sql
        .exec<{
          id: string;
          object_key: string;
          object_key_id: string | null;
          uploaded_at: number | null;
          status: string;
          filename: SqlStorageValue;
          mime_type: string;
          size_bytes: number;
          sha256: string | null;
          ref_count: number;
          expires_at: number | null;
          orphan_since: number | null;
          created_at: number;
        }>("SELECT * FROM _assets WHERE id = ?", victim.assetId)
        .one(),
    );

    // Abort victim upload and flush -> OrgDO.storage_leased_bytes drops from 12 MiB to 6 MiB.
    const abortRes = await SELF.fetch(absolute(victim.multipart!.abort.url), {
      method: victim.multipart!.abort.method,
    });
    expect(abortRes.status).toBe(200);
    await db1.dbStub.flushUsageOutbox();

    const leasedAfterAbort = await runInDurableObject(
      org.orgStub,
      (_instance, state) =>
        state.storage.sql.exec<{ storage_leased_bytes: number }>("SELECT storage_leased_bytes FROM _org_meta").one()
          .storage_leased_bytes,
    );
    expect(leasedAfterAbort).toBe(6 * MiB);

    // Simulate a PITR bookmark restore resurrecting the aborted staging row, then recordRestoredRollback.
    await runInDurableObject(db1.dbStub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO _assets (id, object_key, object_key_id, uploaded_at, status, filename, mime_type, size_bytes, sha256, ref_count, expires_at, orphan_since, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        capturedRow.id,
        capturedRow.object_key,
        capturedRow.object_key_id,
        capturedRow.uploaded_at,
        capturedRow.status,
        capturedRow.filename,
        capturedRow.mime_type,
        capturedRow.size_bytes,
        capturedRow.sha256,
        capturedRow.ref_count,
        capturedRow.expires_at,
        capturedRow.orphan_since,
        capturedRow.created_at,
      );
    });
    await db1.dbStub.recordRestoredRollback(org.owner, {
      restored: true,
      checkpointId: "cp_pitr_sim",
      bookmark: "bm_pitr_sim",
      label: "pitr-sim",
    });

    // Advance past staging expiry, run Asset GC, and flush outbox.
    const gcNow = Math.max(Date.now() + ASSET_STAGING_TTL_MS, capturedRow.expires_at ?? 0) + 60_000;
    const gcRes = await runAssetGc(db1.dbStub, gcNow);
    expect(gcRes.deletedAssets).toBe(1);
    await db1.dbStub.flushUsageOutbox();

    // OrgDO.storage_leased_bytes must still equal DB2's 6 MiB lease (never decremented twice).
    const leasedAfterGc = await runInDurableObject(
      org.orgStub,
      (_instance, state) =>
        state.storage.sql.exec<{ storage_leased_bytes: number }>("SELECT storage_leased_bytes FROM _org_meta").one()
          .storage_leased_bytes,
    );
    expect(leasedAfterGc).toBe(6 * MiB);
  });

  it("M1: fences stale storage reservations across purgeAllData and database re-initialization", async () => {
    const org = await setupCustomOrg("purge-generation-fence", {
      hardLimit: true,
      storageLimitBytes: 10 * MiB,
    });
    const { databaseId, dbStub } = await org.createDatabase("db-m1");

    const outcome = await runInDurableObject(dbStub, async (instance) => {
      const lifecycle = (instance as unknown as {
        stores: { lifecycle: DatabaseLifecycleStore };
      }).stores.lifecycle;

      const reservation = await lifecycle.reserveStorageQuota({ orgId: org.orgId, databaseId }, 512 * KiB);
      expect(reservation.bytes).toBe(512 * KiB);

      // purgeAllData completes and resets `state.purging = false` in its finally block.
      await lifecycle.purgeAllData();

      let errorAfterPurge: unknown = null;
      try {
        reservation.assertActiveSync();
      } catch (err) {
        errorAfterPurge = err;
      }

      // Re-initialize the same DO so `_meta` exists again with 0 storage lease remaining.
      await lifecycle.initialize({
        orgId: org.orgId,
        databaseId,
        name: "recreated-db",
        ownerId: org.ownerId,
      });

      let errorAfterReinit: unknown = null;
      try {
        reservation.assertActiveSync();
      } catch (err) {
        errorAfterReinit = err;
      }

      // Releasing the stale reservation must not credit storage quota to the re-initialized database.
      reservation.release();
      const remainingAfterRelease = lifecycle.remainingStorageBytesSync();

      return {
        codeAfterPurge: (errorAfterPurge as { code?: string } | null)?.code ?? null,
        codeAfterReinit: (errorAfterReinit as { code?: string } | null)?.code ?? null,
        remainingAfterRelease,
      };
    });

    expect(outcome.codeAfterPurge).toBe("VERSION_CONFLICT");
    expect(outcome.codeAfterReinit).toBe("VERSION_CONFLICT");
    expect(outcome.remainingAfterRelease).toBe(0);
  });

  it("M2: awaits in-flight ops leaseRefresh during purgeAllData and includes granted ops in returnedOps", async () => {
    const org = await setupCustomOrg("purge-ops-lease-drain", {
      hardLimit: true,
      storageLimitBytes: 10 * MiB,
      opsLimit: 50_000,
    });
    const { databaseId, dbStub } = await org.createDatabase("db-m2");

    const outcome = await runInDurableObject(dbStub, async (instance, state) => {
      state.storage.sql.exec("UPDATE _meta SET v = '0' WHERE k = 'quota_ops_remaining'");
      const lifecycle = (instance as unknown as {
        stores: { lifecycle: DatabaseLifecycleStore };
      }).stores.lifecycle;
      const lifecycleDeps = (lifecycle as unknown as { deps: DatabaseLifecycleDependencies }).deps;

      let resolveLease!: (lease: QuotaLease) => void;
      let leaseResolved = false;
      let markRequested!: () => void;
      const leaseRequested = new Promise<void>((r) => {
        markRequested = r;
      });
      const deferredLease = new Promise<QuotaLease>((r) => {
        resolveLease = (lease) => {
          leaseResolved = true;
          r(lease);
        };
      });

      const origRequestLease = lifecycleDeps.requestOrgQuotaLease;
      lifecycleDeps.requestOrgQuotaLease = () => {
        markRequested();
        return deferredLease;
      };

      const futureResetsAt = new Date(Date.now() + 86_400_000).toISOString();
      try {
        const ensurePromise = lifecycle
          .ensureQuota({ orgId: org.orgId, databaseId }, 10)
          .catch((err) => err);
        await leaseRequested;

        let purgeSettledBeforeLease = false;
        const purgePromise = lifecycle.purgeAllData().then((res) => {
          if (!leaseResolved) purgeSettledBeforeLease = true;
          return res;
        });

        // A concurrent ensureQuota while purging must be rejected with VERSION_CONFLICT.
        const concurrentEnsurePromise = lifecycle
          .ensureQuota({ orgId: org.orgId, databaseId }, 1)
          .then(() => null)
          .catch((err) => err);

        // Give purgeAllData a chance to finish prematurely if it does not await state.leaseRefresh.
        await new Promise((r) => setTimeout(r, 25));

        resolveLease({
          databaseId,
          grantedOps: 5_000,
          grantedStorageBytes: 0,
          hardLimit: true,
          softCapWarning: false,
          resetsAt: futureResetsAt,
        });

        const [purgeResult, concurrentEnsureErr] = await Promise.all([
          purgePromise,
          concurrentEnsurePromise,
        ]);
        await ensurePromise;
        return {
          purgeSettledBeforeLease,
          returnedOps: purgeResult.returnedOps,
          concurrentEnsureCode: (concurrentEnsureErr as { code?: string } | null)?.code ?? null,
        };
      } finally {
        lifecycleDeps.requestOrgQuotaLease = origRequestLease;
        if (!leaseResolved) {
          resolveLease({
            databaseId,
            grantedOps: 0,
            grantedStorageBytes: 0,
            hardLimit: true,
            softCapWarning: false,
            resetsAt: futureResetsAt,
          });
        }
      }
    });

    expect(outcome.purgeSettledBeforeLease).toBe(false);
    expect(outcome.returnedOps).toBe(5_000);
    expect(outcome.concurrentEnsureCode).toBe("VERSION_CONFLICT");
  });

  it("H-1 (review): scopes asset storage_freed event IDs per database so clones in the same org do not collide on GC", async () => {
    const org = await setupCustomOrg("clone-asset-gc-collision", {
      hardLimit: true,
      storageLimitBytes: 20 * MiB,
    });
    const db1 = await org.createDatabase("db-clone-src");

    const fileSize = 512 * KiB;
    const uploaded = await db1.dbStub.uploadSmallAsset(org.owner, {
      filename: "shared.bin",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array(fileSize),
    });
    const created = (await db1.dbStub.createRecord(org.owner, "docs", {
      file: { $asset: uploaded.assetId },
    })) as { path: string };

    // Clone db1 -> db2 in the same org via provisionDatabase + importCopy (copyAsset reuses uploaded.assetId).
    const importToken = "imp_tok_clone_h1";
    const provisioned = await org.orgStub.provisionDatabase({
      name: "db-clone-dst",
      ownerId: org.owner.uid!,
      importToken,
      copiedFrom: { kind: "clone", databaseId: db1.databaseId },
    });
    const db2Id = provisioned.database.id;
    const db2Stub = env.DATABASE_DO.getByName(doNames.database(org.orgId, db2Id));
    const manifest = await db1.dbStub.exportCloneManifest(org.owner, { databaseId: db2Id, name: "db-clone-dst" });
    await db2Stub.importCopy(org.owner, manifest, importToken);
    await org.orgStub.finishImport(db2Id, importToken);

    await db1.dbStub.flushUsageOutbox();
    await db2Stub.flushUsageOutbox();

    const usedBeforeGc = await runInDurableObject(
      org.orgStub,
      (_instance, state) =>
        state.storage.sql.exec<{ storage_used_bytes: number }>("SELECT storage_used_bytes FROM _org_meta").one()
          .storage_used_bytes,
    );
    expect(usedBeforeGc).toBe(2 * fileSize);

    // Unreference and orphan-GC the same assetId in BOTH db1 and db2.
    for (const stub of [db1.dbStub, db2Stub]) {
      await stub.deleteRecord(org.owner, created.path);
      const gcNow = Date.now() + 31 * 24 * 60 * 60 * 1000;
      const gcRes = await runAssetGc(stub, gcNow);
      expect(gcRes.deletedAssets).toBe(1);
      await stub.flushUsageOutbox();
    }

    const usedAfterGc = await runInDurableObject(
      org.orgStub,
      (_instance, state) =>
        state.storage.sql.exec<{ storage_used_bytes: number }>("SELECT storage_used_bytes FROM _org_meta").one()
          .storage_used_bytes,
    );
    expect(usedAfterGc).toBe(0);
  });

  it("M-2 & M-3 (review): rollback drains >500 outbox rows unconditionally, fences concurrent reserves/ops, and returns pendingReservedBytes", async () => {
    const org = await setupCustomOrg("rollback-full-drain-fence", {
      hardLimit: true,
      storageLimitBytes: 20 * MiB,
    });
    const db = await org.createDatabase("db-drain-fence");
    const cp = await db.dbStub.createCheckpoint(org.owner, "cp-empty");

    // 1. Upload 100 KiB so db holds a 5 MiB lease chunk, then hold a 512 KiB pending reservation
    //    AND insert 505 pending outbox rows (exceeding USAGE_FLUSH_BATCH = 500) before rollback.
    await db.dbStub.uploadSmallAsset(org.owner, {
      filename: "seed.bin",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array(100 * KiB),
    });

    const outcome = await runInDurableObject(db.dbStub, async (instance, state) => {
      const lifecycle = (instance as unknown as {
        stores: { lifecycle: DatabaseLifecycleStore };
      }).stores.lifecycle;

      // Queue 505 op events in _usage_outbox (> USAGE_FLUSH_BATCH = 500).
      state.storage.transactionSync(() => {
        const now = Date.now();
        for (let i = 0; i < 505; i++) {
          state.storage.sql.exec(
            `INSERT INTO _usage_outbox (event_id, principal_id, session_id, metric, units, ts)
             VALUES (?, NULL, NULL, 'op.read', 1, ?)`,
            `ev_bulk_${i}`,
            now,
          );
        }
      });

      // Hold an active in-flight reservation (512 KiB) across rollback.
      const pending = await lifecycle.reserveStorageQuota(
        { orgId: org.orgId, databaseId: db.databaseId },
        512 * KiB,
      );

      // Run rollback via the DO method (snapshot fallback in local workerd).
      await (instance as unknown as {
        rollbackToCheckpoint(auth: AuthContext, checkpointId: string): Promise<unknown>;
      }).rollbackToCheckpoint(org.owner, cp.checkpointId);

      // Pending reservation must be invalidated by rollback's generation bump and must not credit back on release().
      let assertCode: string | null = null;
      try {
        pending.assertActiveSync();
      } catch (err) {
        assertCode = (err as { code?: string }).code ?? null;
      }
      pending.release();

      const outboxRemaining = Number(
        state.storage.sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM _usage_outbox").one().cnt,
      );
      const localRemaining = lifecycle.remainingStorageBytesSync();
      return { assertCode, outboxRemaining, localRemaining };
    });

    expect(outcome.assertCode).toBe("VERSION_CONFLICT");
    expect(outcome.outboxRemaining).toBe(0);
    expect(outcome.localRemaining).toBe(0);

    const orgState = await runInDurableObject(org.orgStub, (_instance, state) =>
      state.storage.sql
        .exec<{ storage_used_bytes: number; storage_leased_bytes: number }>(
          "SELECT storage_used_bytes, storage_leased_bytes FROM _org_meta",
        )
        .one(),
    );
    // Both unused local lease AND the 512 KiB pending reservation must be returned to OrgDO!
    expect(orgState.storage_used_bytes).toBe(100 * KiB);
    expect(orgState.storage_leased_bytes).toBe(100 * KiB);
  });
});
