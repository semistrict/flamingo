import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "./env.ts";
import { describe, expect, it } from "vitest";
import {
  doNames,
  type AssetIntentResponse,
  type AuthContext,
  type RecordEnvelope,
  RESTORE_WINDOW_MS,
} from "@flamingo/protocol";
import type { DatabaseSitePreviewState } from "../src/dos/org-do.ts";
import { mintSandboxToken } from "../src/sites/sandbox-token.ts";
import { sealJson } from "../src/sealed.ts";
import { renderOrServeSitePreview } from "../src/sites/site-preview.ts";
import { cloneDatabase } from "../src/copies.ts";
import { createDatabase, setDatabaseTemplate } from "../src/templates.ts";
import { createFakeLauncher, FAKE_BROWSER, FAKE_PNG_B64 } from "./fake-browser.ts";
import { fakeSsec, useFakeSsec } from "./fake-r2-ssec.ts";
import {
  ORIGIN,
  rejection,
  setupOrg,
  type DbStub,
} from "./encryption-helpers.ts";

/**
 * File encryption: every database stores every object it owns in R2 (files in every state, hosted
 * page files, its site preview) with a customer-supplied key unique to the object, derived from
 * its platform-wrapped data key, and serves them only through the Worker. SQLite data (documents,
 * indexes, vectors, logs, checkpoints, filenames) is stored in plain text.
 *
 * The local R2 simulator ignores customer keys, so `useFakeSsec` enforces them on the binding (see
 * fake-r2-ssec.ts): "unreadable without the key" below means the object was written with a key
 * and the binding refuses a read without that exact key, which is what real R2 does with SSE-C.
 * The simulator itself still stores the bytes in plaintext.
 */

useFakeSsec();

const CANARY = "aardvark-canary-91Zq";
const enc = new TextEncoder();

type Org = Awaited<ReturnType<typeof setupOrg>>;

type AssetRow = { id: string; object_key: string; object_key_id: string | null; status: string };

function assetRows(dbStub: DbStub) {
  return runInDurableObject(dbStub, (_i, state) =>
    state.storage.sql.exec<AssetRow>("SELECT id, object_key, object_key_id, status FROM _assets ORDER BY rowid").toArray(),
  );
}

function currentKeyId(dbStub: DbStub) {
  return runInDurableObject(dbStub, (_i, state) =>
    state.storage.sql.exec<{ key_id: string }>("SELECT key_id FROM _keys WHERE state = 'current'").one().key_id,
  );
}

function runAssetGc(dbStub: DbStub, now: number) {
  return runInDurableObject(dbStub, (instance) =>
    (instance as unknown as { runAssetGc(now: number): Promise<{ deletedAssets: number }> }).runAssetGc(now),
  );
}

const absolute = (url: string) => (url.startsWith("/") ? `${ORIGIN}${url}` : url);

/** Read an object from the bucket directly: its text, or the error the binding gave. */
async function rawRead(objectKey: string, ssecKey?: ArrayBuffer): Promise<{ text: string } | { error: string } | null> {
  try {
    const obj = await env.ASSETS_BUCKET.get(objectKey, ssecKey ? { ssecKey } : {});
    return obj ? { text: await obj.text() } : null;
  } catch (err) {
    return { error: String(err) };
  }
}

/** The object can be read neither without a key nor with a wrong one. */
async function expectUnreadableWithoutItsKey(objectKey: string) {
  expect(fakeSsec.keys.has(objectKey)).toBe(true);
  expect(await rawRead(objectKey)).toEqual({ error: expect.stringContaining("customer-supplied key") });
  const wrong = crypto.getRandomValues(new Uint8Array(32)).buffer as ArrayBuffer;
  expect(await rawRead(objectKey, wrong)).toEqual({ error: expect.stringContaining("does not match") });
}

/** Small upload through the Worker's proxy endpoint. */
async function proxyUpload(org: Org, databaseId: string, filename: string, mimeType: string, body: string) {
  const res = await SELF.fetch(`${ORIGIN}/v1/orgs/${org.orgId}/dbs/${databaseId}/assets/upload?filename=${filename}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${org.accessToken}`, "Content-Type": mimeType },
    body,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { assetId: string }).assetId;
}

/** Intent, then the Worker-signed PUT. */
async function intentUpload(dbStub: DbStub, owner: AuthContext, filename: string, body: Uint8Array<ArrayBuffer>) {
  const intent = (await dbStub.createAssetIntent(owner, { filename, mimeType: "text/plain", sizeBytes: body.byteLength })) as AssetIntentResponse;
  const put = await SELF.fetch(absolute(intent.uploadUrl!), { method: "PUT", headers: intent.uploadHeaders, body });
  expect(put.status).toBe(200);
  return intent.assetId;
}

/** The download URL a record's `$asset` field expands to. */
async function downloadUrl(dbStub: DbStub, owner: AuthContext, path: string, field: string) {
  const rec = (await dbStub.getRecord(owner, path)) as unknown as RecordEnvelope;
  return absolute((rec.data[field] as { url: string }).url);
}

