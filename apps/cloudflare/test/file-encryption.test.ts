import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  doNames,
  type AssetIntentResponse,
  type AuthContext,
  type OrgEncryptionConfig,
  type RecordEnvelope,
  RESTORE_WINDOW_MS,
} from "@flamingo/protocol";
import { AssetPresigner } from "@flamingo/core";
import { KEY_REVALIDATE_MS } from "../src/dos/database-keyring.ts";
import type { DatabaseSitePreviewState } from "../src/dos/org-do.ts";
import { R2AssetStore } from "../src/asset-store.ts";
import { mintSandboxToken } from "../src/sites/sandbox-token.ts";
import { sealJson } from "../src/sealed.ts";
import { renderOrServeSitePreview } from "../src/sites/site-preview.ts";
import { cloneDatabase } from "../src/copies.ts";
import { createDatabase, setDatabaseTemplate } from "../src/templates.ts";
import { fakeAws } from "./fake-aws.ts";
import { createFakeLauncher, FAKE_BROWSER, FAKE_PNG_B64 } from "./fake-browser.ts";
import { fakeSsec, useFakeSsec } from "./fake-r2-ssec.ts";
import { sitePreviewObjectKey } from "../src/dos/database-objects.ts";
import {
  advanceKeyringClock,
  dueTasks,
  drainAlarms,
  runScheduledTasksNow,
  runAlarm,
  encryptingOrg,
  ORIGIN,
  rejection,
  restartFromStorage,
  runRewraps,
  setupOrg,
  turnOnCustomerKey,
  useFakeAws,
  type DbStub,
} from "./encryption-helpers.ts";

/**
 * File encryption: a database that encrypts its data stores every object it owns in R2 (files in
 * every state, hosted page files, its site preview) with a customer-supplied key unique to the
 * object, derived from its data key, and serves them only through the Worker.
 *
 * The local R2 simulator ignores customer keys, so `useFakeSsec` enforces them on the binding (see
 * fake-r2-ssec.ts): "unreadable without the key" below means the object was written with a key
 * and the binding refuses a read without that exact key, which is what real R2 does with SSE-C.
 * The simulator itself still stores the bytes in plaintext.
 */

