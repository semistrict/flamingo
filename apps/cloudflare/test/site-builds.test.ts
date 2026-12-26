import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createId,
  encodeSiteBuildFiles,
  KEPT_SITE_BUILDS,
  MAX_SITE_BUILD_UPLOAD_BYTES,
  RESTORE_WINDOW_MS,
  type AuthContext,
} from "@flamingo/protocol";
import { rejection, runScheduledTasksNow } from "./encryption-helpers.ts";
import { env } from "./env.ts";
import { useFakeSsec } from "./fake-r2-ssec.ts";
import { MAX_UNPUBLISHED_SITE_BUILDS } from "../src/dos/site-builds.ts";
import { buildFiles, exhaustStorage, large, openSite, type TestSite } from "./site-builds-helper.ts";

useFakeSsec();

const manifest = (site: Record<string, unknown>) => JSON.stringify({ site });
const DAY_MS = 24 * 60 * 60_000;

async function objectKeys(site: TestSite): Promise<string[]> {
  const rows = await site.sql<{ object_key: string }>("SELECT object_key FROM _site_build_contents WHERE object_key IS NOT NULL");
  return rows.map((row) => row.object_key).sort();
}

describe("uploading a build", () => {
  it("shows a build once it is published, and never a part of it", async () => {
    const site = await openSite("upload");
    const files = await buildFiles({ "a.txt": "small", "b.txt": large("big"), "empty.txt": "" });

    const created = await site.create(files);
    expect(created.status).toBe(201);
    expect([...created.body.missing].sort()).toEqual(files.map(({ hash }) => hash).sort());
    const { buildId } = created.body;

    expect(await site.publish(buildId)).toMatchObject({ status: 400, body: { error: { code: "ASSET_NOT_UPLOADED", details: { missing: 3 } } } });
    expect(await site.upload(buildId, files.slice(0, 2))).toEqual({ status: 200, body: { stored: 2 } });
    expect(await site.upload(buildId, files.slice(0, 2))).toEqual({ status: 200, body: { stored: 0 } });
    expect(await site.publish(buildId)).toMatchObject({ body: { error: { code: "ASSET_NOT_UPLOADED", details: { missing: 1 } } } });
    expect(await site.page("a.txt")).toEqual([404, ""]);
    expect(await site.builds()).toEqual({ liveBuildId: null, builds: [] });

    await site.upload(buildId, files.slice(2));
    const published = await site.publish(buildId);
    expect(published).toMatchObject({ status: 200, body: { id: buildId, live: true, fileCount: 3, sourceCommit: "1".repeat(40) } });
    expect(await site.publish(buildId)).toEqual(published);

    expect(await site.page("a.txt")).toEqual([200, "small"]);
    expect(await site.page("b.txt")).toEqual([200, large("big")]);
    expect(await site.page("empty.txt")).toEqual([200, ""]);
    expect(await site.builds()).toEqual({ liveBuildId: buildId, builds: [published.body] });
    expect(await site.gitStatus()).toMatchObject({ refs: [], deploy: { commit: "1".repeat(40), ref: null, buildId } });
  });

  it("takes the same contents, sent at the same time, once", async () => {
    const site = await openSite("parallel");
    const files = await buildFiles({ "a.txt": large("a"), "b.txt": "b" });
    const { buildId } = (await site.create(files)).body;
    const uploads = await Promise.all([1, 2, 3].map(() => site.upload(buildId, files)));
    expect(uploads.reduce((total, { body }) => total + body.stored, 0)).toBe(2);
    await site.publish(buildId);
    expect(await site.page("a.txt")).toEqual([200, large("a")]);
    expect(await site.usedBytes()).toBe(files[0]!.size + files[1]!.size);
  });

  it("asks only for contents no build of the site has", async () => {
    const site = await openSite("dedupe");
    await site.deploy({ "logo.txt": large("logo"), "index.txt": "one" });
    const usedBefore = await site.usedBytes();

    const next = await buildFiles({ "img/logo.txt": large("logo"), "index.txt": "two", "copy.txt": "two" });
    const created = await site.create(next, { force: true });
    expect(created.body.missing).toEqual([next[1]!.hash]);
    await site.upload(created.body.buildId, [next[1]!]);
    await site.publish(created.body.buildId);

    expect(await site.page("img/logo.txt")).toEqual([200, large("logo")]);
    expect(await site.page("copy.txt")).toEqual([200, "two"]);
    expect(await site.page("logo.txt")).toEqual([404, ""]);
    expect(await site.usedBytes()).toBe(usedBefore + 3);
  });

  it("refuses contents that are not what the build lists", async () => {
    const site = await openSite("wrong-contents");
    const [listed, other] = await buildFiles({ "a.txt": "listed", "b.txt": "other!" });
    const { buildId } = (await site.create([listed!])).body;

    const refused = { status: 400, body: { error: { code: "INVALID_QUERY" } } };
    expect(await site.upload(buildId, [{ ...listed!, content: other!.content }])).toMatchObject(refused);
    expect(await site.upload(buildId, [listed!, other!])).toMatchObject(refused);
    expect(await site.post(`/${buildId}/files`, encodeSiteBuildFiles([listed!]).slice(0, -1))).toMatchObject(refused);
    expect(await site.post(`/${buildId}/files`, new Uint8Array(MAX_SITE_BUILD_UPLOAD_BYTES + 1))).toMatchObject({
      status: 413,
      body: { error: { code: "ASSET_TOO_LARGE" } },
    });
    expect((await site.create([listed!])).body.missing).toEqual([listed!.hash]);
  });

  it("refuses a request that names no valid build", async () => {
    const site = await openSite("bad-requests");
    const [file] = await buildFiles({ "a.txt": "a" });
    const refused = { status: 400, body: { error: { code: "INVALID_QUERY" } } };
    expect(await site.create([])).toMatchObject(refused);
    expect(await site.create([{ ...file!, path: "../a.txt" }])).toMatchObject(refused);
    expect(await site.create([file!, file!])).toMatchObject(refused);
    expect(await site.post("", "{")).toMatchObject(refused);
    expect(await site.publish("build_unknown")).toMatchObject({ status: 404, body: { error: { code: "NOT_FOUND" } } });
    const put = await SELF.fetch(site.buildsUrl, { method: "PUT" });
    expect([put.status, put.headers.get("Allow")]).toEqual([405, "GET, POST"]);
  });

  it("says whether a commit has its build: a complete one, with nothing uncommitted in it", async () => {
    const site = await openSite("of-commit");
    const commit = "c".repeat(40);
    const ofCommit = async (of = commit) => {
      const res = await SELF.fetch(`${site.buildsUrl}?commit=${of}`, { headers: { Authorization: `Bearer ${site.org.accessToken}` } });
      return { status: res.status, body: await res.json() };
    };
    const files = await buildFiles({ "a.txt": "a" });
    const { buildId } = (await site.create(files, { sourceCommit: commit, forPush: true, clean: true })).body;
    expect(await ofCommit()).toEqual({ status: 200, body: { buildId: null } });
    await site.upload(buildId, files);
    expect(await ofCommit()).toEqual({ status: 200, body: { buildId } });
    expect(await ofCommit("d".repeat(40))).toEqual({ status: 200, body: { buildId: null } });
    expect(await ofCommit("main")).toMatchObject({ status: 400, body: { error: { code: "INVALID_QUERY" } } });

    // A push takes the newest build of its commit, so an older clean one does not help.
    await site.create(files, { sourceCommit: commit, forPush: true });
    expect(await ofCommit()).toEqual({ status: 200, body: { buildId: null } });
  });

  it("is for whoever may push; members may list the builds", async () => {
    const site = await openSite("permission");
    const { id } = await site.deploy({ "a.txt": "a" });
    expect(await site.post("", "{}", {})).toMatchObject({ status: 401, body: { error: { code: "UNAUTHENTICATED" } } });

    const uid = createId("user");
    const { owner, orgId } = site.org;
    const member: AuthContext = { ...owner, uid, member: { ...owner.member!, id: `mem_${orgId}:${uid}` } };
    const [file] = await buildFiles({ "b.txt": "b" });
    const { path, hash, size } = file!;
    const request = { sourceCommit: "1".repeat(40), force: true, forPush: false, clean: false, settings: {}, files: [{ path, hash, size }] };
    const forbidden = { code: "FORBIDDEN_SCOPE" };
    expect(await rejection(site.dbStub.createSiteBuild(member, request))).toMatchObject(forbidden);
    expect(await rejection(site.dbStub.uploadSiteBuildFiles(member, id, encodeSiteBuildFiles([file!])))).toMatchObject(forbidden);
    expect(await rejection(site.dbStub.siteBuildOfCommit(member, "1".repeat(40)))).toMatchObject(forbidden);
    expect(await rejection(site.dbStub.publishSiteBuild(member, id))).toMatchObject(forbidden);
    expect(await rejection(site.dbStub.publishKeptSiteBuild(member, id))).toMatchObject(forbidden);
    expect(await site.dbStub.listSiteBuilds(member)).toMatchObject({ liveBuildId: id });
  });

  it("stores nothing of an upload the organization has no storage left for", async () => {
    const site = await openSite("full");
    const files = await buildFiles({ "a.txt": large("a"), "b.txt": "b" });
    const { buildId } = (await site.create(files)).body;
    await exhaustStorage(site);
    expect(await site.upload(buildId, files)).toMatchObject({ body: { error: { code: "QUOTA_EXCEEDED" } } });
    expect(await site.publish(buildId)).toMatchObject({ body: { error: { details: { missing: 2 } } } });
    expect(await site.usedBytes()).toBe(0);
  });
});

