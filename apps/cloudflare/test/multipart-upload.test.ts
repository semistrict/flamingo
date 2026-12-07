import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { doNames, MAX_ASSET_BYTES, type AssetIntentResponse, type AuthContext, type RecordEnvelope } from "@flamingo/protocol";
import { KEY_REVALIDATE_MS } from "../src/dos/database-keyring.ts";
import { sealJson } from "../src/sealed.ts";
import { fakeAws } from "./fake-aws.ts";
import { fakeSsec, useFakeSsec } from "./fake-r2-ssec.ts";
import {
  advanceKeyringClock,
  drainAlarms,
  dueTasks,
  runAlarm,
  encryptingOrg,
  ORIGIN,
  rejection,
  setupOrg,
  turnOnCustomerKey,
  useFakeAws,
  type DbStub,
} from "./encryption-helpers.ts";

/**
 * Multipart uploads through the Worker: a file larger than one part, in a database whose uploads go
 * through the Worker (one that encrypts its data, or any database here: the tests configure no
 * presigning credentials), is uploaded in parts.
 *
 * Parts are 5 MiB here (the storage's minimum part size) instead of 32 MiB, set on each database
 * object ({@link useSmallParts}). The local R2 simulator ignores customer keys, so `useFakeSsec`
 * enforces them (see fake-r2-ssec.ts) and records each multipart upload's fate.
 */

useFakeAws();
useFakeSsec();

const PART = 5 * 1024 * 1024;
const CANARY = "pangolin-canary-73Hx";

type Org = Awaited<ReturnType<typeof setupOrg>>;

/** A file of three parts (two full ones and a short last one), with a canary in every part. */
function threePartFile(seed = 1): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(2 * PART + 4321);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + seed * 7) % 251;
  const canary = new TextEncoder().encode(CANARY);
  for (const at of [10, PART + 10, 2 * PART + 10]) bytes.set(canary, at);
  return bytes;
}

