import { runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  RESTORE_WINDOW_MS,
  type AssetIntentResponse,
  type AuthContext,
} from "@flamingo/protocol";
import { ASSET_STAGING_TTL_MS } from "../src/dos/assets/types.ts";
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
});
