import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { buildGitTreeFromFiles, buildPackfile, createGitCommit, type GitObject } from "@flamingo/core/git";
import { createId, doNames, type OrgOverview, type SiteMeta } from "@flamingo/protocol";
import type { OrgExamplesDependencies } from "../src/dos/org-examples.ts";
import { env } from "./env.ts";

/** One example over time: each `release` is a commit on top of the last, as a rebuilt Worker would bundle it. */
function project(name: string) {
  let parent: string | null = null;
  let objects: GitObject[] = [];
  return {
    release(files: Record<string, string>) {
      const tree = buildGitTreeFromFiles(files);
      const commit = createGitCommit({ tree: tree.rootTreeOid, parents: parent ? [parent] : [], message: "Release" });
      parent = commit.oid;
      objects = [...new Map([...objects, ...tree.objects, commit].map((object) => [object.oid, object])).values()];
      const packed = buildPackfile(objects);
      return { name, title: `The ${name}`, commit: commit.oid, pack: async () => packed };
    },
  };
}

const RULES = "match /{document=**} {\n  allow read: if request.auth != null;\n}\n";
const SEED = JSON.stringify([
  { collection: "tasks", id: "one", data: { title: "First" } },
  { collection: "tasks", data: { title: "No ID of its own" } },
]);
const files = (page: string) => ({
  "flamingo.jsonc": `{ "rules": "flamingo.rules", "site": { "dir": "pages" }, "seed": "seed.jsonc" }`,
  "flamingo.rules": RULES,
  "seed.jsonc": SEED,
  "pages/index.html": page,
});

type Examples = OrgExamplesDependencies["examples"];

async function organization(init: { temporary?: boolean } = {}) {
  const orgId = createId("org");
  const org = env.ORG_DO.getByName(doNames.org(orgId));
  await org.initOrg({
    orgId,
    name: "Examples org",
    ...(init.temporary ? { temporary: true, temporaryExpiresAt: Date.now() + 3_600_000 } : {}),
  });
  return {
    org,
    orgId,
    /** The organization's object starting on a Worker that bundles `examples` (default: this one's own): plan, then the alarm. */
    async start(examples?: Examples) {
      await runInDurableObject(org, async (instance) => {
        const running = instance as unknown as {
          examples: { deps: OrgExamplesDependencies };
          scheduleExamples(): Promise<void>;
        };
        running.examples.deps.enabled = true;
        if (examples) running.examples.deps.examples = examples;
        await running.scheduleExamples();
      });
      await runDurableObjectAlarm(org);
    },
    ledger: () =>
      runInDurableObject(org, (_, state) =>
        state.storage.sql
          .exec<{ name: string; state: string; site_id: string; applied_commit: string | null; attempts: number; due_at: number | null }>(
            "SELECT name, state, site_id, applied_commit, attempts, due_at FROM _examples ORDER BY name",
          )
          .toArray(),
      ),
    sites: async (): Promise<SiteMeta[]> => ((await org.getInternalOverview()) as unknown as OrgOverview).sites,
    site: (siteId: string) => env.DATABASE_DO.getByName(doNames.site(orgId, siteId)),
    page: (siteId: string) =>
      runInDurableObject(env.DATABASE_DO.getByName(doNames.site(orgId, siteId)), (instance) =>
        (instance as unknown as { stores: { gitStore: { readMainFile(path: string): Promise<string | null> } } }).stores.gitStore.readMainFile("pages/index.html"),
      ),
    records: (siteId: string) =>
      runInDurableObject(env.DATABASE_DO.getByName(doNames.site(orgId, siteId)), (_, state) =>
        state.storage.sql.exec<{ path: string }>("SELECT path FROM _records ORDER BY path").toArray().map((row) => row.path),
      ),
  };
}