async function download(url: string, headers: Record<string, string> = {}) {
  const res = await SELF.fetch(url, { headers });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

function previewState(org: Org, databaseId: string) {
  return org.orgStub.getDatabaseSitePreviewState(databaseId) as Promise<DatabaseSitePreviewState | null>;
}

function renderPreview(org: Org, databaseId: string) {
  return renderOrServeSitePreview({
    env: { ...env, BROWSER: FAKE_BROWSER },
    origin: ORIGIN,
    auth: org.owner,
    databaseId,
    launcher: createFakeLauncher({ title: "Site" }).launcher,
  });
}

/** A database with a page (an uploaded HTML file), two other files, and a rendered site preview. */
async function populate(org: Org, databaseId: string, dbStub: DbStub) {
  const html = `<!doctype html><html><head><title>${CANARY}</title></head><body><main>page ${CANARY}</main></body></html>`;
  const pageAsset = await proxyUpload(org, databaseId, "index.html", "text/html; charset=utf-8", html);
  await dbStub.createRecord(
    org.owner,
    "flamingo:pages",
    { route: "/", contentType: "text/html; charset=utf-8", asset: { $asset: pageAsset } },
    { id: "home" },
  );
  const notes = await proxyUpload(org, databaseId, "notes.txt", "text/plain", `notes ${CANARY}`);
  const big = await intentUpload(dbStub, org.owner, "big.txt", enc.encode(`intent ${CANARY} `.repeat(100)));
  await dbStub.createRecord(org.owner, "files", { notes: { $asset: notes }, big: { $asset: big } }, { id: "f1" });
  expect((await renderPreview(org, databaseId)).status).toBe(200);
}

describe("file encryption", () => {
  it("stores every object of a database under its own key, through every write path", async () => {
    const org = await setupOrg("paths");
    const { databaseId, dbStub } = await org.createDatabase("paths");
    await populate(org, databaseId, dbStub);

    // Inline upload (assets_write with action='upload' and contentBase64).
    const inline = await org.mcp<{ assetId: string }>("assets_write", {
      action: "upload",
      databaseId,
      filename: "inline.txt",
      mimeType: "text/plain",
      contentBase64: btoa(`inline ${CANARY}`),
    });
    expect(inline.isError).toBe(false);
    // A file still awaiting its upload.
    const pending = (await dbStub.createAssetIntent(org.owner, { filename: "later.txt", mimeType: "text/plain", sizeBytes: 5 })) as AssetIntentResponse;
    // A text edit of the page writes a new file.
    const edited = (await dbStub.editRecordAsset(org.owner, {
      path: "flamingo:pages/home",
      field: "asset",
      edits: [{ target: `page ${CANARY}`, replacement: `edited ${CANARY}` }],
    })) as unknown as { replacements: number };
    expect(edited.replacements).toBe(1);

    const keyId = await currentKeyId(dbStub);
    const rows = await assetRows(dbStub);
    expect(rows).toHaveLength(6);
    for (const row of rows) {
      expect(row.object_key_id).toBe(keyId);
      expect(row.object_key.endsWith(`.${keyId}`)).toBe(true);
    }
    for (const row of rows.filter((r) => r.id !== pending.assetId)) await expectUnreadableWithoutItsKey(row.object_key);

    // The site preview too.
    const preview = await previewState(org, databaseId);
    expect(preview?.sitePreviewKeyId).toBe(keyId);
    await expectUnreadableWithoutItsKey(preview!.sitePreviewKey!);

    // Each object has its own key, and no object of the database was ever written without one.
    const ownWrites = fakeSsec.writes.filter(
      (w) => w.objectKey.startsWith(`orgs/${org.orgId}/`) || w.objectKey.startsWith(`site-previews/${org.orgId}/`),
    );
    expect(ownWrites.length).toBeGreaterThanOrEqual(6);
    expect(ownWrites.filter((w) => w.key === null)).toEqual([]);
    expect(new Set(ownWrites.map((w) => w.key)).size).toBe(new Set(ownWrites.map((w) => w.objectKey)).size);
    // The commit check never relied on head(), which takes no key.
    expect(fakeSsec.heads).toEqual([]);

    // Everything still reads back, through the Worker and the site.
    expect((await download(await downloadUrl(dbStub, org.owner, "files/f1", "notes"))).text).toBe(`notes ${CANARY}`);
    const token = await mintSandboxToken(env, org.owner, databaseId);
    const page = await SELF.fetch(`${ORIGIN}/sandbox/${token}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(`edited ${CANARY}`);
    // The edit changed the site: its preview is rendered again (stored encrypted), then served from storage.
    expect((await renderPreview(org, databaseId)).headers.get("X-Site-Preview-Cache")).toBe("MISS");
    await expectUnreadableWithoutItsKey((await previewState(org, databaseId))!.sitePreviewKey!);
    const hit = await renderPreview(org, databaseId);
    expect(hit.headers.get("X-Site-Preview-Cache")).toBe("HIT");
    expect(await hit.text()).toBe(atob(FAKE_PNG_B64));
  });

  it("serves downloads of encrypted files (ranges, conditional requests, If-Range)", async () => {
    const summarize = async (org: Org, label: string) => {
      const { dbStub } = await org.createDatabase(label);
      const assetId = await intentUpload(dbStub, org.owner, "digits.txt", enc.encode("0123456789abcdef"));
      await dbStub.createRecord(org.owner, "files", { file: { $asset: assetId } }, { id: "d" });
      const emptyId = await intentUpload(dbStub, org.owner, "empty.txt", new Uint8Array(new ArrayBuffer(0)));
      await dbStub.createRecord(org.owner, "files", { file: { $asset: emptyId } }, { id: "empty" });
      const url = await downloadUrl(dbStub, org.owner, "files/d", "file");
      expect(new URL(url).pathname.startsWith("/v1/assets/get/")).toBe(true);
      const full = await download(url);
      const etag = full.headers.get("ETag")!;
      const range = await download(url, { Range: "bytes=2-5" });
      const suffix = await download(url, { Range: "bytes=-3" });
      const notModified = await download(url, { "If-None-Match": etag });
      const failed = await download(url, { "If-Match": '"not-the-etag"' });
      const head = await SELF.fetch(url, { method: "HEAD" });
      const lastModified = full.headers.get("Last-Modified")!;
      const earlier = new Date(Date.parse(lastModified) - 60_000).toUTCString();
      const later = new Date(Date.parse(lastModified) + 60_000).toUTCString();
      const status = async (headers: Record<string, string>) => (await download(url, headers)).status;
      // Every combination of conditional headers, as HTTP evaluates them: If-Match / If-Unmodified-Since
      // first (412), then If-None-Match / If-Modified-Since (304), then the range.
      const conditional = {
        ifMatchFailsAndIfNoneMatchMatches: await status({ "If-Match": '"other"', "If-None-Match": etag }),
        ifMatchFailsAndNotModifiedSince: await status({ "If-Match": '"other"', "If-Modified-Since": later }),
        ifMatchPassesAndIfNoneMatchMatches: await status({ "If-Match": etag, "If-None-Match": etag }),
        ifMatchAny: await status({ "If-Match": "*" }),
        ifMatchInList: await status({ "If-Match": `"other", ${etag}` }),
        ifMatchWeak: await status({ "If-Match": `W/${etag}` }),
        ifNoneMatchWeak: await status({ "If-None-Match": `W/${etag}` }),
        ifNoneMatchOther: await status({ "If-None-Match": '"other"' }),
        modifiedSinceEarlier: await status({ "If-Modified-Since": earlier }),
        notModifiedSince: await status({ "If-Modified-Since": later }),
        ifNoneMatchOverridesModifiedSince: await status({ "If-None-Match": '"other"', "If-Modified-Since": later }),
        unmodifiedSinceEarlier: await status({ "If-Unmodified-Since": earlier }),
        unmodifiedSinceLater: await status({ "If-Unmodified-Since": later }),
        ifMatchOverridesUnmodifiedSince: await status({ "If-Match": etag, "If-Unmodified-Since": earlier }),
        unmodifiedSinceFailsAndIfNoneMatchMatches: await status({ "If-Unmodified-Since": earlier, "If-None-Match": etag }),
        invalidDateIgnored: await status({ "If-Modified-Since": "not a date" }),
        preconditionBeforeRange: await status({ "If-Match": '"other"', Range: "bytes=99-" }),
        headIfMatchFails: (await SELF.fetch(url, { method: "HEAD", headers: { "If-Match": '"other"' } })).status,
        headIfNoneMatch: (await SELF.fetch(url, { method: "HEAD", headers: { "If-None-Match": etag } })).status,
      };
      // If-Range: the range only while the validator still matches (strongly, or the exact
      // Last-Modified date); otherwise the whole, current object.
      const ifRange = async (validator: string, rangeHeader = "bytes=2-5") => {
        const res = await download(url, { Range: rangeHeader, "If-Range": validator });
        return [res.status, res.text];
      };
      const ifRangeCases = {
        etagMatches: await ifRange(etag),
        etagStale: await ifRange('"stale"'),
        weakEtag: await ifRange(`W/${etag}`),
        dateMatches: await ifRange(lastModified),
        dateEarlier: await ifRange(earlier),
        staleBeyondEnd: await ifRange('"stale"', "bytes=16-"),
      };
      const beyond = await download(url, { Range: "bytes=16-" });
      // An empty file: no range can be satisfied, and HTTP answers 416 rather than a server error.
      const emptyUrl = await downloadUrl(dbStub, org.owner, "files/empty", "file");
      const empty = await download(emptyUrl, { Range: "bytes=0-" });
      const emptyWhole = await download(emptyUrl);
      return {
        full: [
          full.status,
          full.text,
          full.headers.get("Content-Type"),
          full.headers.get("Content-Length"),
          full.headers.get("Accept-Ranges"),
          Boolean(etag && full.headers.get("Last-Modified")),
        ],
        range: [range.status, range.text, range.headers.get("Content-Range"), range.headers.get("Content-Length")],
        suffix: [suffix.status, suffix.text, suffix.headers.get("Content-Range")],
        notModified: [notModified.status, notModified.text],
        failed: [failed.status, failed.text],
        head: [head.status, head.headers.get("Content-Length"), await head.text()],
        cacheControl: [full, range, notModified].map((r) => r.headers.get("Cache-Control")),
        conditional,
        ifRange: ifRangeCases,
        beyond: [beyond.status, beyond.text, beyond.headers.get("Content-Range")],
        empty: [empty.status, empty.text, empty.headers.get("Content-Range")],
        emptyWhole: [emptyWhole.status, emptyWhole.text, emptyWhole.headers.get("Content-Length")],
      };
    };
    const org = await setupOrg("downloads");
    const encrypted = await summarize(org, "encrypted");
    expect(encrypted.cacheControl).toEqual(Array(3).fill("private, no-cache"));
    const { cacheControl: _caching, ...served } = encrypted;
    expect(served).toEqual({
      full: [200, "0123456789abcdef", "text/plain", "16", "bytes", true],
      range: [206, "2345", "bytes 2-5/16", "4"],
      suffix: [206, "def", "bytes 13-15/16"],
      notModified: [304, ""],
      failed: [412, ""],
      head: [200, "16", ""],
      conditional: {
        ifMatchFailsAndIfNoneMatchMatches: 412,
        ifMatchFailsAndNotModifiedSince: 412,
        ifMatchPassesAndIfNoneMatchMatches: 304,
        ifMatchAny: 200,
        ifMatchInList: 200,
        ifMatchWeak: 412,
        ifNoneMatchWeak: 304,
        ifNoneMatchOther: 200,
        modifiedSinceEarlier: 200,
        notModifiedSince: 304,
        ifNoneMatchOverridesModifiedSince: 200,
        unmodifiedSinceEarlier: 412,
        unmodifiedSinceLater: 200,
        ifMatchOverridesUnmodifiedSince: 200,
        unmodifiedSinceFailsAndIfNoneMatchMatches: 412,
        invalidDateIgnored: 200,
        preconditionBeforeRange: 412,
        headIfMatchFails: 412,
        headIfNoneMatch: 304,
      },
      ifRange: {
        etagMatches: [206, "2345"],
        etagStale: [200, "0123456789abcdef"],
        weakEtag: [200, "0123456789abcdef"],
        dateMatches: [206, "2345"],
        dateEarlier: [200, "0123456789abcdef"],
        staleBeyondEnd: [200, "0123456789abcdef"],
      },
      beyond: [416, "", "bytes */16"],
      empty: [416, "", "bytes */0"],
      emptyWhole: [200, "", "0"],
    });
  });

  it("answers every missing object with the canonical error envelope", async () => {
    const org = await setupOrg("missing-objects");
    const { databaseId, dbStub } = await org.createDatabase("missing");
    await populate(org, databaseId, dbStub);
    const rows = await assetRows(dbStub);
    const expectEnvelope = async (res: Response, status: number, code: string) => {
      const text = await res.text();
      expect([res.status, JSON.parse(text).error]).toEqual([status, expect.objectContaining({ code, message: expect.any(String) })]);
      expect(text).not.toContain(CANARY);
    };

    // Committing a record whose file has not been uploaded yet.
    const intent = (await dbStub.createAssetIntent(org.owner, { filename: "later.txt", mimeType: "text/plain", sizeBytes: 5 })) as AssetIntentResponse;
    expect(await rejection(dbStub.createRecord(org.owner, "files", { file: { $asset: intent.assetId } }, { id: "early" }))).toMatchObject({
      code: "ASSET_NOT_UPLOADED",
      details: { assetId: intent.assetId },
    });

    // A file whose object is gone: its download, a text read and a copy of the database.
    const url = await downloadUrl(dbStub, org.owner, "files/f1", "notes");
    // `populate` uploads the page's file first, then the notes.
    await env.ASSETS_BUCKET.delete(rows[1]!.object_key);
    await expectEnvelope(await SELF.fetch(url), 404, "NOT_FOUND");
    expect(await rejection(dbStub.readRecordAssetText(org.owner, { path: "files/f1", field: "notes" }))).toMatchObject({ code: "NOT_FOUND" });
    expect(await rejection(cloneDatabase(env, org.owner, { databaseId }))).toMatchObject({ code: "NOT_FOUND" });

    // A page whose file is gone.
    await env.ASSETS_BUCKET.delete(rows[0]!.object_key);
    const token = await mintSandboxToken(env, org.owner, databaseId);
    await expectEnvelope(await SELF.fetch(`${ORIGIN}/sandbox/${token}/`), 404, "NOT_FOUND");

    // A site preview whose object is gone is rendered again (and stored under the database's key).
    const preview = (await previewState(org, databaseId))!;
    await env.ASSETS_BUCKET.delete(preview.sitePreviewKey!);
    const rendered = await renderPreview(org, databaseId);
    expect([rendered.status, rendered.headers.get("X-Site-Preview-Cache")]).toEqual([200, "MISS"]);
    await expectUnreadableWithoutItsKey((await previewState(org, databaseId))!.sitePreviewKey!);
  });

  it("has browsers revalidate a database's pages and site preview on every use", async () => {
    const caching = async (org: Org, label: string) => {
      const { databaseId, dbStub } = await org.createDatabase(label);
      await populate(org, databaseId, dbStub);
      await dbStub.createRecord(
        org.owner,
        "flamingo:pages",
        { route: "/cached", contentType: "text/html; charset=utf-8", body: "<p>cached</p>", cacheControl: "max-age=600" },
        { id: "cached" },
      );
      const token = await mintSandboxToken(env, org.owner, databaseId);
      const page = async (route: string, headers: Record<string, string> = {}) => {
        const res = await SELF.fetch(`${ORIGIN}/sandbox/${token}/${route}`, { headers });
        await res.text();
        return { status: res.status, cacheControl: res.headers.get("Cache-Control"), etag: res.headers.get("ETag") };
      };
      const cached = await page("cached");
      const revalidated = await page("cached", { "If-None-Match": cached.etag! });
      const preview = await renderPreview(org, databaseId);
      const previewHit = await renderPreview(org, databaseId);
      const previewNotModified = await renderOrServeSitePreview({
        env: { ...env, BROWSER: FAKE_BROWSER },
        origin: ORIGIN,
        auth: org.owner,
        databaseId,
        ifNoneMatch: preview.headers.get("ETag"),
        launcher: createFakeLauncher({ title: "Site" }).launcher,
      });
      return {
        home: (await page("")).cacheControl,
        cached: cached.cacheControl,
        revalidated: [revalidated.status, revalidated.cacheControl],
        preview: [preview.headers.get("Cache-Control"), previewHit.headers.get("Cache-Control")],
        previewNotModified: [previewNotModified.status, previewNotModified.headers.get("Cache-Control")],
      };
    };
    // A page that asks to be cached is revalidated on every use; one that says nothing is not stored.
    expect(await caching(await setupOrg("caching"), "caching")).toEqual({
      home: "private, no-store",
      cached: "private, no-cache",
      revalidated: [304, "private, no-cache"],
      preview: ["private, no-cache", "private, no-cache"],
      previewNotModified: [304, "private, no-cache"],
    });
  });

  it("gives a hosted page a new ETag whenever its content can change, even at a version a rollback reused", async () => {
    const org = await setupOrg("page-etag");
    const { databaseId, dbStub } = await org.createDatabase("etag");
    const write = (body: string) =>
      dbStub.updateRecord(org.owner, "flamingo:pages/notes", { route: "/notes", contentType: "text/plain", body });
    await dbStub.createRecord(org.owner, "flamingo:pages", { route: "/notes", contentType: "text/plain", body: "one" }, { id: "notes" });
    const checkpoint = await dbStub.createCheckpoint(org.owner, "one");
    await write("two");
    const token = await mintSandboxToken(env, org.owner, databaseId);
    const page = async (headers: Record<string, string> = {}) => {
      const res = await SELF.fetch(`${ORIGIN}/sandbox/${token}/notes`, { headers });
      return { status: res.status, text: await res.text(), etag: res.headers.get("ETag")! };
    };
    const two = await page();
    expect(two.text).toBe("two");

    // Back to "one", then written again: the page is at the version "two" had, with other content.
    await dbStub.rollbackToCheckpoint(org.owner, checkpoint.checkpointId);
    await write("three");
    const revalidated = await page({ "If-None-Match": two.etag });
    expect([revalidated.status, revalidated.text]).toEqual([200, "three"]);
    expect(revalidated.etag).not.toBe(two.etag);
    // Unchanged content still revalidates.
    expect((await page({ "If-None-Match": revalidated.etag })).status).toBe(304);
  });

  it("still serves download URLs minted before URLs named files (they name the object)", async () => {
    const org = await setupOrg("legacy-token");
    const { databaseId, dbStub } = await org.createDatabase("legacy");
    const assetId = await intentUpload(dbStub, org.owner, "legacy.txt", enc.encode(`legacy ${CANARY}`));
    const [row] = await assetRows(dbStub);
    const token = await sealJson(env, "asset-download", { v: 2, org: org.orgId, db: databaseId, key: row!.object_key, exp: Date.now() + 60_000 });
    expect(assetId).toBe(row!.id);
    expect(await download(`${ORIGIN}/v1/assets/get/${token}`)).toMatchObject({ status: 200, text: `legacy ${CANARY}` });
  });

  it("discards an upload whose file expired while it streamed, and says to create a new intent", async () => {
    const org = await setupOrg("upload-in-flight");
    const { databaseId, dbStub } = await org.createDatabase("in-flight");
    const body = enc.encode(`in flight ${CANARY}`);
    const intent = (await dbStub.createAssetIntent(org.owner, { filename: "f.txt", mimeType: "text/plain", sizeBytes: body.byteLength })) as AssetIntentResponse;
    const [before] = await assetRows(dbStub);

    // Asset GC collects the file (its upload window over) while the body streams in. The write runs
    // in the upload request's context, so it reaches the database through a stub made there.
    const proto = Object.getPrototypeOf(env.ASSETS_BUCKET) as R2Bucket;
    const put = proto.put;
    proto.put = async function (this: R2Bucket, key: string, ...rest: unknown[]) {
      if (key === before!.object_key) {
        const stub = env.DATABASE_DO.getByName(doNames.database(org.orgId, databaseId));
        const expiry = await runInDurableObject(stub, (_i, state) =>
          state.storage.sql.exec<{ expires_at: number }>("SELECT expires_at FROM _assets WHERE id = ?", intent.assetId).one().expires_at,
        );
        expect(await runAssetGc(stub, expiry)).toEqual({ deletedAssets: 1 });
      }
      return (put as (...a: unknown[]) => Promise<R2Object>).call(this, key, ...rest);
    } as R2Bucket["put"];
    let res: { status: number; text: string };
    try {
      const r = await SELF.fetch(absolute(intent.uploadUrl!), { method: "PUT", headers: intent.uploadHeaders, body });
      res = { status: r.status, text: await r.text() };
    } finally {
      proto.put = put;
    }
    expect([res.status, (JSON.parse(res.text) as { error: unknown }).error]).toEqual([
      404,
      expect.objectContaining({ code: "NOT_FOUND", hint: expect.stringContaining("new upload intent") }),
    ]);
    // Nothing of the upload stays in storage, and no file names it.
    expect(await rawRead(before!.object_key)).toBeNull();
    expect(await assetRows(dbStub)).toEqual([]);
  });

  it("keeps a file an earlier upload stored when a repeated upload of it fails", async () => {
    const org = await setupOrg("repeat-upload");
    const { dbStub } = await org.createDatabase("repeat");
    const body = enc.encode(`first ${CANARY}`);
    const intent = (await dbStub.createAssetIntent(org.owner, { filename: "f.txt", mimeType: "text/plain", sizeBytes: body.byteLength })) as AssetIntentResponse;
    expect((await SELF.fetch(absolute(intent.uploadUrl!), { method: "PUT", headers: intent.uploadHeaders, body })).status).toBe(200);
    // The same URL again, with a body shorter than announced (no Content-Length: it streams).
    const short = new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode("short"));
        controller.close();
      },
    });
    const repeated = await SELF.fetch(absolute(intent.uploadUrl!), {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: short,
      duplex: "half",
    } as RequestInit);
    expect(repeated.status).toBe(400);
    await dbStub.createRecord(org.owner, "files", { file: { $asset: intent.assetId } }, { id: "r" });
    expect((await download(await downloadUrl(dbStub, org.owner, "files/r", "file"))).text).toBe(`first ${CANARY}`);
  });

  it("never lets an upload URL change a file's bytes once uploaded, even one racing the commit", async () => {
    const org = await setupOrg("race-commit");
    const { databaseId, dbStub } = await org.createDatabase("race");
    const first = enc.encode(`first ${CANARY}`);
    const intent = (await dbStub.createAssetIntent(org.owner, { filename: "f.html", mimeType: "text/plain", sizeBytes: first.byteLength })) as AssetIntentResponse;
    const upload = (body: Uint8Array<ArrayBuffer>) =>
      SELF.fetch(absolute(intent.uploadUrl!), { method: "PUT", headers: intent.uploadHeaders, body });
    expect((await upload(first)).status).toBe(200);

    // The same URL again, with other bytes of the same size: it passes the "awaiting its upload"
    // check, and the record commits during the request's write of the file's object.
    const proto = Object.getPrototypeOf(env.ASSETS_BUCKET) as R2Bucket;
    const put = proto.put;
    proto.put = async function (this: R2Bucket, key: string, ...rest: unknown[]) {
      if (key.includes(intent.assetId)) {
        proto.put = put;
        const stub = env.DATABASE_DO.getByName(doNames.database(org.orgId, databaseId));
        await stub.createRecord(org.owner, "files", { file: { $asset: intent.assetId } }, { id: "r" });
      }
      return (put as (...a: unknown[]) => Promise<R2Object>).call(this, key, ...rest);
    } as R2Bucket["put"];
    let res: Response;
    try {
      res = await upload(enc.encode(`other ${CANARY}`));
    } finally {
      proto.put = put;
    }
    expect([res.status, (JSON.parse(await res.text()) as { error: { code: string } }).error.code]).toEqual([404, "NOT_FOUND"]);
    expect((await download(await downloadUrl(dbStub, org.owner, "files/r", "file"))).text).toBe(`first ${CANARY}`);
    // Once committed, the URL is refused up front.
    expect((await upload(enc.encode(`later ${CANARY}`))).status).toBe(404);
    expect((await download(await downloadUrl(dbStub, org.owner, "files/r", "file"))).text).toBe(`first ${CANARY}`);
  });

  it("copies files between databases and organizations, each stored under the copy's own key", async () => {
    const orgA = await setupOrg("copy-a");
    const orgB = await setupOrg("copy-b");
    const source = async (org: Org, label: string) => {
      const { databaseId, dbStub } = await org.createDatabase(label);
      const assetId = await intentUpload(dbStub, org.owner, "copied.txt", enc.encode(`copied from ${label} ${CANARY}`));
      await dbStub.createRecord(org.owner, "files", { file: { $asset: assetId } }, { id: "c" });
      await setDatabaseTemplate(env, org.orgId, databaseId, { title: label, description: "copy source" }, "public");
      return databaseId;
    };
    const expectCopied = async (org: Org, from: Org, fromDb: string, label: string) => {
      const meta = await createDatabase(env, org.owner, { name: "copy", template: `${from.orgId}/${fromDb}` });
      const copy = env.DATABASE_DO.getByName(doNames.database(org.orgId, meta.id));
      expect((await download(await downloadUrl(copy, org.owner, "files/c", "file"))).text).toBe(`copied from ${label} ${CANARY}`);
      const [row] = await assetRows(copy);
      expect(row!.object_key_id).toBe(await currentKeyId(copy));
      await expectUnreadableWithoutItsKey(row!.object_key);
    };
    await expectCopied(orgB, orgA, await source(orgA, "org-a-src"), "org-a-src");
    await expectCopied(orgA, orgB, await source(orgB, "org-b-src"), "org-b-src");

    // A clone: its own data key, so its own object keys.
    const { databaseId: srcDb, dbStub: srcStub } = await orgB.createDatabase("clone-src");
    const assetId = await proxyUpload(orgB, srcDb, "c.txt", "text/plain", `cloned ${CANARY}`);
    await srcStub.createRecord(orgB.owner, "files", { file: { $asset: assetId } }, { id: "c" });
    const clone = await cloneDatabase(env, orgB.owner, { databaseId: srcDb });
    const cloneStub = env.DATABASE_DO.getByName(doNames.database(orgB.orgId, clone.database.id));
    expect((await download(await downloadUrl(cloneStub, orgB.owner, "files/c", "file"))).text).toBe(`cloned ${CANARY}`);
    const [sourceRow] = await assetRows(srcStub);
    const [cloneRow] = await assetRows(cloneStub);
    expect(cloneRow!.object_key_id).not.toBe(sourceRow!.object_key_id);
    expect(fakeSsec.keys.get(cloneRow!.object_key)).not.toBe(fakeSsec.keys.get(sourceRow!.object_key));
  });

  it("stores SQLite records, indexes, logs, and checkpoints in plain text while keeping R2 assets encrypted", async () => {
    const org = await setupOrg("plaintext-sqlite-encrypted-assets");
    const { databaseId, dbStub } = await org.createDatabase("mixed");
    const assetId = await proxyUpload(org, databaseId, "secret-notes.txt", "text/plain", `file ${CANARY}`);
    await dbStub.rulesApply(org.owner, {
      rules: "match /{doc=**} { allow read, write: if true; }",
      indexedFields: [{ match: "notes/{id}", fields: ["tag"] }],
      fullTextFields: [{ match: "notes/{id}", fields: ["body"] }],
    });
    await dbStub.createRecord(org.owner, "notes", { tag: "alpha", body: "hello world", file: { $asset: assetId } }, { id: "n1" });
    const cp = await dbStub.createCheckpoint(org.owner, "plain-label");

    const stored = await runInDurableObject(dbStub, (_i, state) => ({
      record: state.storage.sql.exec<{ data_json: SqlStorageValue }>("SELECT data_json FROM _records WHERE path = 'notes/n1'").one().data_json,
      index: state.storage.sql.exec<{ val_type: number; val_text: string | null }>("SELECT val_type, val_text FROM _index_entries WHERE record_path = 'notes/n1'").one(),
      asset: state.storage.sql.exec<{ filename: SqlStorageValue; object_key: string; object_key_id: string | null }>("SELECT filename, object_key, object_key_id FROM _assets WHERE id = ?", assetId).one(),
      checkpointLabel: state.storage.sql.exec<{ label: SqlStorageValue }>("SELECT label FROM _checkpoints WHERE checkpoint_id = ?", cp.checkpointId).one().label,
      checkpointPart: state.storage.sql.exec<{ data: SqlStorageValue }>("SELECT data FROM _checkpoint_parts WHERE checkpoint_id = ? AND part = 0", cp.checkpointId).one().data,
    }));

    expect(typeof stored.record).toBe("string");
    expect(JSON.parse(stored.record as string)).toMatchObject({ tag: "alpha", body: "hello world" });
    expect(stored.index).toEqual({ val_type: 2, val_text: "alpha" });
    expect(stored.asset.filename).toBe("secret-notes.txt");
    expect(stored.checkpointLabel).toBe("plain-label");
    expect(typeof stored.checkpointPart).toBe("string");
    expect(stored.asset.object_key_id).toBe(await currentKeyId(dbStub));
    await expectUnreadableWithoutItsKey(stored.asset.object_key);
  });

  it("superadminRewritePlaintext decrypts legacy sealed SQLite rows and checkpoint parts while keeping R2 assets encrypted", async () => {
    const { createCipheriv, randomBytes } = await import("node:crypto");
    const org = await setupOrg("rewrite-plaintext");
    const { databaseId, dbStub } = await org.createDatabase("rewrite");
    const assetId = await proxyUpload(org, databaseId, "sealed-name.txt", "text/plain", `asset ${CANARY}`);
    await dbStub.rulesApply(org.owner, {
      rules: "match /{doc=**} { allow read, write: if true; }",
      indexedFields: [{ match: "notes/{id}", fields: ["tag"] }],
    });
    await dbStub.createRecord(org.owner, "notes", { tag: "alpha", body: "legacy secret", file: { $asset: assetId } }, { id: "n1" });
    const cp = await dbStub.createCheckpoint(org.owner, "cp-label");

    // Rewrite stored SQLite rows into legacy v1 AES-256-GCM BLOB envelopes and mark indexes stale.
    await runInDurableObject(dbStub, async (instance, state) => {
      const keyring = (instance as unknown as { keyring: import("../src/dos/database-keyring.ts").DatabaseKeyring }).keyring;
      const key = await keyring.ensureReady();
      const subkey = key.subkeyBytes("records");
      const sealLegacy = (location: string, plaintext: string): ArrayBuffer => {
        const id = enc.encode(key.keyId);
        const head = new Uint8Array(2 + id.byteLength);
        head[0] = 1;
        head[1] = id.byteLength;
        head.set(id, 2);
        const loc = enc.encode(location);
        const aad = new Uint8Array(head.byteLength + loc.byteLength);
        aad.set(head);
        aad.set(loc, head.byteLength);
        const nonce = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", subkey, nonce, { authTagLength: 16 });
        cipher.setAAD(aad);
        const body = cipher.update(enc.encode(plaintext));
        const final = cipher.final();
        const tag = cipher.getAuthTag();
        const out = new Uint8Array(head.byteLength + 12 + body.byteLength + final.byteLength + 16);
        let at = 0;
        for (const p of [head, nonce, body, final, tag]) {
          out.set(p, at);
          at += p.byteLength;
        }
        return out.buffer;
      };
      const sql = state.storage.sql;
      const rec = sql.exec<{ data_json: string }>("SELECT data_json FROM _records WHERE path = 'notes/n1'").one().data_json;
      sql.exec("UPDATE _records SET data_json = ? WHERE path = 'notes/n1'", sealLegacy("_records\u0000data_json\u0000notes/n1", rec));
      sql.exec("UPDATE _assets SET filename = ? WHERE id = ?", sealLegacy(`_assets\u0000filename\u0000${assetId}`, "sealed-name.txt"), assetId);
      const part0 = sql.exec<{ data: string }>("SELECT data FROM _checkpoint_parts WHERE checkpoint_id = ? AND part = 0", cp.checkpointId).one().data;
      sql.exec(
        "UPDATE _checkpoint_parts SET data = ? WHERE checkpoint_id = ? AND part = 0",
        sealLegacy(`_checkpoint_parts\u0000data\u0000${cp.checkpointId}\u00000`, part0),
        cp.checkpointId,
      );
      sql.exec("DELETE FROM _index_entries");
      sql.exec("INSERT OR REPLACE INTO _meta (k, v) VALUES ('index_format', ?)", `3:hmac:${key.keyId}`);
    });

    const first = await dbStub.superadminRewritePlaintext();
    expect(first).toMatchObject({ done: true, rewrittenRows: 2, rewrittenCheckpoints: 1, indexesCurrent: true });
    expect(first.reindexedBatches).toBeGreaterThanOrEqual(1);

    const after = await runInDurableObject(dbStub, (_i, state) => ({
      record: state.storage.sql.exec<{ data_json: SqlStorageValue }>("SELECT data_json FROM _records WHERE path = 'notes/n1'").one().data_json,
      filename: state.storage.sql.exec<{ filename: SqlStorageValue }>("SELECT filename FROM _assets WHERE id = ?", assetId).one().filename,
      part: state.storage.sql.exec<{ data: SqlStorageValue }>("SELECT data FROM _checkpoint_parts WHERE checkpoint_id = ? AND part = 0", cp.checkpointId).one().data,
      index: state.storage.sql.exec<{ val_type: number; val_text: string | null }>("SELECT val_type, val_text FROM _index_entries WHERE record_path = 'notes/n1'").one(),
      objectKey: state.storage.sql.exec<{ object_key: string }>("SELECT object_key FROM _assets WHERE id = ?", assetId).one().object_key,
    }));
    expect(typeof after.record).toBe("string");
    expect(JSON.parse(after.record as string)).toMatchObject({ tag: "alpha", body: "legacy secret" });
    expect(after.filename).toBe("sealed-name.txt");
    expect(typeof after.part).toBe("string");
    expect(after.index).toEqual({ val_type: 2, val_text: "alpha" });
    await expectUnreadableWithoutItsKey(after.objectKey);
    expect((await download(await downloadUrl(dbStub, org.owner, "notes/n1", "file"))).text).toBe(`asset ${CANARY}`);

    // Second call is an idempotent no-op.
    expect(await dbStub.superadminRewritePlaintext()).toEqual({
      done: true,
      rewrittenRows: 0,
      rewrittenCheckpoints: 0,
      reindexedBatches: 0,
      indexesCurrent: true,
    });
  });

  it("garbage-collects encrypted orphans and expired uploads", async () => {
    const org = await setupOrg("gc");
    const { databaseId, dbStub } = await org.createDatabase("gc");
    const kept = await proxyUpload(org, databaseId, "kept.txt", "text/plain", "kept");
    const orphan = await proxyUpload(org, databaseId, "orphan.txt", "text/plain", "orphan");
    const expired = await intentUpload(dbStub, org.owner, "expired.txt", enc.encode("never attached"));
    await dbStub.createRecord(org.owner, "files", { file: { $asset: kept } }, { id: "kept" });
    await dbStub.createRecord(org.owner, "files", { file: { $asset: orphan } }, { id: "orphan" });
    await dbStub.deleteRecord(org.owner, "files/orphan");
    const rows = await assetRows(dbStub);
    const objectOf = (id: string) => rows.find((r) => r.id === id)!.object_key;
    expect(rows.find((r) => r.id === orphan)?.status).toBe("orphan");
    await expectUnreadableWithoutItsKey(objectOf(orphan));
    await expectUnreadableWithoutItsKey(objectOf(expired));

    // The orphan is kept for the whole restore window; the upload no record committed goes when it expires.
    expect(await runAssetGc(dbStub, Date.now() + 2 * 60 * 60_000)).toEqual({ deletedAssets: 1 });
    expect(await runAssetGc(dbStub, Date.now() + RESTORE_WINDOW_MS + 60_000)).toEqual({ deletedAssets: 1 });
    expect((await assetRows(dbStub)).map((r) => r.id)).toEqual([kept]);
    expect(await rawRead(objectOf(orphan))).toBeNull();
    expect(await rawRead(objectOf(expired))).toBeNull();
    await expectUnreadableWithoutItsKey(objectOf(kept));
    expect((await download(await downloadUrl(dbStub, org.owner, "files/kept", "file"))).text).toBe("kept");
  });
});
