import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { runScheduledTasksNow } from "./encryption-helpers.ts";
import { useFakeSsec } from "./fake-r2-ssec.ts";
import { INLINE_CONTENT_MAX_BYTES } from "../src/dos/stored-contents.ts";
import { exhaustStorage, large, openSite, type TestSite } from "./site-builds-helper.ts";

useFakeSsec();

const DEPLOY_REF = "refs/flamingo/deploy";
const settingsFile = (settings: Record<string, unknown>) => ({ ".flamingo-deploy.json": JSON.stringify(settings) });

/** Leave the site as a deploy of CLI 0.7.0 left it before sites had builds. */
async function deployAsBefore(site: TestSite, sourceCommit: string, files: Record<string, string>) {
  const { commitOid } = await site.dbStub.commitSiteFiles({
    ref: DEPLOY_REF,
    files: { ...files, ...settingsFile({ sourceCommit, spa: false, redirects: { "/old": "/a.txt" } }) },
    syncOrg: false,
  });
  for (const [k, v] of Object.entries({
    deploy_commit: sourceCommit,
    deploy_ref: DEPLOY_REF,
    deploy_at: "2026-01-02T03:04:05.000Z",
    deploy_by: "usr_before",
  })) {
    await site.sql("INSERT OR REPLACE INTO _git_meta (k, v) VALUES (?, ?)", k, v);
  }
  return commitOid;
}

describe("a site deployed before there were builds", () => {
  it("serves the same files from a build, whoever comes first, and forgets the ref", async () => {
    const site = await openSite("moves");
    const source = await site.push({ "flamingo.jsonc": JSON.stringify({ site: { build: "make" } }), "site/a.txt": "source" });
    const deployCommit = await deployAsBefore(site, source, { "a.txt": "built", "big.txt": large("big"), "empty.txt": "" });

    const [page, bigPage, refs, status, builds] = await Promise.all([
      site.page("a.txt"),
      site.page("big.txt"),
      site.dbStub.gitInfoRefs(site.org.owner, "git-upload-pack"),
      site.gitStatus(),
      site.builds(),
    ]);
    expect(page).toEqual([200, "built"]);
    expect(bigPage).toEqual([200, large("big")]);
    expect(new TextDecoder().decode(refs.body)).not.toContain(DEPLOY_REF);
    expect(status.refs).toEqual([{ name: "refs/heads/main", oid: source }]);
    expect(builds.builds).toMatchObject([
      { live: true, sourceCommit: source, createdBy: "usr_before", publishedAt: expect.any(String), fileCount: 3 },
    ]);
    expect(status.deploy).toMatchObject({ commit: source, ref: null, buildId: builds.liveBuildId, deployedBy: "usr_before" });
    expect(await site.page("empty.txt")).toEqual([200, ""]);
    expect(await site.page(".flamingo-deploy.json")).toEqual([404, ""]);
    expect(await site.page("no/such/page")).toEqual([404, ""]);

    // Its commit goes too, with the objects only it had.
    await runScheduledTasksNow(site.dbStub);
    const oids = (await site.sql<{ oid: string }>("SELECT oid FROM _git_objects")).map(({ oid }) => oid);
    expect(oids).toContain(source);
    expect(oids).not.toContain(deployCommit);
    expect(await site.page("big.txt")).toEqual([200, large("big")]);
  });

  it("moves even when the organization's storage is used up", async () => {
    const site = await openSite("moves-full");
    const source = await site.push({ "README.md": "source" });
    await deployAsBefore(site, source, { "a.txt": "built", "big.txt": large("big") });
    await exhaustStorage(site);
    expect(await site.page("big.txt")).toEqual([200, large("big")]);
    expect((await site.builds()).builds).toHaveLength(1);
  });

  it("counts what it stored towards what the organization has handed out", async () => {
    const site = await openSite("moves-counted");
    const source = await site.push({ "README.md": "source" });
    await deployAsBefore(site, source, { "a.txt": "built", "big.txt": large("big") });
    expect(await site.page("a.txt")).toEqual([200, "built"]);
    expect(await site.leasedBytesInUse()).toBe(await site.usedBytes());
  });
});