describe("deploying over what is live", () => {
  it("refuses a build of a commit that does not contain the live one, unless forced", async () => {
    const site = await openSite("stale");
    const first = await site.pushBeforeBuild({ "flamingo.jsonc": manifest({ build: "make" }), "a.txt": "1" });
    const files = await buildFiles({ "a.txt": "built" });
    const slow = (await site.create(files, { sourceCommit: first })).body.buildId;
    await site.upload(slow, files);

    const second = await site.pushBeforeBuild({ "flamingo.jsonc": manifest({ build: "make" }), "a.txt": "2" });
    const live = await site.deploy({ "a.txt": "second" }, { sourceCommit: second });

    const conflict = { status: 409, body: { error: { code: "VERSION_CONFLICT" } } };
    expect(await site.create(files, { sourceCommit: first })).toMatchObject(conflict);
    expect(await site.publish(slow)).toMatchObject(conflict);
    expect((await site.builds()).liveBuildId).toBe(live.id);

    const forced = (await site.create(files, { sourceCommit: first, force: true })).body.buildId;
    expect(await site.publish(forced)).toMatchObject({ status: 200, body: { live: true } });
    expect(await site.page("a.txt")).toEqual([200, "built"]);
  });

  it("takes the push of an older CLI to main whatever is live, after which its build needs force", async () => {
    const site = await openSite("topic");
    const config = { "flamingo.jsonc": manifest({ build: "make" }) };
    await site.pushBeforeBuild(config);
    const topic = await site.push({ ...config, "topic.txt": "" }, "refs/heads/topic");
    const files = await buildFiles({ "a.txt": "topic" });
    const topicBuild = (await site.create(files, { sourceCommit: topic, force: true })).body.buildId;
    await site.upload(topicBuild, files);
    await site.publish(topicBuild);

    const main = await site.pushBeforeBuild({ ...config, "main.txt": "" });
    expect((await site.builds()).liveBuildId).toBe(topicBuild);
    expect(await site.create(files, { sourceCommit: main })).toMatchObject({ status: 409 });
    const { buildId } = (await site.create(files, { sourceCommit: main, force: true })).body;
    expect(await site.publish(buildId)).toMatchObject({ status: 200, body: { live: true } });
  });

  it("goes back to an earlier build, after which the next deploy still works", async () => {
    const site = await openSite("back");
    const config = { "flamingo.jsonc": manifest({ build: "make" }) };
    const first = await site.deploy({ "a.txt": "one" }, { sourceCommit: await site.pushBeforeBuild(config) });
    const second = await site.deploy({ "a.txt": "two" }, { sourceCommit: await site.pushBeforeBuild({ ...config, "b.txt": "" }) });

    const back = await site.goBackTo(first.id);
    expect(back).toMatchObject({ isError: false, body: { id: first.id, live: true } });
    expect(await site.page("a.txt")).toEqual([200, "one"]);
    expect((await site.builds()).builds.map(({ id, live }) => [id, live])).toEqual([
      [second.id, false],
      [first.id, true],
    ]);

    await site.deploy({ "a.txt": "three" }, { sourceCommit: await site.pushBeforeBuild({ ...config, "c.txt": "" }) });
    expect(await site.page("a.txt")).toEqual([200, "three"]);
  });

  it("goes back only to builds that have been live", async () => {
    const site = await openSite("not-live-yet");
    const { buildId } = (await site.create(await buildFiles({ "a.txt": "a" }))).body;
    for (const id of [buildId, "build_unknown"]) {
      expect(await site.goBackTo(id)).toMatchObject({ isError: true, body: { error: { code: "NOT_FOUND" } } });
    }
  });
});

