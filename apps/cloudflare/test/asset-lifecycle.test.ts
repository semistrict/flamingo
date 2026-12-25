import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "./env.ts";
import { applyTestRulesDo } from "./git-site-helper.ts";
import { describe, expect, it } from "vitest";
import {
  AssetIntentRequestSchema,
  RESTORE_WINDOW_DAYS,
  RESTORE_WINDOW_MS,
  type AssetIntentResponse,
  type AuthContext,
  type EditRecordAssetResult,
  type ExpandedAsset,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { DEFAULT_RULES_SOURCE, sha256Hex } from "@flamingo/core";
import { mintSandboxToken } from "../src/sites/sandbox-token.ts";
import { ORIGIN, rejection, restartFromStorage, setupOrg, type DbStub } from "./encryption-helpers.ts";
import { deployTestSiteDo } from "./git-site-helper.ts";

/**
 * A file's life after its upload: kept while records reference it, and for the whole restore window
 * after the last one stops (a rollback restores records, not object storage), then collected.
 */


type Org = Awaited<ReturnType<typeof setupOrg>>;

const absolute = (url: string) => (url.startsWith("/") ? `${ORIGIN}${url}` : url);

async function proxyUpload(org: Org, databaseId: string, filename: string, mimeType: string, body: string) {
  const res = await SELF.fetch(`${ORIGIN}/v1/orgs/${org.orgId}/sites/${databaseId}/assets/upload?filename=${filename}`, {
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
        .exec<{ object_key: string; status: string; ref_count: number; orphan_since: number | null }>(
          "SELECT object_key, status, ref_count, orphan_since FROM _assets WHERE id = ?",
          assetId,
        )
        .toArray()[0] ?? null,
  );
}

async function downloadUrl(dbStub: DbStub, owner: AuthContext, path: string, field = "file") {
  const rec = (await dbStub.getRecord(owner, path)) as unknown as RecordEnvelope;
  return absolute((rec.data[field] as { url: string }).url);
}

async function expanded(dbStub: DbStub, owner: AuthContext, path: string, field = "file") {
  const rec = (await dbStub.getRecord(owner, path)) as unknown as RecordEnvelope;
  return rec.data[field] as ExpandedAsset;
}

/** An upload intent (a client declaring a hash, as earlier clients did), then its single Worker-signed PUT. */
async function intentUpload(dbStub: DbStub, owner: AuthContext, body: Uint8Array<ArrayBuffer>, declaredSha256?: string) {
  const request = { filename: "f.bin", mimeType: "application/octet-stream", sizeBytes: body.byteLength, ...(declaredSha256 ? { sha256: declaredSha256 } : {}) };
  const intent = (await dbStub.createAssetIntent(owner, request)) as AssetIntentResponse;
  expect(intent).toMatchObject({ status: "staging", uploadUrl: expect.stringContaining("/v1/assets/put/") });
  const put = await SELF.fetch(absolute(intent.uploadUrl!), { method: "PUT", headers: intent.uploadHeaders, body });
  expect(put.status).toBe(200);
  return intent.assetId;
}

const bytesOf = (text: string) => new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>;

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

  it("counts each file's references again when a rollback restores documents from a snapshot", async () => {
    const org = await setupOrg("recount");
    const { databaseId, dbStub } = await org.createDatabase("recount");
    const earlier = await proxyUpload(org, databaseId, "earlier.txt", "text/plain", "referenced at the checkpoint");
    await dbStub.createRecord(org.owner, "files", { file: { $asset: earlier } }, { id: "a" });
    await dbStub.createRecord(org.owner, "files", { file: { $asset: earlier } }, { id: "b" });
    const checkpoint = await dbStub.createCheckpoint(org.owner, "both reference it");
    await dbStub.deleteRecord(org.owner, "files/a");
    await dbStub.deleteRecord(org.owner, "files/b");
    const later = await proxyUpload(org, databaseId, "later.txt", "text/plain", "referenced only afterwards");
    await dbStub.createRecord(org.owner, "files", { file: { $asset: later } }, { id: "c" });
    expect((await assetRow(dbStub, earlier))?.status).toBe("orphan");

    const before = Date.now();
    await expect(dbStub.rollbackToCheckpoint(org.owner, checkpoint.checkpointId)).resolves.toMatchObject({ restored: true });

    // The record referencing the later file is gone: its restore window starts now.
    const orphaned = (await assetRow(dbStub, later))!;
    expect(orphaned.status).toBe("orphan");
    expect(orphaned.orphan_since).toBeGreaterThanOrEqual(before);
    // The restored records reference the earlier file again: it is never collected (only the
    // later one is), and one record going leaves the other's reference.
    expect(await assetRow(dbStub, earlier)).toMatchObject({ status: "committed", orphan_since: null });
    expect(await runAssetGc(dbStub, Date.now() + 2 * RESTORE_WINDOW_MS)).toEqual({ deletedAssets: 1 });
    await dbStub.deleteRecord(org.owner, "files/a");
    expect((await assetRow(dbStub, earlier))?.status).toBe("committed");
    expect(await (await SELF.fetch(await downloadUrl(dbStub, org.owner, "files/b"))).text()).toBe("referenced at the checkpoint");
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
    await dbStub.createRecord(org.owner, "files", { file: { $asset: fileId } }, { id: "f" });
    await deployTestSiteDo(dbStub, org.owner, {
      "index.html": `<!doctype html><title>t</title><p>${"x".repeat(70_000)}</p>`,
    });
    const url = await downloadUrl(dbStub, org.owner, "files/f");
    await env.ASSETS_BUCKET.delete((await assetRow(dbStub, fileId))!.object_key);
    const buildKeys = await runInDurableObject(dbStub, (_instance, state) =>
      state.storage.sql
        .exec<{ object_key: string }>("SELECT object_key FROM _site_build_contents WHERE object_key IS NOT NULL")
        .toArray()
        .map((r) => r.object_key),
    );
    expect(buildKeys.length).toBeGreaterThan(0);
    for (const key of buildKeys) await env.ASSETS_BUCKET.delete(key);

    for (const init of [{}, { method: "HEAD" }, { headers: { Range: "bytes=0-1" } }]) {
      const res = await SELF.fetch(url, init);
      expect(res.status).toBe(404);
      if (init.method !== "HEAD") expect((await envelope(res)).error).toMatchObject({ code: "NOT_FOUND" });
    }
    expect(await rejection(dbStub.readRecordAssetText(org.owner, { path: "files/f", field: "file" }))).toMatchObject({ code: "NOT_FOUND" });
    const token = await mintSandboxToken(env, org.owner, databaseId);
    expect(await envelope(await SELF.fetch(`${ORIGIN}/sandbox/${token}/`))).toEqual({
      status: 404,
      error: expect.objectContaining({ code: "NOT_FOUND", hint: expect.stringContaining("flamingo deploy") }),
    });
  });
});