useFakeAws();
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
  it("stores every object of an encrypting database under its own key, through every write path", async () => {
    const org = await encryptingOrg("paths");
    const { databaseId, dbStub } = await org.createDatabase("paths");
    await populate(org, databaseId, dbStub);

    // Inline upload (assets_upload with contentBase64).
    const inline = await org.mcp<{ assetId: string }>("assets_upload", {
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

  it("serves downloads identically for encrypting and plain databases (ranges, conditional requests)", async () => {
    const summarize = async (org: Org, label: string) => {
      const { dbStub } = await org.createDatabase(label);
      const assetId = await intentUpload(dbStub, org.owner, "digits.txt", enc.encode("0123456789abcdef"));
      await dbStub.createRecord(org.owner, "files", { file: { $asset: assetId } }, { id: "d" });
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
      const emptyId = await intentUpload(dbStub, org.owner, "empty.txt", new Uint8Array(new ArrayBuffer(0)));
      await dbStub.createRecord(org.owner, "files", { file: { $asset: emptyId } }, { id: "empty" });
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
    const { cacheControl: encryptedCaching, ...encrypted } = await summarize(await encryptingOrg("downloads-enc"), "enc");
    const { cacheControl: plainCaching, ...plain } = await summarize(await setupOrg("downloads-plain"), "plain");
    // Browsers revalidate an encrypting database's files on every use (revoking its key must reach
    // them too); a plain database's are cached for a while.
    expect(encryptedCaching).toEqual(Array(3).fill("private, no-cache"));
    expect(plainCaching).toEqual(Array(3).fill("private, max-age=300"));
    expect(encrypted).toEqual(plain);
    expect(encrypted).toEqual({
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

  it("answers every missing object of an encrypting database with the canonical error envelope", async () => {
    const org = await encryptingOrg("missing-objects");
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

  it("has browsers revalidate an encrypting database's pages and site preview on every use, and keeps a plain database's caching", async () => {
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
    expect(await caching(await encryptingOrg("caching-enc"), "enc")).toEqual({
      home: "private, no-store",
      cached: "private, no-cache",
      revalidated: [304, "private, no-cache"],
      preview: ["private, no-cache", "private, no-cache"],
      previewNotModified: [304, "private, no-cache"],
    });
    expect(await caching(await setupOrg("caching-plain"), "plain")).toEqual({
      home: "private, no-store",
      cached: "private, max-age=600",
      revalidated: [304, "private, max-age=600"],
      preview: Array(2).fill("private, max-age=300, stale-while-revalidate=3600"),
      previewNotModified: [304, "private, max-age=300, stale-while-revalidate=3600"],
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

  it("never hands out a direct storage URL for an encrypting database, even with presigning credentials", async () => {
    /** Give the database's asset store R2 S3 presigning credentials. */
    const withPresigning = (dbStub: DbStub) =>
      runInDurableObject(dbStub, (instance) => {
        const presigner = new AssetPresigner({
          endpoint: "https://account.r2.cloudflarestorage.com",
          bucket: "flamingo-assets",
          accessKeyId: "AKIDEXAMPLE",
          secretAccessKey: "secret",
        });
        (instance as unknown as { objects: { store: unknown } }).objects.store = new R2AssetStore(env.ASSETS_BUCKET, presigner);
      });
    const intentFor = (dbStub: DbStub, owner: AuthContext) =>
      dbStub.createAssetIntent(owner, { filename: "a.txt", mimeType: "text/plain", sizeBytes: 3 }) as Promise<AssetIntentResponse>;

    // The credentials work: a plain database hands out direct URLs.
    const plain = await setupOrg("presign-plain");
    const { dbStub: plainStub } = await plain.createDatabase("plain");
    await withPresigning(plainStub);
    expect((await intentFor(plainStub, plain.owner)).uploadUrl).toMatch(/^https:\/\/account\.r2\.cloudflarestorage\.com\/flamingo-assets\/.*X-Amz-Signature=/);

    const org = await encryptingOrg("presign-enc");
    const { dbStub } = await org.createDatabase("enc");
    await withPresigning(dbStub);
    const intent = await intentFor(dbStub, org.owner);
    expect(absolute(intent.uploadUrl!)).toMatch(new RegExp(`^${ORIGIN}/v1/assets/put/`));
    expect(intent.uploadUrl).not.toContain("X-Amz");
    const put = await SELF.fetch(absolute(intent.uploadUrl!), { method: "PUT", headers: intent.uploadHeaders, body: "abc" });
    expect(put.status).toBe(200);
    await dbStub.createRecord(org.owner, "files", { file: { $asset: intent.assetId } }, { id: "p" });
    const url = await downloadUrl(dbStub, org.owner, "files/p", "file");
    expect(url).toMatch(new RegExp(`^${ORIGIN}/v1/assets/get/`));
    expect((await download(url)).text).toBe("abc");
  });

  it("serves no file, upload, page or preview once the customer key is revoked", async () => {
    const org = await encryptingOrg("revoked-files");
    const { databaseId, dbStub } = await org.createDatabase("revoked");
    await populate(org, databaseId, dbStub);
    const url = await downloadUrl(dbStub, org.owner, "files/f1", "notes");
    const intent = (await dbStub.createAssetIntent(org.owner, { filename: "late.txt", mimeType: "text/plain", sizeBytes: 4 })) as AssetIntentResponse;
    const token = await mintSandboxToken(env, org.owner, databaseId);

    fakeAws.setKeyState(org.keyArn, "access-revoked");
    // Within the revalidation window the key is still in memory.
    expect((await download(url)).text).toBe(`notes ${CANARY}`);
    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS + 1);

    const expectDenied = async (res: Response) => {
      const text = await res.text();
      expect(res.status).toBe(403);
      expect(JSON.parse(text).error).toMatchObject({
        code: "ENCRYPTION_KEY_ACCESS_DENIED",
        details: { provider: "aws-kms", keyRef: org.keyArn },
      });
      expect(text).not.toContain(CANARY);
    };
    await expectDenied(await SELF.fetch(url));
    await expectDenied(await SELF.fetch(url, { headers: { Range: "bytes=0-3" } }));
    await expectDenied(await SELF.fetch(absolute(intent.uploadUrl!), { method: "PUT", headers: intent.uploadHeaders, body: "late" }));
    await expectDenied(await SELF.fetch(`${ORIGIN}/sandbox/${token}/`));
    await expectDenied(
      await SELF.fetch(`${ORIGIN}/v1/orgs/${org.orgId}/dbs/${databaseId}/assets/upload?filename=x.txt`, {
        method: "POST",
        headers: { Authorization: `Bearer ${org.accessToken}`, "Content-Type": "text/plain" },
        body: "x",
      }),
    );
    await expect(renderPreview(org, databaseId)).rejects.toMatchObject({ code: "ENCRYPTION_KEY_ACCESS_DENIED" });
    // The upload never reached storage.
    const late = (await assetRows(dbStub)).find((r) => r.id === intent.assetId)!;
    expect(await rawRead(late.object_key)).toBeNull();

    fakeAws.setKeyState(org.keyArn, "enabled");
    expect((await download(url)).text).toBe(`notes ${CANARY}`);
  });

  it("re-encrypts the files and preview of a database when encryption is turned on, losing nothing", async () => {
    const org = await setupOrg("migrate-files");
    const { databaseId, dbStub } = await org.createDatabase("migrate");
    await populate(org, databaseId, dbStub);
    // Enough files for several batches.
    const many: Record<string, { $asset: string }> = {};
    for (let i = 0; i < 30; i++) many[`f${i}`] = { $asset: await proxyUpload(org, databaseId, `f${i}.txt`, "text/plain", `file ${i} ${CANARY}`) };
    await dbStub.createRecord(org.owner, "files", many, { id: "many" });
    const before = await assetRows(dbStub);
    expect(before.every((r) => r.object_key_id === null)).toBe(true);
    expect(fakeSsec.keys.size).toBe(0);
    const plainPreview = (await previewState(org, databaseId))!;
    expect(plainPreview.sitePreviewKeyId).toBeNull();
    expect(await rawRead(plainPreview.sitePreviewKey!)).toEqual({ text: atob(FAKE_PNG_B64) });

    const token = await mintSandboxToken(env, org.owner, databaseId);
    const everythingReads = async () => {
      expect((await download(await downloadUrl(dbStub, org.owner, "files/f1", "notes"))).text).toBe(`notes ${CANARY}`);
      expect((await download(await downloadUrl(dbStub, org.owner, "files/many", "f29"))).text).toBe(`file 29 ${CANARY}`);
      expect(await (await SELF.fetch(`${ORIGIN}/sandbox/${token}/`)).text()).toContain(`page ${CANARY}`);
    };

    await turnOnCustomerKey(org);
    await everythingReads();
    const pendingReport = async () => ((await org.mcp("org_encryption_get")).body as OrgEncryptionConfig).dataEncryption.pending;

    // Interrupt a batch: one object's encrypted copy fails to write.
    const proto = Object.getPrototypeOf(env.ASSETS_BUCKET) as R2Bucket;
    const put = proto.put;
    const victim = before[3]!;
    let failures = 0;
    proto.put = function (this: R2Bucket, key: string, ...rest: unknown[]) {
      if (key.startsWith(`${victim.object_key}.`) && failures === 0) {
        failures++;
        return Promise.reject(new Error("We encountered an internal error. Please try again."));
      }
      return (put as (...a: unknown[]) => Promise<R2Object>).call(this, key, ...rest);
    } as R2Bucket["put"];
    try {
      for (let round = 0; round === 0 || (await pendingReport()).length > 0; round++) {
        expect(round).toBeLessThan(20);
        await runAlarm(dbStub);
        await everythingReads();
        if (round === 0) expect(await pendingReport()).toEqual([expect.objectContaining({ databaseId, remainingRows: expect.any(Number) })]);
        // A failed batch is retried after a pause: let it run now.
        await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("UPDATE _scheduled_tasks SET run_at = 0 WHERE kind = 'encrypt_data'"));
      }
      expect(failures).toBe(1);
    } finally {
      proto.put = put;
    }
    await drainAlarms(dbStub);
    expect((await org.mcp("org_encryption_get")).body).toMatchObject({ status: "active", dataEncryption: { pending: [] } });

    const keyId = await currentKeyId(dbStub);
    const after = await assetRows(dbStub);
    expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id));
    for (const row of after) {
      expect(row.object_key_id).toBe(keyId);
      await expectUnreadableWithoutItsKey(row.object_key);
    }
    await everythingReads();

    // The old plaintext objects go after their grace period, even across a restart.
    const queued = () =>
      runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("SELECT object_key FROM _object_deletes").toArray().length);
    expect(await queued()).toBe(before.length);
    await restartFromStorage(dbStub, () => undefined);
    await runAssetGc(dbStub, Date.now() + 2 * 60 * 60_000);
    expect(await queued()).toBe(0);
    for (const row of before) expect(await rawRead(row.object_key)).toBeNull();

    // The plaintext preview is gone; the next one is rendered and stored encrypted.
    expect(await rawRead(plainPreview.sitePreviewKey!)).toBeNull();
    expect((await previewState(org, databaseId))?.sitePreviewKey).toBeNull();
    expect((await renderPreview(org, databaseId)).headers.get("X-Site-Preview-Cache")).toBe("MISS");
    const encryptedPreview = (await previewState(org, databaseId))!;
    expect(encryptedPreview.sitePreviewKeyId).toBe(keyId);
    await expectUnreadableWithoutItsKey(encryptedPreview.sitePreviewKey!);

    // Repeating the migration changes nothing and loses nothing.
    await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("INSERT OR REPLACE INTO _meta (k, v) VALUES ('file_encryption', '1')"));
    await runInDurableObject(dbStub, (_i, state) =>
      state.storage.sql.exec("INSERT OR REPLACE INTO _scheduled_tasks (id, kind, run_at) VALUES ('encrypt_data', 'encrypt_data', 0)"),
    );
    await drainAlarms(dbStub);
    expect(await assetRows(dbStub)).toEqual(after);
    await everythingReads();
    expect((await previewState(org, databaseId))?.sitePreviewKey).toBe(encryptedPreview.sitePreviewKey);
  });

  it("keeps download and upload URLs issued before re-encryption working", async () => {
    const org = await setupOrg("urls-across-switch");
    const { dbStub } = await org.createDatabase("urls");
    const assetId = await intentUpload(dbStub, org.owner, "kept.txt", enc.encode(`kept ${CANARY}`));
    await dbStub.createRecord(org.owner, "files", { file: { $asset: assetId } }, { id: "k" });
    const url = await downloadUrl(dbStub, org.owner, "files/k", "file");
    const later = enc.encode(`later ${CANARY}`);
    const intent = (await dbStub.createAssetIntent(org.owner, { filename: "later.txt", mimeType: "text/plain", sizeBytes: later.byteLength })) as AssetIntentResponse;
    const [, pendingBefore] = await assetRows(dbStub);

    await turnOnCustomerKey(org);
    await drainAlarms(dbStub);
    const [keptAfter, pendingAfter] = await assetRows(dbStub);
    expect(keptAfter!.object_key_id).not.toBeNull();
    expect(pendingAfter!.object_key).not.toBe(pendingBefore!.object_key);

    // The URL names the file, not its object: it follows the file to its encrypted object.
    expect(await download(url)).toMatchObject({ status: 200, text: `kept ${CANARY}` });
    const put = await SELF.fetch(absolute(intent.uploadUrl!), { method: "PUT", headers: intent.uploadHeaders, body: later });
    expect(put.status).toBe(200);
    await expectUnreadableWithoutItsKey(pendingAfter!.object_key);
    expect(await rawRead(pendingBefore!.object_key)).toBeNull();
    await dbStub.createRecord(org.owner, "files", { file: { $asset: intent.assetId } }, { id: "l" });
    expect((await download(await downloadUrl(dbStub, org.owner, "files/l", "file"))).text).toBe(`later ${CANARY}`);
  });

  it("keeps an upload acknowledged while re-encryption was switching its file to an encrypted object", async () => {
    const org = await setupOrg("upload-during-switch");
    const { dbStub } = await org.createDatabase("racing");
    const body = enc.encode(`raced ${CANARY}`);
    const intent = (await dbStub.createAssetIntent(org.owner, { filename: "raced.txt", mimeType: "text/plain", sizeBytes: body.byteLength })) as AssetIntentResponse;
    const [pending] = await assetRows(dbStub);
    await turnOnCustomerKey(org);

    // Re-encryption reads the file's object (none yet); the upload then lands under that name and is
    // acknowledged, before re-encryption gets to switch the file to its encrypted object.
    type Internals = { objects: { store: R2AssetStore } };
    const uploads: number[] = [];
    await runInDurableObject(dbStub, (instance) => {
      const store = (instance as unknown as Internals).objects.store;
      const get = store.get.bind(store);
      store.get = (async (ref, options) => {
        const read = await get(ref, options);
        if (ref.objectKey === pending!.object_key && uploads.length === 0) {
          const put = await SELF.fetch(absolute(intent.uploadUrl!), { method: "PUT", headers: intent.uploadHeaders, body });
          uploads.push(put.status);
        }
        return read;
      }) as typeof store.get;
    });
    await drainAlarms(dbStub);
    expect(uploads).toEqual([200]);

    // The file kept its bytes: it was re-encrypted with them, and it commits and downloads.
    const [row] = await assetRows(dbStub);
    expect(row!.object_key_id).toBe(await currentKeyId(dbStub));
    await expectUnreadableWithoutItsKey(row!.object_key);
    await dbStub.createRecord(org.owner, "files", { file: { $asset: intent.assetId } }, { id: "r" });
    expect(await download(await downloadUrl(dbStub, org.owner, "files/r", "file"))).toMatchObject({ status: 200, text: `raced ${CANARY}` });
    expect((await org.mcp("org_encryption_get")).body.status).toBe("active");
  });

  it("still serves download URLs minted before URLs named files (they name the object)", async () => {
    const org = await encryptingOrg("legacy-token");
    const { databaseId, dbStub } = await org.createDatabase("legacy");
    const assetId = await intentUpload(dbStub, org.owner, "legacy.txt", enc.encode(`legacy ${CANARY}`));
    const [row] = await assetRows(dbStub);
    const token = await sealJson(env, "asset-download", { v: 2, org: org.orgId, db: databaseId, key: row!.object_key, exp: Date.now() + 60_000 });
    expect(assetId).toBe(row!.id);
    expect(await download(`${ORIGIN}/v1/assets/get/${token}`)).toMatchObject({ status: 200, text: `legacy ${CANARY}` });
  });

  it("discards an upload whose file moved to an encrypted object while it streamed, and says to upload again", async () => {
    const org = await setupOrg("upload-in-flight");
    const { databaseId, dbStub } = await org.createDatabase("in-flight");
    const body = enc.encode(`in flight ${CANARY}`);
    const intent = (await dbStub.createAssetIntent(org.owner, { filename: "f.txt", mimeType: "text/plain", sizeBytes: body.byteLength })) as AssetIntentResponse;
    const [before] = await assetRows(dbStub);
    await turnOnCustomerKey(org);

    // The migration runs (and moves the file awaiting its upload) while the body streams in. The
    // write runs in the upload request's context, so it reaches the database through a stub made there.
    const proto = Object.getPrototypeOf(env.ASSETS_BUCKET) as R2Bucket;
    const put = proto.put;
    proto.put = async function (this: R2Bucket, key: string, ...rest: unknown[]) {
      if (key === before!.object_key) await drainAlarms(env.DATABASE_DO.getByName(doNames.database(org.orgId, databaseId)));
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
      409,
      expect.objectContaining({ code: "VERSION_CONFLICT", details: { assetId: intent.assetId, reason: "upload_target_moved" }, hint: expect.stringContaining("new upload intent") }),
    ]);
    // Nothing stays in plaintext; the file still awaits its upload, now under its key.
    expect(await rawRead(before!.object_key)).toBeNull();
    const [after] = await assetRows(dbStub);
    expect(after).toMatchObject({ status: "staging", object_key_id: expect.any(String) });
    expect(await rawRead(after!.object_key)).toBeNull();
  });

  it("keeps a file an earlier upload stored when a repeated upload of it fails", async () => {
    const org = await encryptingOrg("repeat-upload");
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
    for (const org of [await encryptingOrg("race-commit-enc"), await setupOrg("race-commit-plain")]) {
      const { databaseId, dbStub } = await org.createDatabase("race");
      const first = enc.encode(`first ${CANARY}`);
      const intent = (await dbStub.createAssetIntent(org.owner, { filename: "f.html", mimeType: "text/plain", sizeBytes: first.byteLength })) as AssetIntentResponse;
      const upload = (body: Uint8Array<ArrayBuffer>) =>
        SELF.fetch(absolute(intent.uploadUrl!), { method: "PUT", headers: intent.uploadHeaders, body });
      expect((await upload(first)).status).toBe(200);

      // The same URL again, with other bytes of the same size: it passes the "awaiting its upload"
      // check, and the record commits while its body streams in.
      const [row] = await assetRows(dbStub);
      const proto = Object.getPrototypeOf(env.ASSETS_BUCKET) as R2Bucket;
      const put = proto.put;
      proto.put = async function (this: R2Bucket, key: string, ...rest: unknown[]) {
        if (key === row!.object_key) {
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
    }
  });

  it("binds a direct upload URL to creating the object, so it cannot replace an uploaded file", async () => {
    const presigner = new AssetPresigner({
      endpoint: "https://account.r2.cloudflarestorage.com",
      bucket: "flamingo-assets",
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "secret",
    });
    const signed = await new R2AssetStore(env.ASSETS_BUCKET, presigner).presignPut(
      { objectKey: "orgs/o/dbs/d/assets/a", encryption: null },
      { contentType: "text/plain", contentLength: 3 },
    );
    expect(signed!.headers).toMatchObject({ "If-None-Match": "*" });
    // The condition is signed: a request without it (which could overwrite) fails the signature.
    expect(new URL(signed!.url).searchParams.get("X-Amz-SignedHeaders")!.split(";")).toContain("if-none-match");
  });

  it("refuses to roll back to a checkpoint taken before re-encryption finished, whose rows name deleted plaintext objects", async () => {
    const org = await setupOrg("rollback-reencrypting");
    const { databaseId, dbStub } = await org.createDatabase("rollback");
    const assetId = await proxyUpload(org, databaseId, "a.txt", "text/plain", `rolled ${CANARY}`);
    await dbStub.createRecord(org.owner, "files", { file: { $asset: assetId } }, { id: "a" });
    const plain = await dbStub.createCheckpoint(org.owner, "plain");
    await turnOnCustomerKey(org);
    // Encrypting, but its file is still the plaintext object: re-encryption deletes that object later.
    const during = await dbStub.createCheckpoint(org.owner, "during re-encryption");
    await drainAlarms(dbStub);
    const after = await dbStub.createCheckpoint(org.owner, "after");

    expect(await rejection(dbStub.rollbackToCheckpoint(org.owner, during.checkpointId))).toMatchObject({
      code: "INVALID_QUERY",
      details: { checkpointId: during.checkpointId, reason: "checkpoint_during_reencryption" },
    });
    expect(await rejection(dbStub.rollbackToCheckpoint(org.owner, plain.checkpointId))).toMatchObject({
      details: { reason: "checkpoint_before_encryption" },
    });
    // A checkpoint that recorded nothing counts as from before.
    await runInDurableObject(dbStub, (_i, state) =>
      state.storage.sql.exec("UPDATE _checkpoints SET encryption_state = NULL WHERE checkpoint_id = ?", after.checkpointId),
    );
    expect(await rejection(dbStub.rollbackToCheckpoint(org.owner, after.checkpointId))).toMatchObject({
      details: { reason: "checkpoint_before_encryption" },
    });
    await runInDurableObject(dbStub, (_i, state) =>
      state.storage.sql.exec("UPDATE _checkpoints SET encryption_state = 'encrypted' WHERE checkpoint_id = ?", after.checkpointId),
    );
    await dbStub.rollbackToCheckpoint(org.owner, after.checkpointId);
    expect((await download(await downloadUrl(dbStub, org.owner, "files/a", "file"))).text).toBe(`rolled ${CANARY}`);
  });

  it("leaves a committed file whose object is missing as it is, and reports it, instead of re-encrypting it into nothing", async () => {
    const org = await setupOrg("missing-source");
    const { databaseId, dbStub } = await org.createDatabase("missing-source");
    const lost = await proxyUpload(org, databaseId, "lost.txt", "text/plain", "lost");
    const kept = await proxyUpload(org, databaseId, "kept.txt", "text/plain", `kept ${CANARY}`);
    await dbStub.createRecord(org.owner, "files", { file: { $asset: lost } }, { id: "lost" });
    await dbStub.createRecord(org.owner, "files", { file: { $asset: kept } }, { id: "kept" });
    const [lostBefore] = await assetRows(dbStub);
    await env.ASSETS_BUCKET.delete(lostBefore!.object_key);

    await turnOnCustomerKey(org);
    await drainAlarms(dbStub);
    await runScheduledTasksNow(dbStub);
    const [lostAfter, keptAfter] = await assetRows(dbStub);
    expect(lostAfter).toEqual(lostBefore);
    expect(keptAfter!.object_key_id).not.toBeNull();
    const config = (await org.mcp("org_encryption_get")).body as OrgEncryptionConfig;
    expect(config.status).toBe("encrypting");
    expect(config.dataEncryption.pending).toEqual([
      expect.objectContaining({ databaseId, remainingRows: 1, lastError: expect.stringContaining(lost) }),
    ]);

    // A missing object is not plaintext: with only missing files left, the database counts as
    // encrypted, so its checkpoints can be rolled back to (the file stays reported meanwhile).
    const checkpoint = await dbStub.createCheckpoint(org.owner, "only missing files left");
    const state = await runInDurableObject(dbStub, (_i, s) =>
      s.storage.sql.exec<{ e: string }>("SELECT encryption_state AS e FROM _checkpoints WHERE checkpoint_id = ?", checkpoint.checkpointId).one().e,
    );
    expect(state).toBe("encrypted");
    await dbStub.createRecord(org.owner, "files", { text: "after" }, { id: "after" });
    await dbStub.rollbackToCheckpoint(org.owner, checkpoint.checkpointId);
    expect(await dbStub.getRecord(org.owner, "files/after")).toBeNull();
    await runRewraps(org.orgStub);
    await runScheduledTasksNow(dbStub);
    expect(((await org.mcp("org_encryption_get")).body as OrgEncryptionConfig).dataEncryption.pending).toEqual([
      expect.objectContaining({ databaseId, remainingRows: 1, lastError: expect.stringContaining(lost) }),
    ]);

    // Once the file is gone (its record deleted, the file collected), re-encryption completes.
    await dbStub.deleteRecord(org.owner, "files/lost");
    await runAssetGc(dbStub, Date.now() + RESTORE_WINDOW_MS + 60_000);
    await runScheduledTasksNow(dbStub);
    expect((await org.mcp("org_encryption_get")).body).toMatchObject({ status: "active", dataEncryption: { pending: [] } });
    expect((await download(await downloadUrl(dbStub, org.owner, "files/kept", "file"))).text).toBe(`kept ${CANARY}`);
  });

  it("re-encrypts a file whose plaintext name was chosen before the database started encrypting, even after re-encryption finished", async () => {
    const org = await setupOrg("late-plaintext");
    const { dbStub } = await org.createDatabase("late");
    type Internals = {
      objects: { newAsset(id: string): Promise<{ ref: { objectKey: string; encryption: null }; keyId: null }>; store: R2AssetStore };
      ctx: DurableObjectState;
      insertAssetSync(row: Record<string, unknown>): void;
    };
    const assetId = `ast_${crypto.randomUUID().replaceAll("-", "")}`;
    // A write path chose the object's name and key, and is awaiting its write...
    const object = await runInDurableObject(dbStub, async (instance) => {
      const db = instance as unknown as Internals;
      const chosen = await db.objects.newAsset(assetId);
      await db.objects.store.put(chosen.ref, `late ${CANARY}`, { contentType: "text/plain" });
      return chosen;
    });
    expect(object.keyId).toBeNull();
    // ...while the database starts encrypting and re-encrypts everything it has.
    await turnOnCustomerKey(org);
    await drainAlarms(dbStub);
    expect((await org.mcp("org_encryption_get")).body.status).toBe("active");
    // Then the write registers its plaintext object.
    await runInDurableObject(dbStub, (instance) => {
      const db = instance as unknown as Internals;
      db.ctx.storage.transactionSync(() =>
        db.insertAssetSync({ id: assetId, object, status: "staged_verified", filename: "late.txt", mimeType: "text/plain", sizeBytes: 13 + CANARY.length, sha256: null, expiresAt: Date.now() + 60_000 }),
      );
    });
    expect(await dueTasks(dbStub)).toContain("encrypt_data");
    await drainAlarms(dbStub);
    const [row] = await assetRows(dbStub);
    expect(row!.object_key_id).toBe(await currentKeyId(dbStub));
    await expectUnreadableWithoutItsKey(row!.object_key);
    expect((await org.mcp("org_encryption_get")).body.status).toBe("active");
  });

  it("does not keep a plaintext site preview recorded after the database dropped its plaintext preview", async () => {
    const org = await setupOrg("late-preview");
    const { databaseId, dbStub } = await org.createDatabase("late-preview");
    await populate(org, databaseId, dbStub);
    await dbStub.updateRecord(org.owner, "flamingo:pages/home", { hideChrome: true });
    // The new render's plaintext write waits while the database starts encrypting and finishes re-encrypting.
    const proto = Object.getPrototypeOf(env.ASSETS_BUCKET) as R2Bucket;
    const put = proto.put;
    let turnedOn = false;
    proto.put = async function (this: R2Bucket, key: string, ...rest: unknown[]) {
      if (key.startsWith(`site-previews/${org.orgId}/`) && !turnedOn) {
        turnedOn = true;
        await turnOnCustomerKey(org);
        await drainAlarms(dbStub);
      }
      return (put as (...a: unknown[]) => Promise<R2Object>).call(this, key, ...rest);
    } as R2Bucket["put"];
    try {
      expect((await renderPreview(org, databaseId)).status).toBe(200);
    } finally {
      proto.put = put;
    }
    expect(turnedOn).toBe(true);
    expect((await previewState(org, databaseId))?.sitePreviewKey).toBeNull();
    expect(await rawRead(sitePreviewObjectKey(org.orgId, databaseId))).toBeNull();
  });

  it("copies files between encrypting and plain databases in both directions", async () => {
    const plainOrg = await setupOrg("copy-plain");
    const encOrg = await encryptingOrg("copy-enc");
    const source = async (org: Org, label: string) => {
      const { databaseId, dbStub } = await org.createDatabase(label);
      const assetId = await intentUpload(dbStub, org.owner, "copied.txt", enc.encode(`copied from ${label} ${CANARY}`));
      await dbStub.createRecord(org.owner, "files", { file: { $asset: assetId } }, { id: "c" });
      await setDatabaseTemplate(env, org.orgId, databaseId, { title: label, description: "copy source" }, "public");
      return databaseId;
    };
    const copyInto = async (org: Org, from: Org, fromDb: string) => {
      const meta = await createDatabase(env, org.owner, { name: "copy", template: `${from.orgId}/${fromDb}` });
      return env.DATABASE_DO.getByName(doNames.database(org.orgId, meta.id));
    };

    // Plain into encrypting: stored under the target's key.
    const intoEnc = await copyInto(encOrg, plainOrg, await source(plainOrg, "plain-src"));
    expect((await download(await downloadUrl(intoEnc, encOrg.owner, "files/c", "file"))).text).toBe(`copied from plain-src ${CANARY}`);
    const [encRow] = await assetRows(intoEnc);
    expect(encRow!.object_key_id).toBe(await currentKeyId(intoEnc));
    await expectUnreadableWithoutItsKey(encRow!.object_key);

    // Encrypting into plain: read with the source's key, stored without one.
    const intoPlain = await copyInto(plainOrg, encOrg, await source(encOrg, "enc-src"));
    expect((await download(await downloadUrl(intoPlain, plainOrg.owner, "files/c", "file"))).text).toBe(`copied from enc-src ${CANARY}`);
    const [plainRow] = await assetRows(intoPlain);
    expect(plainRow!.object_key_id).toBeNull();
    expect(await rawRead(plainRow!.object_key)).toEqual({ text: `copied from enc-src ${CANARY}` });

    // A clone of an encrypting database: its own data key, so its own object keys.
    const { databaseId: encDb, dbStub: encStub } = await encOrg.createDatabase("clone-src");
    const assetId = await proxyUpload(encOrg, encDb, "c.txt", "text/plain", `cloned ${CANARY}`);
    await encStub.createRecord(encOrg.owner, "files", { file: { $asset: assetId } }, { id: "c" });
    const clone = await cloneDatabase(env, encOrg.owner, { databaseId: encDb });
    const cloneStub = env.DATABASE_DO.getByName(doNames.database(encOrg.orgId, clone.database.id));
    expect((await download(await downloadUrl(cloneStub, encOrg.owner, "files/c", "file"))).text).toBe(`cloned ${CANARY}`);
    const [sourceRow] = await assetRows(encStub);
    const [cloneRow] = await assetRows(cloneStub);
    expect(cloneRow!.object_key_id).not.toBe(sourceRow!.object_key_id);
    expect(fakeSsec.keys.get(cloneRow!.object_key)).not.toBe(fakeSsec.keys.get(sourceRow!.object_key));
  });

  it("garbage-collects encrypted orphans and expired uploads", async () => {
    const org = await encryptingOrg("gc");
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