describe("a push after a build", () => {
  it("puts the pushed files live when they are the whole site", async () => {
    const site = await openSite("push-files");
    await site.deploy({ "a.txt": "built" });
    const pushed = await site.push({ "site/a.txt": "pushed" });
    expect(await site.page("a.txt")).toEqual([200, "pushed"]);
    expect(await site.gitStatus()).toMatchObject({ deploy: { commit: pushed, ref: "refs/heads/main", buildId: null } });
    expect(await site.builds()).toMatchObject({ liveBuildId: null, builds: [{ live: false }] });
  });

  it("keeps the build live when it has no site files", async () => {
    const site = await openSite("push-no-site");
    const build = await site.deploy({ "a.txt": "built" });
    await site.push({ "flamingo.jsonc": "{}", "README.md": "hello" });
    expect(await site.page("a.txt")).toEqual([200, "built"]);
    expect((await site.builds()).liveBuildId).toBe(build.id);
  });

  it("does not serve what a deploy leaves out", async () => {
    const site = await openSite("ignored");
    await site.push({
      "flamingo.jsonc": manifest({ dir: "web", ignore: ["*.map", "drafts"] }),
      "web/a.txt": "a",
      "web/a.map": "{}",
      "web/.env": "secret",
      "web/drafts/b.txt": "b",
      "web/node_modules/c.txt": "c",
    });
    expect(await site.page("a.txt")).toEqual([200, "a"]);
    for (const route of ["a.map", ".env", "drafts/b.txt", "node_modules/c.txt"]) {
      expect(await site.page(route), route).toEqual([404, ""]);
    }

    await site.push({ "flamingo.jsonc": manifest({ dir: ".", spa: false }), "a.txt": "top", "package.json": "{}" });
    expect(await site.page("a.txt")).toEqual([200, "top"]);
    expect(await site.page("flamingo.jsonc")).toEqual([404, ""]);
    expect(await site.page("package.json")).toEqual([404, ""]);
  });
});