describe("every upload stores its own object", () => {
  it("never points an upload at another file, whatever hash its intent declares, and returns only hashes it computed", async () => {
    const org = await setupOrg("no-dedup");
    const { dbStub } = await org.createDatabase("no-dedup");
    const honest = bytesOf("the well-known file, honestly uploaded");
    const first = await intentUpload(dbStub, org.owner, honest);
    await dbStub.createRecord(org.owner, "files", { file: { $asset: first } }, { id: "first" });

    // Another intent declaring the committed file's hash gets a new file of its own, and its
    // other bytes never stand in for the first file (nor the first file's for it).
    const forged = bytesOf("other bytes, declared as the well-known file");
    const second = await intentUpload(dbStub, org.owner, forged, await sha256Hex(honest));
    expect(second).not.toBe(first);
    await dbStub.createRecord(org.owner, "files", { file: { $asset: second } }, { id: "second" });
    expect(await (await SELF.fetch(await downloadUrl(dbStub, org.owner, "files/first"))).text()).toBe("the well-known file, honestly uploaded");
    expect(await (await SELF.fetch(await downloadUrl(dbStub, org.owner, "files/second"))).text()).toBe("other bytes, declared as the well-known file");

    // The hashes returned are the ones the Worker computed as the bytes passed through, never a declared one.
    expect((await expanded(dbStub, org.owner, "files/first")).sha256).toBe(await sha256Hex(honest));
    expect((await expanded(dbStub, org.owner, "files/second")).sha256).toBe(await sha256Hex(forged));
    // The wire schema no longer takes a declared hash at all.
    expect(AssetIntentRequestSchema.parse({ filename: "f", mimeType: "text/plain", sizeBytes: 1, sha256: "a".repeat(64) })).not.toHaveProperty("sha256");
  });

  it("stores an edit that yields an existing file's text as a new file", async () => {
    const org = await setupOrg("edit-no-dedup");
    const { databaseId, dbStub } = await org.createDatabase("edit-no-dedup");
    const kept = await proxyUpload(org, databaseId, "a.txt", "text/plain", "hello world");
    const edited = await proxyUpload(org, databaseId, "b.txt", "text/plain", "hello there");
    await dbStub.createRecord(org.owner, "files", { file: { $asset: kept } }, { id: "kept" });
    await dbStub.createRecord(org.owner, "files", { file: { $asset: edited } }, { id: "edited" });
    const result = (await dbStub.editRecordAsset(org.owner, {
      path: "files/edited",
      field: "file",
      edits: [{ target: "there", replacement: "world" }],
    })) as unknown as EditRecordAssetResult;
    expect(result.assetId).not.toBe(kept);
    expect(result).not.toHaveProperty("deduplicated");
    expect((await expanded(dbStub, org.owner, "files/edited")).sha256).toBe(await sha256Hex("hello world"));
  });

  it("forgets the hashes earlier versions stored (a declared one cannot be told apart), once", async () => {
    const org = await setupOrg("forget-hashes");
    const { databaseId, dbStub } = await org.createDatabase("forget-hashes");
    const assetId = await proxyUpload(org, databaseId, "a.txt", "text/plain", "computed");
    await dbStub.createRecord(org.owner, "files", { file: { $asset: assetId } }, { id: "a" });
    const state = () =>
      runInDurableObject(dbStub, (_i, s) => ({
        sha256: s.storage.sql.exec<{ sha256: string | null }>("SELECT sha256 FROM _assets WHERE id = ?", assetId).one().sha256,
        index: s.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'idx_assets_sha'").toArray().length,
      }));
    expect(await state()).toEqual({ sha256: await sha256Hex("computed"), index: 0 });

    // A database as an earlier version left it: a declared hash, the index de-duplication used.
    await restartFromStorage(dbStub, (sql) => {
      sql.exec("UPDATE _assets SET sha256 = ? WHERE id = ?", "d".repeat(64), assetId);
      sql.exec("CREATE INDEX idx_assets_sha ON _assets (sha256, status)");
      sql.exec("DELETE FROM _meta WHERE k = 'asset_sha256_computed_only'");
    });
    expect(await state()).toEqual({ sha256: null, index: 0 });
    expect((await expanded(dbStub, org.owner, "files/a")).sha256).toBeNull();

    // Done once: hashes computed from then on stay.
    await restartFromStorage(dbStub, (sql) => {
      sql.exec("UPDATE _assets SET sha256 = ? WHERE id = ?", "c".repeat(64), assetId);
    });
    expect((await state()).sha256).toBe("c".repeat(64));
  });
});