describe("a site that cannot be moved", () => {
  /** A site whose large files cannot be stored, and how often that was tried. */
  async function openUnmovable(label: string) {
    const site = await openSite(label);
    const source = await site.push({ "README.md": "source" });
    await deployAsBefore(site, source, { "a.txt": "before", "big.txt": large("big"), "z.txt": large("z") });
    const storage = { isDown: true, attempts: 0 };
    await runInDurableObject(site.dbStub, (instance) => {
      const { store } = (instance as unknown as { objects: { store: { put(...args: unknown[]): Promise<unknown> } } }).objects;
      const put = store.put;
      store.put = (...args) => {
        const { sizeBytes } = args[2] as { sizeBytes: number };
        if (sizeBytes <= INLINE_CONTENT_MAX_BYTES) return put.apply(store, args);
        storage.attempts += 1;
        return storage.isDown ? Promise.reject(new Error("storage is down")) : put.apply(store, args);
      };
    });
    return { site, source, storage };
  }

  const refNames = async (site: TestSite) => (await site.gitStatus()).refs.map(({ name }) => name);

  function waitForNextAttempt() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61_000);
  }

  let errors: MockInstance<typeof console.error>;
  beforeEach(() => {
    errors = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    errors.mockRestore();
  });

  it("is served as it was, without another attempt for every request, and says why", async () => {
    const { site, storage } = await openUnmovable("stuck");
    expect(await site.page("a.txt")).toEqual([200, "before"]);
    const { attempts } = storage;
    expect(attempts).toBeGreaterThan(0);
    expect(await site.page("big.txt")).toEqual([200, large("big")]);
    expect(await site.page(".flamingo-deploy.json")).toEqual([404, ""]);
    expect(await site.gitStatus()).toMatchObject({ deploy: { buildId: null, deployedBy: "usr_before" } });
    expect(storage.attempts).toBe(attempts);
    expect(errors).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(site.databaseId),
      expect.objectContaining({ message: "storage is down" }),
    );
  });

  it("moves later, with the build it began", async () => {
    const { site, storage } = await openUnmovable("stuck-then-moves");
    await site.page("a.txt");
    const [begun] = await site.sql<{ id: string }>("SELECT id FROM _site_builds");
    expect(begun).toBeDefined();

    storage.isDown = false;
    waitForNextAttempt();
    expect(await site.page("big.txt")).toEqual([200, large("big")]);
    expect(await refNames(site)).toEqual(["refs/heads/main"]);
    expect(await site.sql("SELECT id FROM _site_builds")).toEqual([begun]);
    expect((await site.builds()).liveBuildId).toBe(begun!.id);
  });

  it("takes a build its owner deploys, which stays live", async () => {
    const { site, source, storage } = await openUnmovable("stuck-build");
    await site.deploy({ "a.txt": "after" }, { sourceCommit: source });
    expect(await site.page("a.txt")).toEqual([200, "after"]);
    expect(await refNames(site)).toEqual(["refs/heads/main"]);

    storage.isDown = false;
    waitForNextAttempt();
    expect(await site.page("a.txt")).toEqual([200, "after"]);
  });

  it("takes a push: one that needs a build leaves it as it is, any other goes live", async () => {
    const { site, storage } = await openUnmovable("stuck-push");
    const config = { "flamingo.jsonc": JSON.stringify({ site: { build: "make" } }) };
    await site.push({ ...config, "site/a.txt": "source" });
    await site.pushBeforeBuild({ "site/a.txt": "build to come" });
    expect(await site.page("a.txt")).toEqual([200, "before"]);

    await site.push({ "site/a.txt": "pushed" });
    expect(await site.page("a.txt")).toEqual([200, "pushed"]);
    storage.isDown = false;
    waitForNextAttempt();
    expect(await site.page("a.txt")).toEqual([200, "pushed"]);
    expect(await refNames(site)).toEqual(["refs/heads/main"]);
  });
});

describe("a deploy by CLI 0.7.0", () => {
  it("becomes a build, and its ref is never seen", async () => {
    const site = await openSite("old-cli");
    const first = await site.push({ "README.md": "1" });
    const second = await site.push({ "README.md": "2" });

    await site.push({ "a.txt": "second", ...settingsFile({ sourceCommit: second }) }, DEPLOY_REF);
    expect(await site.page("a.txt")).toEqual([200, "second"]);
    expect((await site.gitStatus()).refs).toEqual([{ name: "refs/heads/main", oid: second }]);

    await expect(site.push({ "a.txt": "first", ...settingsFile({ sourceCommit: first }) }, DEPLOY_REF)).rejects.toThrow(
      /ng refs\/flamingo\/deploy .*not an ancestor/,
    );
    await site.push({ "a.txt": "first", ...settingsFile({ sourceCommit: first, force: true }) }, DEPLOY_REF);
    expect(await site.page("a.txt")).toEqual([200, "first"]);
    expect((await site.builds()).builds.map(({ sourceCommit }) => sourceCommit)).toEqual([first, second]);
  });

  it("leaves an app as its push compiled it, and says when only a newer CLI can deploy one", async () => {
    const site = await openSite("old-cli-app");
    const app = { "app.jsx": "export default () => <p>Hi</p>;" };
    const source = await site.push({ "site/app.jsx": app["app.jsx"] });
    const live = await site.builds();

    await site.push({ ...app, ...settingsFile({ sourceCommit: source }) }, DEPLOY_REF);
    expect(await site.builds()).toEqual(live);
    expect((await site.page("app.jsx"))[1]).not.toContain("<p>");

    const other = await site.push({ "site/app.jsx": "export default () => <p>Draft</p>;" }, "refs/heads/draft");
    await expect(site.push({ ...app, ...settingsFile({ sourceCommit: other }) }, DEPLOY_REF)).rejects.toThrow(/too old .*@latest/);
    expect(await site.builds()).toEqual(live);
  });
});