// What CLIs up to 0.11 do, and `flamingo deploy --allow-dirty` still does when the push alone cannot put the build live.
describe("a push whose build is to follow", () => {
  const source = (text: string) => ({ "site/a.txt": text, "site/source.txt": "not for visitors" });

  it("leaves the live build alone, even when the pushed files could do without one", async () => {
    const site = await openSite("follows-build");
    const build = await site.deploy({ "a.txt": "built" }, { sourceCommit: await site.push({ "README.md": "no site" }) });
    const pushed = await site.pushBeforeBuild(source("pushed"));
    expect(await site.page("a.txt")).toEqual([200, "built"]);
    expect(await site.gitStatus()).toMatchObject({ refs: [{ oid: pushed }], deploy: { buildId: build.id } });

    await site.deploy({ "a.txt": "built again" }, { sourceCommit: pushed });
    expect(await site.page("a.txt")).toEqual([200, "built again"]);
  });

  it("leaves the commit that is live alone, until the build is published", async () => {
    const site = await openSite("follows-commit");
    const live = await site.push({ "site/a.txt": "live" });
    const deployed = (await site.gitStatus()).deploy;

    await site.pushBeforeBuild(source("one"));
    const tip = await site.pushBeforeBuild(source("two"));
    expect(await site.page("a.txt")).toEqual([200, "live"]);
    expect(await site.page("source.txt")).toEqual([404, ""]);
    expect(await site.gitStatus()).toMatchObject({
      refs: [{ name: "refs/heads/main", oid: tip }],
      deploy: { commit: live, ref: null, buildId: null, deployedBy: deployed!.deployedBy },
    });

    await site.deploy({ "a.txt": "built" }, { sourceCommit: tip });
    expect(await site.page("a.txt")).toEqual([200, "built"]);
    expect(await site.page("source.txt")).toEqual([404, ""]);
  });

  it("shows nothing of a site whose first build is still to come", async () => {
    const site = await openSite("follows-nothing");
    const pushed = await site.pushBeforeBuild(source("first"));
    expect(await site.page("a.txt")).toEqual([404, ""]);
    await site.deploy({ "a.txt": "built" }, { sourceCommit: pushed });
    expect(await site.page("a.txt")).toEqual([200, "built"]);
  });

  it("keeps the commit that is live when its branch no longer leads to it", async () => {
    const site = await openSite("follows-force");
    await site.push({ "site/a.txt": large("live") });
    const tip = await site.pushBeforeBuild(source("rewritten"), { force: true });
    await runScheduledTasksNow(site.dbStub);
    expect(await site.page("a.txt")).toEqual([200, large("live")]);

    const files = await buildFiles({ "a.txt": "built" });
    expect(await site.create(files, { sourceCommit: tip })).toMatchObject({ status: 409 });
    expect(await site.create(files, { sourceCommit: tip, force: true })).toMatchObject({ status: 201 });
  });

  it("activates the configuration it brings", async () => {
    const site = await openSite("follows-config");
    const { version } = await site.dbStub.rulesGet(site.org.owner);
    await site.pushBeforeBuild({ ...source("a"), "flamingo.rules": "match /notes/{id} { allow read: if true; }" });
    const active = await site.dbStub.rulesGet(site.org.owner);
    expect(active.version).toBeGreaterThan(version);
    expect(active.rules).toContain("/notes/{id}");
  });

  it("is given up by a later push that needs no build", async () => {
    const site = await openSite("follows-given-up");
    await site.push({ "site/a.txt": "live" });
    await site.pushBeforeBuild(source("never built"));
    expect(await site.page("a.txt")).toEqual([200, "live"]);

    const pushed = await site.push({ "site/a.txt": "pushed" });
    expect(await site.page("a.txt")).toEqual([200, "pushed"]);
    expect(await site.gitStatus()).toMatchObject({ deploy: { commit: pushed, ref: "refs/heads/main", buildId: null } });
  });
});