describe("asset GC claims what it deletes", () => {
  /** An orphan whose retention has passed, and GC running with `during` called at its first storage delete. */
  async function racingGc(label: string, opts: { somethingQueued: boolean }) {
    const org = await setupOrg(label);
    const { databaseId, dbStub } = await org.createDatabase(label);
    const assetId = await proxyUpload(org, databaseId, "a.txt", "text/plain", "still wanted");
    await dbStub.createRecord(org.owner, "files", { file: { $asset: assetId } }, { id: "a" });
    await dbStub.deleteRecord(org.owner, "files/a");
    const row = (await assetRow(dbStub, assetId))!;
    const now = row.orphan_since! + RESTORE_WINDOW_MS + 60_000;
    // An object whose queued deletion is due: GC then deletes from storage before anything else.
    if (opts.somethingQueued) {
      await runInDurableObject(dbStub, (_i, state) => {
        state.storage.sql.exec("INSERT INTO _object_deletes (object_key, delete_after) VALUES (?, ?)", `orgs/${org.orgId}/sites/${databaseId}/assets/ast_leftover`, 0);
      });
    }
    let referenced: unknown = null;
    const result = await runInDurableObject(dbStub, async (instance) => {
      const db = instance as unknown as {
        runAssetGc(now: number): Promise<{ deletedAssets: number }>;
        createRecord(auth: AuthContext, collection: string, data: Record<string, unknown>, opts: { id: string }): Promise<unknown>;
      };
      const proto = Object.getPrototypeOf(env.ASSETS_BUCKET) as R2Bucket;
      const del = proto.delete;
      let raced = false;
      proto.delete = async function (this: R2Bucket, keys: string | string[]) {
        if (!raced) {
          raced = true;
          // A record references the file while GC waits on storage.
          const write = db.createRecord(org.owner, "files", { file: { $asset: assetId } }, { id: "again" });
          referenced = await write.then(() => "created", () => rejection(write));
        }
        return del.call(this, keys);
      };
      try {
        return await db.runAssetGc(now);
      } finally {
        proto.delete = del;
      }
    });
    return { org, dbStub, assetId, objectKey: row.object_key, result, referenced };
  }

  it("keeps a file a record references while GC waits on storage, with its bytes", async () => {
    const { org, dbStub, assetId, objectKey, result, referenced } = await racingGc("gc-race-kept", { somethingQueued: true });
    expect(referenced).toBe("created");
    expect(result).toEqual({ deletedAssets: 0 });
    expect((await assetRow(dbStub, assetId))?.status).toBe("committed");
    expect(await env.ASSETS_BUCKET.head(objectKey)).not.toBeNull();
    expect(await (await SELF.fetch(await downloadUrl(dbStub, org.owner, "files/again"))).text()).toBe("still wanted");
  });

  it("refuses a record referencing a file GC has claimed, so no record names a deleted file", async () => {
    const { org, dbStub, assetId, objectKey, result, referenced } = await racingGc("gc-race-claimed", { somethingQueued: false });
    expect(referenced).toMatchObject({ code: "ASSET_NOT_UPLOADED" });
    expect(result).toEqual({ deletedAssets: 1 });
    expect(await dbStub.getRecord(org.owner, "files/again")).toBeNull();
    expect(await assetRow(dbStub, assetId)).toBeNull();
    expect(await env.ASSETS_BUCKET.head(objectKey)).toBeNull();
  });
});

