import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { buildGitTreeFromFiles, buildPackfile, createGitCommit, type GitObject } from "@flamingo/core/git";
import { createId, doNames, type AuditLogQueryResponse, type AuthContext, type OrgOverview, type SiteMeta } from "@flamingo/protocol";
import { renameExamplesSync, type OrgTemplatesDependencies } from "../src/dos/org-templates.ts";
import { failure, setup } from "./code-setup.ts";
import { env } from "./env.ts";
import { deployTestSiteDo } from "./git-site-helper.ts";

type Templates = OrgTemplatesDependencies["templates"];
type TemplateVersion = Templates[number];

/** One template over time: each `release` is a commit on top of the last, as a rebuilt Worker would bundle it. */
function project(name: string) {
  let parent: string | null = null;
  let objects: GitObject[] = [];
  return {
    /** `built` is what an app builds to. Without one, the files are served as they are. */
    release(files: Record<string, string>, built: string | null = null) {
      const tree = buildGitTreeFromFiles(files);
      const commit = createGitCommit({ tree: tree.rootTreeOid, parents: parent ? [parent] : [], message: "Release" });
      parent = commit.oid;
      objects = [...new Map([...objects, ...tree.objects, commit].map((object) => [object.oid, object])).values()];
      const packed = buildPackfile(objects);
      return { name, title: `The ${name}`, description: "", commit: commit.oid, pack: async () => packed, build: async () => (built === null ? null : appBuild(built)) };
    },
  };
}

