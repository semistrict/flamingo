import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { RESTORE_WINDOW_DAYS, RESTORE_WINDOW_MS, type AuthContext, type RecordEnvelope } from "@flamingo/protocol";
import { mintSandboxToken } from "../src/sites/sandbox-token.ts";
import { ORIGIN, rejection, setupOrg, useFakeAws, type DbStub } from "./encryption-helpers.ts";

/**
 * A file's life after its upload: kept while records reference it, and for the whole restore window
 * after the last one stops (a rollback restores records, not object storage), then collected.
 */

useFakeAws();

type Org = Awaited<ReturnType<typeof setupOrg>>;

const absolute = (url: string) => (url.startsWith("/") ? `${ORIGIN}${url}` : url);

async function proxyUpload(org: Org, databaseId: string, filename: string, mimeType: string, body: string) {
  const res = await SELF.fetch(`${ORIGIN}/v1/orgs/${org.orgId}/dbs/${databaseId}/assets/upload?filename=${filename}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${org.accessToken}`, "Content-Type": mimeType },
    body,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { assetId: string }).assetId;
}

function runAssetGc(dbStub: DbStub, now: number) {
  return runInDurableObject(dbStub, (instance) =>
    (instance as unknown as { runAssetGc(now: number): Promise<{ deletedAssets: number }> }).runAssetGc(now),
  );
}

function assetRow(dbStub: DbStub, assetId: string) {
  return runInDurableObject(
    dbStub,
    (_i, state) =>
      state.storage.sql
        .exec<{ object_key: string; status: string; orphan_since: number | null }>(
          "SELECT object_key, status, orphan_since FROM _assets WHERE id = ?",
          assetId,
        )
        .toArray()[0] ?? null,
  );
}

async function downloadUrl(dbStub: DbStub, owner: AuthContext, path: string, field = "file") {
  const rec = (await dbStub.getRecord(owner, path)) as unknown as RecordEnvelope;
  return absolute((rec.data[field] as { url: string }).url);
}

async function envelope(res: Response) {
  const text = await res.text();
  return { status: res.status, error: (JSON.parse(text) as { error: { code: string; message: string; hint?: string } }).error };
}

describe("files and the restore window", () => {
  it(`keeps an orphaned file, row and object, for the ${RESTORE_WINDOW_DAYS}-day restore window`, async () => {
    const org = await setupOrg("retention");
    const { databaseId, dbStub } = await org.createDatabase("retention");
    const assetId = await proxyUpload(org, databaseId, "a.txt", "text/plain", "kept for rollbacks");
    await dbStub.createRecord(org.owner, "files", { file: { $asset: assetId } }, { id: "a" });
    await dbStub.deleteRecord(org.owner, "files/a");
    const orphaned = (await assetRow(dbStub, assetId))!;
    expect(orphaned.status).toBe("orphan");
    const since = orphaned.orphan_since!;

    // A day short of the window: still there, so a rollback to a checkpoint from when the record
    // referenced it finds it (here: a record referencing it again, as a restored one would).
    expect(await runAssetGc(dbStub, since + RESTORE_WINDOW_MS - 24 * 60 * 60_000)).toEqual({ deletedAssets: 0 });
    expect(await env.ASSETS_BUCKET.head(orphaned.object_key)).not.toBeNull();
    await dbStub.createRecord(org.owner, "files", { file: { $asset: assetId } }, { id: "restored" });
    expect((await assetRow(dbStub, assetId))?.status).toBe("committed");
    expect(await (await SELF.fetch(await downloadUrl(dbStub, org.owner, "files/restored"))).text()).toBe("kept for rollbacks");

    // Referenced, it is never collected; orphaned again, its window starts over.
    expect(await runAssetGc(dbStub, since + 2 * RESTORE_WINDOW_MS)).toEqual({ deletedAssets: 0 });
    await dbStub.deleteRecord(org.owner, "files/restored");
    const again = (await assetRow(dbStub, assetId))!.orphan_since!;
    expect(await runAssetGc(dbStub, again + RESTORE_WINDOW_MS - 1)).toEqual({ deletedAssets: 0 });
    expect(await runAssetGc(dbStub, again + RESTORE_WINDOW_MS)).toEqual({ deletedAssets: 1 });
    expect(await assetRow(dbStub, assetId)).toBeNull();
    expect(await env.ASSETS_BUCKET.head(orphaned.object_key)).toBeNull();
  });

  it(`refuses to roll back to a checkpoint older than ${RESTORE_WINDOW_DAYS} days`, async () => {
    const org = await setupOrg("expired-checkpoint");
    const { dbStub } = await org.createDatabase("expired");
    const recent = await dbStub.createCheckpoint(org.owner, "recent");
    const old = await dbStub.createCheckpoint(org.owner, "old");
    await runInDurableObject(dbStub, (_i, state) => {
      const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
      state.storage.sql.exec("UPDATE _checkpoints SET created_at = ? WHERE checkpoint_id = ?", at(RESTORE_WINDOW_MS + 60_000), old.checkpointId);
      state.storage.sql.exec("UPDATE _checkpoints SET created_at = ? WHERE checkpoint_id = ?", at(RESTORE_WINDOW_MS - 60_000), recent.checkpointId);
    });
    expect(await rejection(dbStub.rollbackToCheckpoint(org.owner, old.checkpointId))).toMatchObject({
      code: "INVALID_QUERY",
      details: { checkpointId: old.checkpointId, restoreWindowDays: RESTORE_WINDOW_DAYS, reason: "checkpoint_expired" },
    });
    await expect(dbStub.rollbackToCheckpoint(org.owner, recent.checkpointId)).resolves.toMatchObject({ restored: true });
  });

  it("answers NOT_FOUND, never an internal error, for a restored reference whose object is really gone", async () => {
    const org = await setupOrg("gone");
    const { databaseId, dbStub } = await org.createDatabase("gone");
    const fileId = await proxyUpload(org, databaseId, "notes.txt", "text/plain", "notes");
    const pageId = await proxyUpload(org, databaseId, "index.html", "text/html", "<!doctype html><title>t</title><p>hi</p>");
    await dbStub.createRecord(org.owner, "files", { file: { $asset: fileId } }, { id: "f" });
    await dbStub.createRecord(org.owner, "flamingo:pages", { route: "/", asset: { $asset: pageId } }, { id: "home" });
    const url = await downloadUrl(dbStub, org.owner, "files/f");
    await env.ASSETS_BUCKET.delete((await assetRow(dbStub, fileId))!.object_key);
    await env.ASSETS_BUCKET.delete((await assetRow(dbStub, pageId))!.object_key);

    for (const init of [{}, { method: "HEAD" }, { headers: { Range: "bytes=0-1" } }]) {
      const res = await SELF.fetch(url, init);
      expect(res.status).toBe(404);
      if (init.method !== "HEAD") expect((await envelope(res)).error).toMatchObject({ code: "NOT_FOUND" });
    }
    expect(await rejection(dbStub.readRecordAssetText(org.owner, { path: "files/f", field: "file" }))).toMatchObject({ code: "NOT_FOUND" });
    const token = await mintSandboxToken(env, org.owner, databaseId);
    expect(await envelope(await SELF.fetch(`${ORIGIN}/sandbox/${token}/`))).toEqual({
      status: 404,
      error: expect.objectContaining({ code: "NOT_FOUND", hint: expect.stringContaining("Publish the page again") }),
    });
  });
});