describe("the examples Flamingo ships, in every organization", () => {
  it("imports each as a site with its history, configuration and seed records, once", async () => {
    const t = await organization();
    const example = project("tracker").release(files("v1"));
    await t.start([example]);

    const [site, ...others] = await t.sites();
    expect(others).toEqual([]);
    expect(site).toMatchObject({ name: "The tracker", ownerId: null, hasSite: true, siteRoute: "/" });
    expect((await t.org.listFolders()).find(({ id }) => id === site!.folderId)?.name).toBe("Examples");
    expect(await t.page(site!.id)).toBe("v1");
    expect(await t.records(site!.id)).toEqual(["tasks/one", "tasks/seed-1"]);
    expect(await t.ledger()).toEqual([
      expect.objectContaining({ name: "tracker", state: "imported", applied_commit: example.commit, due_at: null }),
    ]);

    await t.start([example]);
    expect(await t.sites()).toHaveLength(1);
  });

  it("brings a site nobody edited to the next version, leaving its records as people made them", async () => {
    const t = await organization();
    const tracker = project("tracker");
    await t.start([tracker.release(files("v1"))]);
    const [site] = await t.sites();
    await runInDurableObject(t.site(site!.id), (_, state) => {
      state.storage.sql.exec("DELETE FROM _records WHERE path = 'tasks/one'");
    });

    const v2 = tracker.release(files("v2"));
    await t.start([v2]);
    expect(await t.page(site!.id)).toBe("v2");
    expect(await t.records(site!.id)).toEqual(["tasks/seed-1"]);
    expect(await t.ledger()).toMatchObject([{ state: "imported", applied_commit: v2.commit }]);
  });

  it("replaces a version whose history was rewritten, as long as nobody edited the site", async () => {
    const t = await organization();
    await t.start([project("tracker").release(files("v1"))]);
    await t.start([project("tracker").release(files("rewritten"))]);
    const [site] = await t.sites();
    expect(await t.page(site!.id)).toBe("rewritten");
  });

  it("leaves a site alone once someone changed its code", async () => {
    const t = await organization();
    const tracker = project("tracker");
    await t.start([tracker.release(files("v1"))]);
    const [site] = await t.sites();
    await t.site(site!.id).commitSiteFiles({ files: files("ours") });

    await t.start([tracker.release(files("v2"))]);
    expect(await t.page(site!.id)).toBe("ours");
    expect(await t.ledger()).toMatchObject([{ state: "diverged", due_at: null }]);
  });

  it("does not bring back a site someone deleted", async () => {
    const t = await organization();
    const tracker = project("tracker");
    await t.start([tracker.release(files("v1"))]);
    const [site] = await t.sites();
    await t.org.deleteDatabase({ databaseId: site!.id, confirmDatabaseId: site!.id });

    await t.start([tracker.release(files("v2"))]);
    await t.start([tracker.release(files("v3"))]);
    expect(await t.sites()).toEqual([]);
    expect(await t.ledger()).toMatchObject([{ state: "deleted", due_at: null }]);
  });

  it("retries a failed import later with the same site, and imports the others meanwhile", async () => {
    const t = await organization();
    const broken = project("broken");
    const good = project("good").release(files("good"));
    await t.start([broken.release({ ...files("v1"), "flamingo.rules": "match {" }), good]);
    const [failed, imported] = await t.ledger();
    expect(failed).toMatchObject({ name: "broken", state: "importing", attempts: 1, applied_commit: null });
    expect(failed!.due_at).toBeGreaterThan(Date.now());
    expect(imported).toMatchObject({ name: "good", state: "imported" });

    // The next version is a fresh start: no waiting for the backoff.
    const fixed = broken.release(files("v2"));
    await t.start([fixed, good]);
    const [now] = await t.ledger();
    expect(now).toMatchObject({ state: "imported", site_id: failed!.site_id, applied_commit: fixed.commit, attempts: 0 });
    expect(await t.records(failed!.site_id)).toEqual(["tasks/one", "tasks/seed-1"]);
    expect(await t.sites()).toHaveLength(2);
  });

  it("gives a temporary organization none until it is claimed", async () => {
    const t = await organization({ temporary: true });
    const example = project("tracker").release(files("v1"));
    await t.start([example]);
    expect(await t.sites()).toEqual([]);

    await t.org.initOrg({ orgId: t.orgId, name: "Claimed" });
    await runDurableObjectAlarm(t.org);
    expect(await t.sites()).toHaveLength(1);
  });

  it("imports every example this Worker was built with", async () => {
    const t = await organization();
    await t.start();
    const ledger = await t.ledger();
    expect(ledger.map(({ name }) => name)).toEqual(expect.arrayContaining(["agent-board", "polls"]));
    expect(ledger.filter(({ state }) => state !== "imported")).toEqual([]);
    const sites = await t.sites();
    expect(sites).toHaveLength(ledger.length);
    expect(sites.filter(({ hasSite }) => !hasSite)).toEqual([]);
  }, 120_000);
});