describe("batch cascade/nullify delete with subsequent operation on affected record", () => {
  it("rejects cascade delete followed by stale update without double-decrementing asset refs or writing ghost index/ref rows", async () => {
    const org = await setupOrg("batch-cascade-update");
    const { databaseId, dbStub } = await org.createDatabase("batch-cascade-update");
    await applyTestRulesDo(dbStub, org.owner, {
      rules: DEFAULT_RULES_SOURCE,
      indexedFields: [{ match: "y/{id}", fields: ["tag"] }],
    });

    const assetA = await proxyUpload(org, databaseId, "victim.txt", "text/plain", "victim data");
    await dbStub.createRecord(org.owner, "z", { file: { $asset: assetA } }, { id: "1" });
    expect(await assetRow(dbStub, assetA)).toMatchObject({ status: "committed", ref_count: 1 });

    await dbStub.createRecord(org.owner, "x", { title: "parent" }, { id: "1" });
    await dbStub.createRecord(
      org.owner,
      "y",
      { link: { $ref: "x/1", $onDelete: "cascade" }, file: { $asset: assetA }, tag: "orig" },
      { id: "1" },
    );
    expect(await assetRow(dbStub, assetA)).toMatchObject({ status: "committed", ref_count: 2 });

    const seqBefore = await runInDurableObject(
      dbStub,
      (_i, state) =>
        state.storage.sql.exec<{ max_seq: number | null }>("SELECT MAX(seq) AS max_seq FROM _change_log").one().max_seq,
    );

    expect(
      await rejection(
        dbStub.batch(org.owner, [
          { op: "delete", path: "x/1" },
          { op: "update", path: "y/1", data: { link: null, file: null, tag: "ghost" } },
        ]),
      ),
    ).toMatchObject({
      code: "VERSION_CONFLICT",
      details: { path: "y/1", expectedVersion: 1, actualVersion: null },
      hint: expect.stringContaining("$onDelete"),
    });

    // Whole transaction rolled back: asset A stays committed with ref_count = 2 and survives GC.
    expect(await assetRow(dbStub, assetA)).toMatchObject({ status: "committed", ref_count: 2, orphan_since: null });
    expect(await runAssetGc(dbStub, Date.now() + 2 * RESTORE_WINDOW_MS)).toEqual({ deletedAssets: 0 });
    expect(await (await SELF.fetch(await downloadUrl(dbStub, org.owner, "z/1"))).text()).toBe("victim data");

    // Both x/1 and y/1 remain intact at version 1.
    expect(await dbStub.getRecord(org.owner, "x/1")).toMatchObject({ path: "x/1", version: 1 });
    expect(await dbStub.getRecord(org.owner, "y/1")).toMatchObject({
      path: "y/1",
      version: 1,
      data: expect.objectContaining({ tag: "orig", link: { $ref: "x/1", $onDelete: "cascade" } }),
    });

    // No ghost _index_entries, _refs, or _change_log entries were written for y/1.
    const sqlState = await runInDurableObject(dbStub, (_i, state) => ({
      indexTags: state.storage.sql
        .exec<{ val_text: string }>("SELECT val_text FROM _index_entries WHERE record_path = 'y/1' AND field = 'tag'")
        .toArray()
        .map((r) => r.val_text),
      refs: state.storage.sql
        .exec<{ from_path: string; to_path: string; on_delete: string }>(
          "SELECT from_path, to_path, on_delete FROM _refs WHERE from_path = 'y/1'",
        )
        .toArray(),
      ghostIndexRows: state.storage.sql
        .exec<{ cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM _index_entries WHERE record_path NOT IN (SELECT path FROM _records)",
        )
        .one().cnt,
      ghostRefRows: state.storage.sql
        .exec<{ cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM _refs WHERE from_path NOT IN (SELECT path FROM _records)",
        )
        .one().cnt,
      maxSeq: state.storage.sql
        .exec<{ max_seq: number | null }>("SELECT MAX(seq) AS max_seq FROM _change_log")
        .one().max_seq,
    }));
    expect(sqlState.indexTags).toEqual(["orig"]);
    expect(sqlState.refs).toEqual([{ from_path: "y/1", to_path: "x/1", on_delete: "cascade" }]);
    expect(sqlState.ghostIndexRows).toBe(0);
    expect(sqlState.ghostRefRows).toBe(0);
    expect(sqlState.maxSeq).toBe(seqBefore);
  });

  it("rejects cascade delete followed by update adding an asset with zero ref_count leak", async () => {
    const org = await setupOrg("batch-cascade-add-asset");
    const { databaseId, dbStub } = await org.createDatabase("batch-cascade-add-asset");

    const assetA = await proxyUpload(org, databaseId, "a.txt", "text/plain", "asset a");
    const assetB = await proxyUpload(org, databaseId, "b.txt", "text/plain", "asset b");
    await dbStub.createRecord(org.owner, "z", { file: { $asset: assetA } }, { id: "1" });
    await dbStub.createRecord(org.owner, "x", { title: "parent" }, { id: "1" });
    await dbStub.createRecord(
      org.owner,
      "y",
      { link: { $ref: "x/1", $onDelete: "cascade" }, file: { $asset: assetA } },
      { id: "1" },
    );
    expect(await assetRow(dbStub, assetA)).toMatchObject({ status: "committed", ref_count: 2 });
    expect(await assetRow(dbStub, assetB)).toMatchObject({ status: "staged_verified", ref_count: 0 });

    expect(
      await rejection(
        dbStub.batch(org.owner, [
          { op: "delete", path: "x/1" },
          { op: "update", path: "y/1", data: { link: null, extra: { $asset: assetB } } },
        ]),
      ),
    ).toMatchObject({ code: "VERSION_CONFLICT" });

    expect(await assetRow(dbStub, assetA)).toMatchObject({ status: "committed", ref_count: 2 });
    expect(await assetRow(dbStub, assetB)).toMatchObject({ status: "staged_verified", ref_count: 0 });
    expect(await dbStub.getRecord(org.owner, "x/1")).toMatchObject({ path: "x/1", version: 1 });
    expect(await dbStub.getRecord(org.owner, "y/1")).toMatchObject({ path: "y/1", version: 1 });
  });

  it("rejects nullify delete followed by stale update so dangling refs are not silently rewritten", async () => {
    const org = await setupOrg("batch-nullify-update");
    const { dbStub } = await org.createDatabase("batch-nullify-update");

    await dbStub.createRecord(org.owner, "x", { title: "parent" }, { id: "1" });
    await dbStub.createRecord(
      org.owner,
      "y",
      { link: { $ref: "x/1", $onDelete: "nullify" }, title: "before" },
      { id: "1" },
    );

    expect(
      await rejection(
        dbStub.batch(org.owner, [
          { op: "delete", path: "x/1" },
          { op: "update", path: "y/1", data: { title: "after" } },
        ]),
      ),
    ).toMatchObject({
      code: "VERSION_CONFLICT",
      details: { path: "y/1", expectedVersion: 1, actualVersion: 2 },
      hint: expect.stringContaining("$onDelete"),
    });

    expect(await dbStub.getRecord(org.owner, "x/1")).toMatchObject({ path: "x/1", version: 1 });
    expect(await dbStub.getRecord(org.owner, "y/1")).toMatchObject({
      path: "y/1",
      version: 1,
      data: { link: { $ref: "x/1", $onDelete: "nullify" }, title: "before" },
    });
  });

  it("rejects cascade or nullify delete followed by explicit delete of the affected record with no double asset decrement", async () => {
    const org = await setupOrg("batch-cascade-explicit-delete");
    const { databaseId, dbStub } = await org.createDatabase("batch-cascade-explicit-delete");

    const assetA = await proxyUpload(org, databaseId, "shared.txt", "text/plain", "shared");
    await dbStub.createRecord(org.owner, "z", { file: { $asset: assetA } }, { id: "1" });
    await dbStub.createRecord(org.owner, "x", { title: "parent-cascade" }, { id: "1" });
    await dbStub.createRecord(
      org.owner,
      "y",
      { link: { $ref: "x/1", $onDelete: "cascade" }, file: { $asset: assetA } },
      { id: "1" },
    );
    expect(await assetRow(dbStub, assetA)).toMatchObject({ status: "committed", ref_count: 2 });

    expect(
      await rejection(
        dbStub.batch(org.owner, [
          { op: "delete", path: "x/1" },
          { op: "delete", path: "y/1" },
        ]),
      ),
    ).toMatchObject({
      code: "VERSION_CONFLICT",
      details: { path: "y/1", expectedVersion: 1, actualVersion: null },
      hint: expect.stringContaining("$onDelete"),
    });

    expect(await assetRow(dbStub, assetA)).toMatchObject({ status: "committed", ref_count: 2, orphan_since: null });
    expect(await dbStub.getRecord(org.owner, "x/1")).toMatchObject({ path: "x/1", version: 1 });
    expect(await dbStub.getRecord(org.owner, "y/1")).toMatchObject({ path: "y/1", version: 1 });

    // Also verify nullify delete + explicit delete rejects with VERSION_CONFLICT against stale staged.before.
    await dbStub.createRecord(org.owner, "x", { title: "parent-nullify" }, { id: "2" });
    await dbStub.createRecord(
      org.owner,
      "y",
      { link: { $ref: "x/2", $onDelete: "nullify" }, file: { $asset: assetA } },
      { id: "2" },
    );
    expect(await assetRow(dbStub, assetA)).toMatchObject({ status: "committed", ref_count: 3 });

    expect(
      await rejection(
        dbStub.batch(org.owner, [
          { op: "delete", path: "x/2" },
          { op: "delete", path: "y/2" },
        ]),
      ),
    ).toMatchObject({
      code: "VERSION_CONFLICT",
      details: { path: "y/2", expectedVersion: 1, actualVersion: 2 },
      hint: expect.stringContaining("$onDelete"),
    });

    expect(await assetRow(dbStub, assetA)).toMatchObject({ status: "committed", ref_count: 3, orphan_since: null });
    expect(await dbStub.getRecord(org.owner, "x/2")).toMatchObject({ path: "x/2", version: 1 });
    expect(await dbStub.getRecord(org.owner, "y/2")).toMatchObject({ path: "y/2", version: 1 });
  });
});