describe("a commit Flamingo makes", () => {
  it("is recorded as what is live, as a pushed one is", async () => {
    const site = await openSite("own-commit");
    const status = async () => (await site.gitStatus()).deploy;
    const commit = async (files: Record<string, string>, ref?: string) =>
      (await site.dbStub.commitSiteFiles({ files, ref })).commitOid;

    const first = await commit({ "site/a.txt": "first" });
    expect(await status()).toMatchObject({ commit: first, ref: "refs/heads/main", buildId: null });
    await commit({ "site/a.txt": "elsewhere" }, "refs/heads/topic");
    expect(await status()).toMatchObject({ commit: first });

    const build = await site.deploy({ "a.txt": "built" });
    await commit({ "README.md": "no site" });
    expect(await status()).toMatchObject({ buildId: build.id });
    const last = await commit({ "site/a.txt": "last" });
    expect(await status()).toMatchObject({ commit: last, ref: "refs/heads/main", buildId: null });
    expect(await site.page("a.txt")).toEqual([200, "last"]);
  });
});

describe("builds that go", () => {
  it("keeps the builds that were live last, and gives back the storage of the others", async () => {
    const site = await openSite("kept");
    const oldest = await site.deploy({ "shared.txt": large("shared"), "own.txt": large("0") });
    const [oldestKeys, used] = [await objectKeys(site), await site.usedBytes()];
    const deployed: string[] = [];
    for (let i = 1; i <= KEPT_SITE_BUILDS + 1; i++) {
      deployed.unshift((await site.deploy({ "shared.txt": large("shared"), "own.txt": String(i) })).id);
    }

    expect((await site.builds()).builds.map(({ id }) => id)).toEqual(deployed);
    expect(await site.goBackTo(oldest.id)).toMatchObject({ isError: true });
    expect(await site.usedBytes()).toBe(used - large("0").length + deployed.length);

    // A checkpoint may still restore the oldest build, so its object stays until none can.
    const inUse = await objectKeys(site);
    const queued = await site.sql<{ object_key: string; delete_after: number }>("SELECT object_key, delete_after FROM _object_deletes");
    expect(queued.map((row) => row.object_key)).toEqual(oldestKeys.filter((key) => !inUse.includes(key)));
    expect(queued).toHaveLength(1);
    expect(queued[0]!.delete_after).toBeGreaterThan(Date.now() + RESTORE_WINDOW_MS - 60_000);
    expect(await site.page("shared.txt")).toEqual([200, large("shared")]);
  });

  it("deletes an upload nobody published within a day, and nothing another build uses", async () => {
    const site = await openSite("abandoned");
    await site.deploy({ "shared.txt": "shared" });
    const used = await site.usedBytes();
    const files = await buildFiles({ "shared.txt": "shared", "new.txt": large("new") });
    const abandoned = (await site.create(files, { force: true })).body.buildId;
    await site.upload(abandoned, files);
    const recent = (await site.create(files.slice(0, 1), { force: true })).body.buildId;

    await site.sql("UPDATE _site_builds SET created_at = ? WHERE id = ?", new Date(Date.now() - DAY_MS - 1000).toISOString(), abandoned);
    await runScheduledTasksNow(site.dbStub);

    expect(await site.publish(abandoned)).toMatchObject({ status: 404 });
    expect(await site.usedBytes()).toBe(used);
    expect(await site.page("shared.txt")).toEqual([200, "shared"]);
    expect(await site.publish(recent)).toMatchObject({ status: 200 });
  });

  it("deletes the oldest uploads when a site has too many under way", async () => {
    const site = await openSite("too-many");
    await site.deploy({ "shared.txt": "shared" });
    const live = (await site.builds()).liveBuildId;
    const used = await site.usedBytes();
    const files = await buildFiles({ "shared.txt": "shared", "new.txt": large("new") });
    const oldest = (await site.create(files, { force: true })).body.buildId;
    await site.upload(oldest, files);

    const later: string[] = [];
    for (let i = 0; i < MAX_UNPUBLISHED_SITE_BUILDS; i++) {
      later.push((await site.create(files.slice(0, 1), { force: true })).body.buildId);
    }
    expect(await site.publish(oldest)).toMatchObject({ status: 404 });
    expect(await site.usedBytes()).toBe(used);
    expect((await site.builds()).liveBuildId).toBe(live);
    expect(await site.publish(later[0]!)).toMatchObject({ status: 200 });
  });

  it("keeps contents an unfinished upload counts on", async () => {
    const site = await openSite("counted-on");
    await site.deploy({ "a.txt": "counted on" });
    const waiting = await site.create(await buildFiles({ "b.txt": "counted on" }), { force: true });
    expect(waiting.body.missing).toEqual([]);
    for (let i = 0; i <= KEPT_SITE_BUILDS; i++) await site.deploy({ "a.txt": `later ${i}` });
    expect(await site.publish(waiting.body.buildId)).toMatchObject({ status: 200 });
    expect(await site.page("b.txt")).toEqual([200, "counted on"]);
  });

  it("serves a whole build after a checkpoint is restored", async () => {
    const site = await openSite("restored");
    await site.deploy({ "a.txt": large("one"), "b.txt": "one" });
    const checkpoint = await site.dbStub.createCheckpoint(site.org.owner, "one");
    await site.deploy({ "a.txt": large("two"), "b.txt": "two" });
    await site.dbStub.rollbackToCheckpoint(site.org.owner, checkpoint.checkpointId);

    const [status, version] = await site.page("b.txt");
    expect(status).toBe(200);
    expect(await site.page("a.txt")).toEqual([200, large(version)]);
  });

  it("go with their site, whose organization gets the storage back", async () => {
    const site = await openSite("deleted");
    await site.pushBeforeBuild({ "flamingo.jsonc": manifest({ build: "make" }), "source.txt": large("source") });
    await site.deploy({ "a.txt": large("a") });
    const keys = await objectKeys(site);
    expect(await site.usedBytes()).toBeGreaterThan(2 * 70_000);

    await site.org.orgStub.deleteDatabase({ databaseId: site.databaseId, confirmDatabaseId: site.databaseId });
    expect((await site.org.orgStub.getUsageReport()).quota.storageBytesUsed).toBe(0);
    for (const key of keys) expect(await env.ASSETS_BUCKET.get(key)).toBeNull();
  });
});