/** The bytes' SHA-256 (hex): compares large files quickly, and reads well when they differ. */
async function digest(data: Uint8Array<ArrayBuffer> | ArrayBuffer | Response): Promise<string> {
  const bytes = data instanceof Response ? await data.arrayBuffer() : data;
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const absolute = (url: string) => (url.startsWith("/") ? `${ORIGIN}${url}` : url);

function useSmallParts(dbStub: DbStub) {
  return runInDurableObject(dbStub, (instance) => {
    (instance as unknown as { objects: { uploadPartBytes: number } }).objects.uploadPartBytes = PART;
  });
}

async function database(org: Org, name: string) {
  const db = await org.createDatabase(name);
  await useSmallParts(db.dbStub);
  return db;
}

async function multipartIntent(dbStub: DbStub, owner: AuthContext, bytes: Uint8Array, filename = "big.bin") {
  const intent = (await dbStub.createAssetIntent(owner, { filename, mimeType: "application/octet-stream", sizeBytes: bytes.byteLength })) as AssetIntentResponse;
  expect(intent.uploadUrl).toBeUndefined();
  expect(intent.multipart).toBeDefined();
  return intent as AssetIntentResponse & { multipart: NonNullable<AssetIntentResponse["multipart"]> };
}

type Intent = Awaited<ReturnType<typeof multipartIntent>>;

function partBody(intent: Intent, bytes: Uint8Array, partNumber: number) {
  const start = (partNumber - 1) * intent.multipart.partSizeBytes;
  return bytes.slice(start, start + intent.multipart.parts[partNumber - 1]!.sizeBytes);
}

function putPart(intent: Intent, bytes: Uint8Array, partNumber: number) {
  const part = intent.multipart.parts[partNumber - 1]!;
  return SELF.fetch(absolute(part.url), { method: "PUT", headers: part.headers, body: partBody(intent, bytes, partNumber) });
}

function complete(intent: Intent) {
  return SELF.fetch(absolute(intent.multipart.complete.url), { method: intent.multipart.complete.method });
}

/** The status and canonical error of a failed response. */
async function failure(res: Response | Promise<Response>) {
  const r = await res;
  const text = await r.text();
  return { status: r.status, error: (JSON.parse(text) as { error: { code: string; details: Record<string, unknown>; hint: string; message: string } }).error };
}

function uploadState(dbStub: DbStub) {
  return runInDurableObject(dbStub, (_i, state) => ({
    uploads: state.storage.sql
      .exec<{ asset_id: string; upload_id: string; storage_upload_id: string | null; state: string }>(
        "SELECT asset_id, upload_id, storage_upload_id, state FROM _asset_uploads ORDER BY rowid",
      )
      .toArray(),
    parts: state.storage.sql.exec<{ part_number: number }>("SELECT part_number FROM _asset_upload_parts ORDER BY part_number").toArray(),
  }));
}

function assetRow(dbStub: DbStub, assetId: string) {
  return runInDurableObject(
    dbStub,
    (_i, state) =>
      state.storage.sql
        .exec<{ object_key: string; object_key_id: string | null; status: string }>("SELECT object_key, object_key_id, status FROM _assets WHERE id = ?", assetId)
        .toArray()[0] ?? null,
  );
}

/** The file's multipart upload in storage, by the object it writes (as the fake records it). */
function storageUpload(objectKey: string) {
  return [...fakeSsec.uploads.entries()].find(([, u]) => u.objectKey === objectKey) ?? null;
}

async function bucketKeys(org: Org) {
  return (await env.ASSETS_BUCKET.list({ prefix: `orgs/${org.orgId}/` })).objects.map((o) => o.key);
}

async function downloadUrl(dbStub: DbStub, owner: AuthContext, path: string) {
  const rec = (await dbStub.getRecord(owner, path)) as unknown as RecordEnvelope;
  return absolute((rec.data.file as { url: string }).url);
}

async function rawRead(objectKey: string): Promise<{ sha256: string } | { error: string } | null> {
  try {
    const obj = await env.ASSETS_BUCKET.get(objectKey);
    return obj ? { sha256: await digest(await obj.arrayBuffer()) } : null;
  } catch (err) {
    return { error: String(err) };
  }
}

/** A part URL token sealed with the server's secret (to test what the Worker does with tokens it would sign). */
function partToken(org: Org, databaseId: string, fields: { asset: string; upload: string; part: number; size: number; exp?: number }) {
  return sealJson(env, "asset-upload-part", { v: 3, org: org.orgId, db: databaseId, exp: Date.now() + 60_000, ...fields });
}

describe("multipart upload through the Worker", () => {
  it.each([
    ["an encrypting database", true],
    ["a plain database without presigning credentials", false],
  ])("uploads a file larger than one part in parts, in %s", async (_, encrypting) => {
    {
      const org = encrypting ? await encryptingOrg("mp-enc") : await setupOrg("mp-plain");
      const { dbStub } = await database(org, "mp");
      const bytes = threePartFile();

      // A file of at most one part keeps the single-request upload.
      const small = (await dbStub.createAssetIntent(org.owner, { filename: "s.bin", mimeType: "application/octet-stream", sizeBytes: PART })) as AssetIntentResponse;
      expect(small.uploadUrl).toEqual(expect.stringContaining("/v1/assets/put/"));
      expect(small.multipart).toBeUndefined();

      const intent = await multipartIntent(dbStub, org.owner, bytes);
      expect(intent.multipart.partSizeBytes).toBe(PART);
      expect(intent.multipart.parts.map((p) => [p.partNumber, p.sizeBytes])).toEqual([
        [1, PART],
        [2, PART],
        [3, 4321],
      ]);
      expect(intent.multipart.parts[0]!.headers).toEqual({ "Content-Length": String(PART) });
      expect(intent.multipart.complete.method).toBe("POST");
      expect(intent.multipart.abort).toEqual({ method: "DELETE", url: intent.multipart.complete.url });
      // Three parts: the URLs live 15 minutes and 1 minute per further part.
      expect(Date.parse(intent.expiresAt!) - Date.now()).toBeGreaterThan(16 * 60_000);
      // Neither key material nor the object's name in any URL.
      const row = (await assetRow(dbStub, intent.assetId))!;
      for (const url of [...intent.multipart.parts.map((p) => p.url), intent.multipart.complete.url]) expect(url).not.toContain(row.object_key);

      // Out of order, and a part sent again.
      for (const n of [3, 1, 2, 1]) expect((await putPart(intent, bytes, n)).status).toBe(200);
      expect((await uploadState(dbStub)).parts.map((p) => p.part_number)).toEqual([1, 2, 3]);
      const done = await complete(intent);
      expect(done.status).toBe(200);
      expect(await done.json()).toEqual({ assetId: intent.assetId, status: "staging", sizeBytes: bytes.byteLength });
      expect(await uploadState(dbStub)).toEqual({ uploads: [], parts: [] });

      await dbStub.createRecord(org.owner, "files", { file: { $asset: intent.assetId } }, { id: "big" });
      const url = await downloadUrl(dbStub, org.owner, "files/big");
      const whole = await SELF.fetch(url);
      expect(whole.status).toBe(200);
      expect(await digest(whole)).toBe(await digest(bytes));
      // A range across the boundary between parts 1 and 2.
      const range = await SELF.fetch(url, { headers: { Range: `bytes=${PART - 10}-${PART + 9}` } });
      expect(range.status).toBe(206);
      expect(range.headers.get("Content-Range")).toBe(`bytes ${PART - 10}-${PART + 9}/${bytes.byteLength}`);
      expect(new Uint8Array(await range.arrayBuffer())).toEqual(bytes.slice(PART - 10, PART + 10));

      const [storageId, upload] = storageUpload(row.object_key)!;
      expect(upload.state).toBe("completed");
      const sentKeys = fakeSsec.parts.filter((p) => p.uploadId === storageId).map((p) => p.key);
      expect(sentKeys).toHaveLength(4);
      if (encrypting) {
        expect(row.object_key_id).not.toBeNull();
        // Every part went with the object's key, and the object cannot be read without it.
        expect(new Set(sentKeys)).toEqual(new Set([fakeSsec.keys.get(row.object_key)]));
        expect(await rawRead(row.object_key)).toEqual({ error: expect.stringContaining("customer-supplied key") });
      } else {
        expect(row.object_key_id).toBeNull();
        expect(new Set(sentKeys)).toEqual(new Set([null]));
        expect(await rawRead(row.object_key)).toEqual({ sha256: await digest(bytes) });
      }
    }
  });

  it("refuses wrong parts and completions with the canonical error envelope, and never changes an uploaded file", async () => {
    const org = await encryptingOrg("mp-refusals");
    const { databaseId, dbStub } = await database(org, "refusals");
    const bytes = threePartFile();
    const intent = await multipartIntent(dbStub, org.owner, bytes);
    const other = await multipartIntent(dbStub, org.owner, threePartFile(2), "other.bin");
    const uploadId = (await uploadState(dbStub)).uploads.find((u) => u.asset_id === intent.assetId)!.upload_id;
    const part1 = intent.multipart.parts[0]!;

    // A body of another size than the part's (announced, or streamed short without a length).
    expect(await failure(SELF.fetch(absolute(part1.url), { method: "PUT", body: bytes.slice(0, PART - 1) }))).toMatchObject({
      status: 400,
      error: { code: "INVALID_QUERY", details: { partNumber: 1, expectedBytes: PART, receivedBytes: PART - 1, reason: "part_size_mismatch" } },
    });
    const short = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, 100));
        controller.close();
      },
    });
    expect(await failure(SELF.fetch(absolute(part1.url), { method: "PUT", body: short, duplex: "half" } as RequestInit))).toMatchObject({
      status: 400,
      error: { code: "INVALID_QUERY", details: { partNumber: 1, reason: "part_size_mismatch" } },
    });
    // A part number the file does not have, and a token for part 2 claiming part 3's size.
    const put = async (token: string, body: Uint8Array<ArrayBuffer>) => failure(SELF.fetch(`${ORIGIN}/v1/assets/part/${token}`, { method: "PUT", body }));
    expect(await put(await partToken(org, databaseId, { asset: intent.assetId, upload: uploadId, part: 4, size: 10 }), new Uint8Array(10))).toMatchObject({
      status: 400,
      error: { code: "INVALID_QUERY", details: { partNumber: 4, reason: "unknown_part" } },
    });
    expect(await put(await partToken(org, databaseId, { asset: intent.assetId, upload: uploadId, part: 2, size: 4321 }), new Uint8Array(4321))).toMatchObject({
      status: 400,
      error: { code: "INVALID_QUERY", details: { partNumber: 2, expectedBytes: PART, receivedBytes: 4321, reason: "part_size_mismatch" } },
    });
    // A token naming another file with this upload, an expired one, and a part URL used to complete.
    expect(await put(await partToken(org, databaseId, { asset: other.assetId, upload: uploadId, part: 3, size: 4321 }), new Uint8Array(4321))).toMatchObject({
      status: 404,
      error: { code: "NOT_FOUND" },
    });
    expect(
      await put(await partToken(org, databaseId, { asset: intent.assetId, upload: uploadId, part: 3, size: 4321, exp: Date.now() - 1 }), new Uint8Array(4321)),
    ).toMatchObject({ status: 401, error: { code: "UNAUTHENTICATED" } });
    expect(await failure(SELF.fetch(absolute(part1.url).replace("/v1/assets/part/", "/v1/assets/multipart/"), { method: "POST" }))).toMatchObject({
      status: 401,
      error: { code: "UNAUTHENTICATED" },
    });
    expect((await uploadState(dbStub)).parts).toEqual([]);

    // Completing (or committing) with a part missing.
    expect((await putPart(intent, bytes, 1)).status).toBe(200);
    expect((await putPart(intent, bytes, 3)).status).toBe(200);
    expect(await failure(complete(intent))).toMatchObject({
      status: 400,
      error: { code: "ASSET_NOT_UPLOADED", details: { assetId: intent.assetId, missingParts: [2], missing: 1, reason: "parts_missing" } },
    });
    expect(await rejection(dbStub.createRecord(org.owner, "files", { file: { $asset: intent.assetId } }, { id: "early" }))).toMatchObject({
      code: "ASSET_NOT_UPLOADED",
    });

    // Completed: a second completion, a late part, and an abort find no upload.
    expect((await putPart(intent, bytes, 2)).status).toBe(200);
    expect((await complete(intent)).status).toBe(200);
    expect(await failure(complete(intent))).toMatchObject({ status: 404, error: { code: "NOT_FOUND" } });
    expect(await failure(putPart(intent, threePartFile(9), 1))).toMatchObject({ status: 404, error: { code: "NOT_FOUND" } });
    expect(await failure(SELF.fetch(absolute(intent.multipart.abort.url), { method: "DELETE" }))).toMatchObject({ status: 404 });

    // Committed: still nothing changes it.
    await dbStub.createRecord(org.owner, "files", { file: { $asset: intent.assetId } }, { id: "f" });
    expect(await failure(putPart(intent, threePartFile(9), 2))).toMatchObject({ status: 404, error: { code: "NOT_FOUND" } });
    expect(await failure(complete(intent))).toMatchObject({ status: 404, error: { code: "NOT_FOUND" } });
    expect(await digest(await SELF.fetch(await downloadUrl(dbStub, org.owner, "files/f")))).toBe(await digest(bytes));
  });

  it("fails an upload cleanly when its database starts encrypting meanwhile, leaving nothing in storage", async () => {
    const org = await setupOrg("mp-moved");
    const { databaseId, dbStub } = await database(org, "moved");
    const bytes = threePartFile();
    const idle = await multipartIntent(dbStub, org.owner, bytes, "idle.bin");
    const racing = await multipartIntent(dbStub, org.owner, bytes, "racing.bin");
    const completing = await multipartIntent(dbStub, org.owner, bytes, "completing.bin");
    const before = new Map<string, string>();
    for (const intent of [idle, racing, completing]) {
      before.set(intent.assetId, (await assetRow(dbStub, intent.assetId))!.object_key);
      expect((await putPart(intent, bytes, 1)).status).toBe(200);
    }
    for (const n of [2, 3]) expect((await putPart(completing, bytes, n)).status).toBe(200);
    await turnOnCustomerKey(org);

    // The migration runs while a part streams in, and while storage assembles the parts. Storage
    // calls run in the request's context, so they reach the database through a stub made there.
    const proto = Object.getPrototypeOf(env.ASSETS_BUCKET) as R2Bucket;
    const resume = proto.resumeMultipartUpload;
    const racingKeys = new Set([before.get(racing.assetId), before.get(completing.assetId)]);
    const migrateFirst = async <T>(key: string, call: () => Promise<T>) => {
      if (racingKeys.has(key)) await drainAlarms(env.DATABASE_DO.getByName(doNames.database(org.orgId, databaseId)));
      return call();
    };
    proto.resumeMultipartUpload = function (this: R2Bucket, key: string, uploadId: string): R2MultipartUpload {
      const upload = resume.call(this, key, uploadId);
      return {
        key: upload.key,
        uploadId: upload.uploadId,
        uploadPart: (...args) => migrateFirst(key, () => upload.uploadPart(...args)),
        complete: (parts) => migrateFirst(key, () => upload.complete(parts)),
        abort: () => upload.abort(),
      };
    };
    let racingPart: Awaited<ReturnType<typeof failure>>;
    let completed: Awaited<ReturnType<typeof failure>>;
    try {
      racingPart = await failure(putPart(racing, bytes, 2));
      completed = await failure(complete(completing));
    } finally {
      proto.resumeMultipartUpload = resume;
    }
    const moved = (assetId: string) => ({
      status: 409,
      error: expect.objectContaining({ code: "VERSION_CONFLICT", details: { assetId, reason: "upload_target_moved" }, hint: expect.stringContaining("new upload intent") }),
    });
    expect(racingPart).toEqual(moved(racing.assetId));
    expect(completed).toEqual(moved(completing.assetId));
    // Every later request for the moved uploads is refused the same way.
    expect(await failure(putPart(idle, bytes, 2))).toEqual(moved(idle.assetId));
    expect(await failure(complete(idle))).toEqual(moved(idle.assetId));

    for (const intent of [idle, racing, completing]) {
      // The storage uploads (under the plaintext names) are aborted; the files await an upload, encrypted.
      expect(storageUpload(before.get(intent.assetId)!)![1].state).toBe("aborted");
      expect(await assetRow(dbStub, intent.assetId)).toMatchObject({ status: "staging", object_key_id: expect.any(String) });
    }
    expect((await uploadState(dbStub)).uploads.map((u) => [u.state, u.storage_upload_id])).toEqual([
      ["moved", null],
      ["moved", null],
      ["moved", null],
    ]);
    expect(await bucketKeys(org)).toEqual([]);
  });

  it("stops part uploads and completion once the customer key is revoked, serving nothing", async () => {
    const org = await encryptingOrg("mp-revoked");
    const { dbStub } = await database(org, "revoked");
    const bytes = threePartFile();
    const intent = await multipartIntent(dbStub, org.owner, bytes);
    expect((await putPart(intent, bytes, 1)).status).toBe(200);
    expect((await putPart(intent, bytes, 2)).status).toBe(200);

    fakeAws.setKeyState(org.keyArn, "access-revoked");
    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS + 1);
    const denied = { status: 403, error: expect.objectContaining({ code: "ENCRYPTION_KEY_ACCESS_DENIED" }) };
    expect(await failure(putPart(intent, bytes, 3))).toEqual(denied);
    expect(await failure(complete(intent))).toEqual(denied);
    expect(await bucketKeys(org)).toEqual([]);
    expect((await uploadState(dbStub)).parts.map((p) => p.part_number)).toEqual([1, 2]);

    // Access restored: the same URLs finish the upload.
    fakeAws.setKeyState(org.keyArn, "enabled");
    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS + 1);
    expect((await putPart(intent, bytes, 3)).status).toBe(200);
    expect((await complete(intent)).status).toBe(200);
  });

  it("aborts an abandoned upload when its intent expires, and one its client gives up", async () => {
    const org = await encryptingOrg("mp-cleanup");
    const { dbStub } = await database(org, "cleanup");
    const bytes = threePartFile();
    const abandoned = await multipartIntent(dbStub, org.owner, bytes, "abandoned.bin");
    const givenUp = await multipartIntent(dbStub, org.owner, bytes, "given-up.bin");
    const keys = new Map<string, string>();
    for (const intent of [abandoned, givenUp]) {
      keys.set(intent.assetId, (await assetRow(dbStub, intent.assetId))!.object_key);
      expect((await putPart(intent, bytes, 1)).status).toBe(200);
    }

    // The client gives up: its upload is aborted and the file removed.
    const aborted = await SELF.fetch(absolute(givenUp.multipart.abort.url), { method: givenUp.multipart.abort.method });
    expect(aborted.status).toBe(200);
    expect(await aborted.json()).toEqual({ assetId: givenUp.assetId, aborted: true });
    expect(storageUpload(keys.get(givenUp.assetId)!)![1].state).toBe("aborted");
    expect(await assetRow(dbStub, givenUp.assetId)).toBeNull();
    expect(await failure(putPart(givenUp, bytes, 2))).toMatchObject({ status: 404, error: { code: "NOT_FOUND" } });

    // Three parts: the file awaits its upload 17 minutes, not the 15 a single request gets.
    const gc = (now: number) =>
      runInDurableObject(dbStub, (instance) => (instance as unknown as { runAssetGc(now: number): Promise<{ deletedAssets: number }> }).runAssetGc(now));
    expect(await gc(Date.now() + 16 * 60_000)).toEqual({ deletedAssets: 0 });
    expect(await gc(Date.now() + 18 * 60_000)).toEqual({ deletedAssets: 1 });
    expect(storageUpload(keys.get(abandoned.assetId)!)![1].state).toBe("aborted");
    expect(await assetRow(dbStub, abandoned.assetId)).toBeNull();
    expect(await uploadState(dbStub)).toEqual({ uploads: [], parts: [] });
    expect(await bucketKeys(org)).toEqual([]);
  });

  it.each([
    ["an encrypting database", true],
    ["a plain database", false],
  ])("recovers a completion interrupted after storage assembled the object, in %s: a retry completes it, an abort leaves nothing", async (_, encrypting) => {
    const org = encrypting ? await encryptingOrg("mp-interrupted-enc") : await setupOrg("mp-interrupted");
    const { dbStub } = await database(org, "interrupted");
    const bytes = threePartFile();
    const retried = await multipartIntent(dbStub, org.owner, bytes, "retried.bin");
    const abandoned = await multipartIntent(dbStub, org.owner, bytes, "abandoned.bin");
    for (const intent of [retried, abandoned]) for (const n of [1, 2, 3]) expect((await putPart(intent, bytes, n)).status).toBe(200);

    // Storage assembles the object, then the database object goes away before it records that
    // (as a restart would: the upload's rows still say it is open).
    const proto = Object.getPrototypeOf(env.ASSETS_BUCKET) as R2Bucket;
    const resume = proto.resumeMultipartUpload;
    proto.resumeMultipartUpload = function (this: R2Bucket, key: string, uploadId: string): R2MultipartUpload {
      const upload = resume.call(this, key, uploadId);
      return {
        key: upload.key,
        uploadId: upload.uploadId,
        uploadPart: (...args) => upload.uploadPart(...args),
        complete: async (parts) => {
          await upload.complete(parts);
          throw new Error("Durable Object reset because its code was updated.");
        },
        abort: () => upload.abort(),
      };
    };
    try {
      for (const intent of [retried, abandoned]) expect((await complete(intent)).status).toBe(500);
    } finally {
      proto.resumeMultipartUpload = resume;
    }
    for (const intent of [retried, abandoned]) {
      const row = (await assetRow(dbStub, intent.assetId))!;
      expect(storageUpload(row.object_key)![1].state).toBe("completed");
    }
    expect((await uploadState(dbStub)).uploads.map((u) => u.state)).toEqual(["open", "open"]);

    // A retry finds the object assembled and completes the upload with it.
    const done = await complete(retried);
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ assetId: retried.assetId, status: "staging", sizeBytes: bytes.byteLength });
    await dbStub.createRecord(org.owner, "files", { file: { $asset: retried.assetId } }, { id: "retried" });
    expect(await digest(await SELF.fetch(await downloadUrl(dbStub, org.owner, "files/retried")))).toBe(await digest(bytes));

    // Giving up the other removes the object storage assembled for it, with every row.
    const abandonedKey = (await assetRow(dbStub, abandoned.assetId))!.object_key;
    const aborted = await SELF.fetch(absolute(abandoned.multipart.abort.url), { method: abandoned.multipart.abort.method });
    expect(aborted.status).toBe(200);
    expect(await assetRow(dbStub, abandoned.assetId)).toBeNull();
    expect(await uploadState(dbStub)).toEqual({ uploads: [], parts: [] });
    expect(await bucketKeys(org)).toEqual([(await assetRow(dbStub, retried.assetId))!.object_key]);
    expect(await bucketKeys(org)).not.toContain(abandonedKey);
  });

  it("answers a transient storage failure on a part as retryable, keeping the upload, and only a real size mismatch as one", async () => {
    const org = await encryptingOrg("mp-transient");
    const { dbStub } = await database(org, "transient");
    const bytes = threePartFile();
    const intent = await multipartIntent(dbStub, org.owner, bytes);
    expect((await putPart(intent, bytes, 1)).status).toBe(200);

    // Storage fails part 2 once, after reading its whole body (as an R2 internal error would).
    const proto = Object.getPrototypeOf(env.ASSETS_BUCKET) as R2Bucket;
    const resume = proto.resumeMultipartUpload;
    let failures = 1;
    proto.resumeMultipartUpload = function (this: R2Bucket, key: string, uploadId: string): R2MultipartUpload {
      const upload = resume.call(this, key, uploadId);
      return {
        key: upload.key,
        uploadId: upload.uploadId,
        uploadPart: async (partNumber, value, options) => {
          if (partNumber === 2 && failures-- > 0) {
            if (value instanceof ReadableStream) await new Response(value).arrayBuffer();
            throw new Error("uploadPart: We encountered an internal error. Please try again. (10001)");
          }
          return upload.uploadPart(partNumber, value, options);
        },
        complete: (parts) => upload.complete(parts),
        abort: () => upload.abort(),
      };
    };
    let transient: Awaited<ReturnType<typeof failure>>;
    try {
      transient = await failure(putPart(intent, bytes, 2));
    } finally {
      proto.resumeMultipartUpload = resume;
    }
    // Retryable (5xx): the shared client sends that part again instead of aborting the upload.
    expect(transient).toMatchObject({
      status: 500,
      error: { code: "INTERNAL_ERROR", details: { assetId: intent.assetId, partNumber: 2, reason: "storage_failed" } },
    });
    expect((await uploadState(dbStub)).parts.map((p) => p.part_number)).toEqual([1]);
    expect(storageUpload((await assetRow(dbStub, intent.assetId))!.object_key)![1].state).toBe("open");

    // A body that really is shorter than the part (streamed without a length) is the size error.
    const short = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, 100));
        controller.close();
      },
    });
    const part2 = intent.multipart.parts[1]!;
    expect(await failure(SELF.fetch(absolute(part2.url), { method: "PUT", body: short, duplex: "half" } as RequestInit))).toMatchObject({
      status: 400,
      error: { code: "INVALID_QUERY", details: { partNumber: 2, expectedBytes: PART, receivedBytes: 100, reason: "part_size_mismatch" } },
    });

    // The same upload goes on: part 2 again, part 3, completion.
    for (const n of [2, 3]) expect((await putPart(intent, bytes, n)).status).toBe(200);
    expect((await complete(intent)).status).toBe(200);
  });

  it("answers a transient storage failure on a single-request upload as retryable, and a short body as the size error", async () => {
    const org = await encryptingOrg("single-transient");
    const { dbStub } = await database(org, "single-transient");
    const body = new TextEncoder().encode("single request body") as Uint8Array<ArrayBuffer>;
    const intent = (await dbStub.createAssetIntent(org.owner, { filename: "s.txt", mimeType: "text/plain", sizeBytes: body.byteLength })) as AssetIntentResponse;
    const proto = Object.getPrototypeOf(env.ASSETS_BUCKET) as R2Bucket;
    const put = proto.put;
    proto.put = async function (this: R2Bucket, ...args: Parameters<R2Bucket["put"]>) {
      const value = args[1];
      if (value instanceof ReadableStream) await new Response(value).arrayBuffer();
      throw new Error("put: We encountered an internal error. Please try again. (10001)");
    } as R2Bucket["put"];
    let transient: Awaited<ReturnType<typeof failure>>;
    try {
      transient = await failure(SELF.fetch(absolute(intent.uploadUrl!), { method: "PUT", headers: intent.uploadHeaders, body }));
    } finally {
      proto.put = put;
    }
    expect(transient).toMatchObject({ status: 500, error: { code: "INTERNAL_ERROR", details: { assetId: intent.assetId, reason: "storage_failed" } } });
    const short = new ReadableStream({
      start(controller) {
        controller.enqueue(body.slice(0, 5));
        controller.close();
      },
    });
    expect(await failure(SELF.fetch(absolute(intent.uploadUrl!), { method: "PUT", body: short, duplex: "half" } as RequestInit))).toMatchObject({
      status: 400,
      error: { code: "INVALID_QUERY", details: { expectedBytes: body.byteLength, receivedBytes: 5, reason: "body_size_mismatch" } },
    });
    expect((await SELF.fetch(absolute(intent.uploadUrl!), { method: "PUT", headers: intent.uploadHeaders, body })).status).toBe(200);
  });

  it("finishes an abort whose storage steps failed later, from asset GC, leaving nothing behind", async () => {
    const org = await encryptingOrg("mp-abort-retry");
    const { dbStub } = await database(org, "abort-retry");
    const bytes = threePartFile();
    const intent = await multipartIntent(dbStub, org.owner, bytes);
    for (const n of [1, 2]) expect((await putPart(intent, bytes, n)).status).toBe(200);
    const proto = Object.getPrototypeOf(env.ASSETS_BUCKET) as R2Bucket;
    const resume = proto.resumeMultipartUpload;
    proto.resumeMultipartUpload = function (this: R2Bucket, key: string, uploadId: string): R2MultipartUpload {
      const upload = resume.call(this, key, uploadId);
      return { ...upload, key: upload.key, uploadId: upload.uploadId, uploadPart: upload.uploadPart.bind(upload), complete: upload.complete.bind(upload), abort: () => Promise.reject(new Error("We encountered an internal error. Please try again. (10001)")) };
    };
    try {
      // The abort is decided (the file is gone at once); storage is cleaned up as soon as it can be.
      const aborted = await SELF.fetch(absolute(intent.multipart.abort.url), { method: "DELETE" });
      expect(aborted.status).toBe(200);
    } finally {
      proto.resumeMultipartUpload = resume;
    }
    const row = (await uploadState(dbStub)).uploads[0]!;
    expect(row.state).toBe("aborting");
    expect(await assetRow(dbStub, intent.assetId)).toBeNull();
    expect(await failure(putPart(intent, bytes, 3))).toMatchObject({ status: 404 });
    expect(await failure(complete(intent))).toMatchObject({ status: 404 });
    expect(await dueTasks(dbStub)).toContain("asset_gc");
    await runAlarm(dbStub);
    expect(await uploadState(dbStub)).toEqual({ uploads: [], parts: [] });
    expect([...fakeSsec.uploads.values()].map((u) => u.state)).toEqual(["aborted"]);
    expect(await bucketKeys(org)).toEqual([]);
  });

  it("keeps a file committed after an interrupted completion: a late abort cannot remove it", async () => {
    const org = await setupOrg("mp-committed");
    const { dbStub } = await database(org, "committed");
    const bytes = threePartFile();
    const intent = await multipartIntent(dbStub, org.owner, bytes);
    for (const n of [1, 2, 3]) expect((await putPart(intent, bytes, n)).status).toBe(200);
    const proto = Object.getPrototypeOf(env.ASSETS_BUCKET) as R2Bucket;
    const resume = proto.resumeMultipartUpload;
    proto.resumeMultipartUpload = function (this: R2Bucket, key: string, uploadId: string): R2MultipartUpload {
      const upload = resume.call(this, key, uploadId);
      return {
        key: upload.key,
        uploadId: upload.uploadId,
        uploadPart: (...args) => upload.uploadPart(...args),
        complete: async (parts) => {
          await upload.complete(parts);
          throw new Error("Durable Object reset because its code was updated.");
        },
        abort: () => upload.abort(),
      };
    };
    try {
      expect((await complete(intent)).status).toBe(500);
    } finally {
      proto.resumeMultipartUpload = resume;
    }
    // The object is there, so a record can commit the file; its upload is then over.
    await dbStub.createRecord(org.owner, "files", { file: { $asset: intent.assetId } }, { id: "f" });
    expect(await uploadState(dbStub)).toEqual({ uploads: [], parts: [] });
    expect(await failure(SELF.fetch(absolute(intent.multipart.abort.url), { method: "DELETE" }))).toMatchObject({ status: 404 });
    expect(await digest(await SELF.fetch(await downloadUrl(dbStub, org.owner, "files/f")))).toBe(await digest(bytes));
  });

  it(`takes files up to ${MAX_ASSET_BYTES} bytes in every database, and refuses larger ones`, async () => {
    for (const org of [await encryptingOrg("mp-size-enc"), await setupOrg("mp-size-plain")]) {
      const { dbStub } = await org.createDatabase("size");
      const intent = (size: number) => dbStub.createAssetIntent(org.owner, { filename: "f.bin", mimeType: "application/octet-stream", sizeBytes: size });
      // 32 MiB parts: the largest file is 160 of them.
      const largest = (await intent(MAX_ASSET_BYTES)) as AssetIntentResponse;
      expect(largest.multipart?.parts).toHaveLength(160);
      expect(largest.multipart?.parts.at(-1)?.sizeBytes).toBe(32 * 1024 * 1024);
      expect(await rejection(intent(MAX_ASSET_BYTES + 1))).toMatchObject({
        code: "ASSET_TOO_LARGE",
        details: { sizeBytes: MAX_ASSET_BYTES + 1, maxBytes: MAX_ASSET_BYTES },
      });
    }
  });
});