function appBuild(source: string): Awaited<ReturnType<TemplateVersion["build"]>> {
  const app = { entry: "assets/app.js", modules: ["assets/app.js"], styles: [] };
  return { settings: { app }, files: [{ path: "assets/app.js", content: new TextEncoder().encode(source) }] };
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


async function organization(init: { temporary?: boolean } = {}) {
  const orgId = createId("org");
  const org = env.ORG_DO.getByName(doNames.org(orgId));
  await org.initOrg({
    orgId,
    name: "Templates org",
    ...(init.temporary ? { temporary: true, temporaryExpiresAt: Date.now() + 3_600_000 } : {}),
  });
  return {
    org,
    orgId,
    /** The organization's object starting on a Worker that bundles `templates` (default: this one's own): plan, then the alarm. */
    async start(templates?: Templates) {
      await runInDurableObject(org, async (instance) => {
        const running = instance as unknown as {
          templates: { deps: OrgTemplatesDependencies };
          scheduleTemplates(): Promise<void>;
        };
        running.templates.deps.enabled = true;
        if (templates) running.templates.deps.templates = templates;
        await running.scheduleTemplates();
      });
      await runDurableObjectAlarm(org);
    },
    ledger: () =>
      runInDurableObject(org, (_, state) =>
        state.storage.sql
          .exec<{ name: string; state: string; site_id: string; applied_commit: string | null; attempts: number; due_at: number | null }>(
            "SELECT name, state, site_id, applied_commit, attempts, due_at FROM _templates ORDER BY name",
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

const admin = (orgId: string): AuthContext => ({
  orgId,
  principalType: "user",
  uid: createId("user"),
  issuer: null,
  member: { id: createId("member"), roles: ["admin"], siteGrants: ["*"] },
  siteRoles: [],
  agent: null,
  session: null,
  claims: {},
  scopes: ["*"],
});

describe("the templates Flamingo ships, in every organization", () => {
  it("imports each as a site with its history, configuration and seed records, once", async () => {
    const t = await organization();
    const template = project("tracker").release(files("v1"));
    await t.start([template]);

    const [site, ...others] = await t.sites();
    expect(others).toEqual([]);
    expect(site).toMatchObject({ name: "The tracker", ownerId: null, hasSite: true, siteRoute: "/" });
    expect((await t.org.listFolders()).find(({ id }) => id === site!.folderId)?.name).toBe("Templates");
    expect(await t.page(site!.id)).toBe("v1");
    expect(await t.records(site!.id)).toEqual(["tasks/one", "tasks/seed-1"]);
    expect(await t.ledger()).toEqual([
      expect.objectContaining({ name: "tracker", state: "imported", applied_commit: template.commit, due_at: null }),
    ]);

    await t.start([template]);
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

  it("puts the build of a template that is an app live, and keeps bringing it up to date", async () => {
    const t = await organization();
    const tracker = project("tracker");
    const app = (title: string) => {
      const { "pages/index.html": _, ...rest } = files("");
      return { ...rest, "pages/app.jsx": `export default () => <p>${title}</p>;` };
    };
    const live = async (siteId: string) => {
      const { liveBuildId, builds } = await t.site(siteId).listSiteBuilds(admin(t.orgId));
      return { liveBuildId, kept: builds.length };
    };

    await t.start([tracker.release(app("v1"), "v1")]);
    const [site] = await t.sites();
    expect(site).toMatchObject({ hasSite: true, siteRoute: "/" });
    const v1 = await live(site!.id);
    expect(v1).toEqual({ liveBuildId: expect.any(String), kept: 1 });

    await t.start([tracker.release({ ...app("v1"), "README.md": "The same app" }, "v1")]);
    expect(await live(site!.id)).toEqual(v1);

    await t.start([tracker.release(app("v2"), "v2")]);
    const v2 = await live(site!.id);
    expect(v2.kept).toBe(2);
    expect(v2.liveBuildId).not.toBe(v1.liveBuildId);

    // Never without a build of it.
    await t.start([tracker.release(app("v3"))]);
    expect(await t.ledger()).toMatchObject([{ attempts: 1 }]);
    expect(await live(site!.id)).toEqual(v2);

    const plain = tracker.release(files("plain"));
    await t.start([plain]);
    expect(await live(site!.id)).toEqual({ liveBuildId: null, kept: 2 });
    expect(await t.ledger()).toMatchObject([{ state: "imported", applied_commit: plain.commit }]);
  });

  it("leaves a site alone once someone deployed a build to it", async () => {
    const t = await organization();
    const tracker = project("tracker");
    const v1 = tracker.release(files("v1"));
    await t.start([v1]);
    const [site] = await t.sites();
    const build = await deployTestSiteDo(t.site(site!.id), admin(t.orgId), { "index.html": "built" });

    await t.start([tracker.release(files("v2"))]);
    expect(await t.page(site!.id)).toBe("v1");
    expect(await t.site(site!.id).listSiteBuilds(admin(t.orgId))).toMatchObject({ liveBuildId: build.id });
    expect(await t.ledger()).toMatchObject([{ state: "diverged", due_at: null, applied_commit: v1.commit }]);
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
    const template = project("tracker").release(files("v1"));
    await t.start([template]);
    expect(await t.sites()).toEqual([]);

    await t.org.initOrg({ orgId: t.orgId, name: "Claimed" });
    await runDurableObjectAlarm(t.org);
    expect(await t.sites()).toHaveLength(1);
  });

  it("takes over the sites, and the folder, of an organization that knew templates as examples", async () => {
    const t = await organization();
    const tracker = project("tracker");
    await t.start([tracker.release(files("v1"))]);
    const [site] = await t.sites();
    const before = () =>
      runInDurableObject(t.org, (_, state) => {
        state.storage.sql.exec("ALTER TABLE _templates RENAME TO _examples");
        state.storage.sql.exec("UPDATE _folders SET name = 'Examples' WHERE name = 'Templates'");
      });
    const migrate = () => runInDurableObject(t.org, (_, state) => renameExamplesSync(state.storage.sql));
    const folders = async () => (await t.org.listFolders()).map(({ name }) => name);
    await before();
    await migrate();
    expect(await folders()).toEqual(["Templates"]);

    // The same site goes on, its history begun anew under the templates' own directory.
    await t.start([project("tracker").release(files("v2"))]);
    expect((await t.sites()).map(({ id }) => id)).toEqual([site!.id]);
    expect(await t.page(site!.id)).toBe("v2");

    // It is done once: a folder somebody calls Examples later is theirs, and so is a second Templates.
    await t.org.renameFolder({ folderId: site!.folderId!, name: "Examples" });
    await migrate();
    expect(await folders()).toEqual(["Examples"]);
    await t.org.createFolder({ name: "Templates" });
    await runInDurableObject(t.org, (_, state) => {
      state.storage.sql.exec("ALTER TABLE _templates RENAME TO _examples");
    });
    await migrate();
    expect(await folders()).toEqual(["Examples", "Templates"]);
    expect(await t.ledger()).toHaveLength(1);
  });

  it("imports every template this Worker was built with", async () => {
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

describe("a new site from a template", () => {
  it("holds the template's code and seed records, and belongs to whoever made it", async () => {
    const t = await setup("from-template");
    const site = await t.backend.siteCreate(t.owner, { template: "polls" });
    expect(site).toMatchObject({ name: "Team Polls", ownerId: t.owner.uid, hasSite: true, siteRoute: "/" });

    const summary = await t.backend.siteSummary(t.owner, { siteId: site.id });
    expect(summary.collections.map(({ path }) => path)).toContain("polls");
    expect((await env.DATABASE_DO.getByName(doNames.site(t.owner.orgId, site.id)).listBindings(t.owner)).map(({ name }) => name)).toEqual(["POLLS"]);
    const { entries } = (await env.ORG_DO.getByName(doNames.org(t.owner.orgId)).queryAuditLog({})) as unknown as AuditLogQueryResponse;
    expect(entries.find(({ resourceId }) => resourceId === site.id)).toMatchObject({ action: "site.create", details: { template: "polls" } });

    const named = await t.backend.siteCreate(t.owner, { template: "polls", name: "Lunch", id: "site_lunch" });
    expect(named).toMatchObject({ id: "site_lunch", name: "Lunch" });
    // A retry finds the site it made.
    expect(await t.backend.siteCreate(t.owner, { template: "polls", name: "Lunch", id: "site_lunch" })).toMatchObject({ id: "site_lunch" });
  });

  it("is not made at all when there is no such template, or its import fails", async () => {
    const t = await setup("no-template");
    const org = env.ORG_DO.getByName(doNames.org(t.owner.orgId));
    const count = async () => ((await org.getInternalOverview()) as unknown as OrgOverview).sites.length;
    const before = await count();
    expect(await failure(t.backend.siteCreate(t.owner, { template: "nope" }))).toMatchObject({
      code: "NOT_FOUND",
      hint: expect.stringContaining("issue-tracker"),
    });

    const broken = project("broken").release({ ...files("v1"), "flamingo.rules": "match {" });
    await runInDurableObject(org, (instance) => {
      (instance as unknown as { templates: { deps: OrgTemplatesDependencies } }).templates.deps.templates = [broken];
    });
    await failure(t.backend.siteCreate(t.owner, { template: "broken" }));
    expect(await count()).toBe(before);
  });
});
