import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { SiteBuildList, SiteBuildSettings } from "@flamingo/protocol";
import { ORIGIN } from "./encryption-helpers.ts";
import { useFakeSsec } from "./fake-r2-ssec.ts";
import type { TestBuild } from "./git-site-helper.ts";
import { buildFiles, large, openSite, type TestSite } from "./site-builds-helper.ts";

// Building an app: packages/site-build. Doing so on `git push` and opening it in a browser:
// tests/e2e/src/built-in-react.spec.ts.

useFakeSsec();

const manifest = (site: Record<string, unknown> = {}) => JSON.stringify({ rules: "flamingo.rules", site });
const RULES = "match /{document=**} {\n  allow read: if request.auth != null;\n}\n";
const PROJECT = {
  "flamingo.jsonc": manifest(),
  "flamingo.rules": RULES,
  "site/app.jsx": "export default () => <p>Tasks</p>;\n",
};
/** A site that needs no build. */
const PLAIN = { "flamingo.jsonc": manifest(), "flamingo.rules": RULES, "site/index.html": "<h1>Plain</h1>" };
const REFUSED = /^There is no build of commit '[0-9a-f]{12}', and this site is served from one\./;

/** What an app that says `text` builds to. */
function built(text = "Tasks", { app, ...settings }: SiteBuildSettings = {}): TestBuild {
  return {
    files: { "assets/app.js": `export default () => "${text}";`, "assets/later.js": "export {};", "assets/app.css": "p { margin: 0 }" },
    settings: { ...settings, app: app ?? { entry: "assets/app.js", modules: ["assets/app.js"], styles: ["assets/app.css"] } },
  };
}

const isApp = ([status, html]: [number, string]) => status === 200 && html.includes('<script type="importmap">');
const newestFirst = ({ builds }: SiteBuildList) => builds.map(({ id }) => id);

async function storedBuilds(site: TestSite): Promise<number> {
  const [row] = await site.sql<{ count: number }>("SELECT COUNT(*) AS count FROM _site_builds");
  return Number(row!.count);
}

describe("pushing an app", () => {
  it("puts the build of its commit live, which shows to nobody before", async () => {
    const site = await openSite("app");
    await site.pushBuilt(PROJECT, built("First"));
    const next = { ...PROJECT, "site/app.jsx": "export default () => <p>Second</p>;\n" };
    // On another branch, nothing is live of it, and nobody asks for a build.
    const commit = await site.push(next, "refs/heads/next");
    const files = await buildFiles({ ...built("Second").files, "big.txt": large("big") });
    const { body } = await site.create(files, { sourceCommit: commit, forPush: true, settings: built().settings });
    await site.upload(body.buildId, files);
    expect((await site.page("assets/app.js"))[1]).toContain("First");
    expect((await site.builds()).builds).toHaveLength(1);

    expect((await site.tryPushCommit(commit)).refused).toBeNull();
    expect((await site.page("assets/app.js"))[1]).toContain("Second");
    expect(await site.page("big.txt")).toEqual([200, large("big")]);
    expect(await site.builds()).toMatchObject({ liveBuildId: body.buildId, builds: [{ sourceCommit: commit }, { live: false }] });
    expect(await site.gitStatus()).toMatchObject({ deploy: { commit, ref: "refs/heads/main", buildId: body.buildId } });
  });

  it("serves a page that loads the app and its styles", async () => {
    const site = await openSite("app-page");
    await site.pushBuilt(PROJECT, built());
    const page = await site.open("");
    expect([page.status, page.headers.get("Content-Type")]).toEqual([200, "text/html; charset=utf-8"]);
    const html = await page.text();
    const base = /href="(\/sandbox\/[^"/]+)\/assets\/app\.js"/.exec(html)![1]!;
    expect(html.indexOf("importmap")).toBeLessThan(html.indexOf("modulepreload"));
    expect(html.indexOf("/__flamingo/ui.css")).toBeLessThan(html.indexOf(`${base}/assets/app.css`));
    expect(html).toContain(`import App from "${base}/assets/app.js";`);

    const nested = await site.page("tasks/42");
    expect(isApp(nested)).toBe(true);
    // Nothing in it is relative to the route.
    expect(nested[1]).not.toMatch(/(?:src|href)="(?!\/)/);
    expect(await site.page("missing.js")).toEqual([404, ""]);
    expect(await site.org.orgStub.getDatabaseMeta(site.databaseId)).toMatchObject({ hasSite: true, siteRoute: "/" });
  });

  it("lets a browser keep the page until something in it changes", async () => {
    const site = await openSite("app-etag");
    await site.pushBuilt(PROJECT, built("Tasks", { cacheControl: "private, no-cache" }));
    const page = await site.open("");
    expect(page.headers.get("Cache-Control")).toBe("private, no-cache");
    const etag = page.headers.get("ETag")!;
    const again = () => site.open("", { "If-None-Match": etag });
    expect((await again()).status).toBe(304);
    // Files of a build are named after their contents, so that a page changes with its app.
    const more = { files: { "assets/more.js": "export default () => \"More\";" }, settings: { app: { entry: "assets/more.js", modules: ["assets/more.js"], styles: [] } } };
    await site.pushBuilt({ ...PROJECT, "README.md": "" }, more);
    expect((await again()).status).toBe(200);
  });

  it("is refused without a build of that very commit, and changes nothing", async () => {
    const site = await openSite("app-not-built");
    expect((await site.tryPush(PROJECT)).refused).toMatch(REFUSED);
    expect(await site.gitStatus()).toMatchObject({ refs: [], deploy: null });

    await site.pushBuilt(PROJECT, built());
    const before = [await site.gitStatus(), await site.builds()];
    const { refused, remote } = await site.tryPush({ ...PROJECT, "README.md": "Only this" });
    expect(refused).toMatch(REFUSED);
    expect(remote.join(" ")).toContain("npx @semistrict/flamingo@latest deploy");
    expect([await site.gitStatus(), await site.builds()]).toEqual(before);
    expect(isApp(await site.page(""))).toBe(true);
  });

  it("is refused without a build when its pages are in pages/, which nothing has to say", async () => {
    const site = await openSite("app");
    const page = "export default () => <p>Tasks</p>;\n";
    await expect(site.push({ "flamingo.rules": RULES, "pages/index.tsx": page })).rejects.toThrow("There is no build of commit");
    // Of a project that has its page at the top, pages/ is something else.
    await site.push({ "flamingo.rules": RULES, "index.html": "<h1>Plain</h1>", "pages/notes.md": "# Notes" });
    expect((await site.page(""))[1]).toContain("Plain");
  });

  it("is refused while contents of its build are missing", async () => {
    const site = await openSite("app-half-uploaded");
    await site.push(PLAIN);
    const commit = await site.push(PROJECT, "refs/heads/next");
    const files = await buildFiles(built().files);
    const { body } = await site.create(files, { sourceCommit: commit, forPush: true, settings: built().settings });
    await site.upload(body.buildId, files.slice(1));
    expect((await site.tryPushCommit(commit)).refused).toMatch(REFUSED);
    await site.upload(body.buildId, files);
    expect((await site.tryPushCommit(commit)).refused).toBeNull();
  });

  it("is refused without a build when site.build makes what it serves, too", async () => {
    const site = await openSite("app-ejected");
    await site.pushBuilt(PROJECT, built());
    const ejected = { ...PROJECT, "flamingo.jsonc": manifest({ build: "vite build", dir: "dist" }) };
    expect((await site.tryPush(ejected)).refused).toMatch(REFUSED);
    await site.pushBuilt(ejected, { files: { "index.html": "<h1>Built</h1>" } });
    expect((await site.page(""))[1]).toContain("<h1>Built</h1>");
  });

  it("shows what is wrong with a binding and that there is no build at once, and activates neither", async () => {
    const site = await openSite("app-binding");
    const binding = "/** Counts. */\nexport default class Counter { count(): number { return 1; } }\n";
    const names = async () => (await site.sql<{ name: string }>("SELECT name FROM _site_bindings")).map(({ name }) => name);
    const both = await site.tryPush({ ...PROJECT, "bindings/counter.ts": "export default class {" });
    expect(both.remote).toEqual([expect.stringContaining("'COUNTER' does not load"), expect.stringMatching(REFUSED)]);
    expect((await site.tryPush({ ...PROJECT, "bindings/counter.ts": binding })).refused).toMatch(REFUSED);
    expect(await names()).toEqual([]);
    await site.pushBuilt({ ...PROJECT, "bindings/counter.ts": binding }, built());
    expect(await names()).toEqual(["COUNTER"]);
  });
});

describe("the next push", () => {
  it("keeps one build of commits that build to the same", async () => {
    const site = await openSite("app-same");
    await site.pushBuilt(PROJECT, built());
    const { liveBuildId } = await site.builds();
    const commit = await site.pushBuilt({ ...PROJECT, "README.md": "" }, built());
    expect(await site.builds()).toMatchObject({ liveBuildId, builds: [{ id: liveBuildId, sourceCommit: commit }] });
    expect(await site.gitStatus()).toMatchObject({ deploy: { commit, buildId: liveBuildId } });
    expect(await storedBuilds(site)).toBe(1);

    await site.pushBuilt(PROJECT, built("Tasks", { hideChrome: true }));
    expect((await site.builds()).liveBuildId).not.toBe(liveBuildId);
  });

  it("follows an earlier build someone went back to", async () => {
    const site = await openSite("app-back");
    await site.pushBuilt(PROJECT, built());
    await site.pushBuilt({ ...PROJECT, "a.txt": "" }, built("Second"));
    const [second, first] = newestFirst(await site.builds());
    expect(await site.goBackTo(first!)).toMatchObject({ isError: false, body: { live: true } });
    expect((await site.page("assets/app.js"))[1]).toContain("Tasks");
    await site.pushBuilt({ ...PROJECT, "b.txt": "" }, built("Second"));
    expect((await site.builds()).liveBuildId).toBe(second);
  });

  it("replaces the app with plain HTML, which needs no build, and that with an app", async () => {
    const site = await openSite("app-and-html");
    await site.pushBuilt(PROJECT, built());
    await site.push({ "flamingo.jsonc": manifest(), "flamingo.rules": RULES, "site/index.html": "<h1>Plain</h1>", "site/row.tsx": "source" });
    expect((await site.page(""))[1]).toContain("<h1>Plain</h1>");
    expect((await site.open("row.tsx")).headers.get("Content-Type")).toBe("application/octet-stream");
    expect(await site.builds()).toMatchObject({ liveBuildId: null, builds: [{ live: false }] });

    await site.pushBuilt(PROJECT, built());
    expect(isApp(await site.page(""))).toBe(true);
    await site.push({ "flamingo.jsonc": manifest(), "flamingo.rules": RULES });
    expect(await site.page("")).toEqual([404, ""]);
  });

  it("keeps the app that is live when an older CLI says that a build is to follow", async () => {
    const site = await openSite("app-follows");
    const live = await site.pushBuilt(PROJECT, built());
    const { liveBuildId } = await site.builds();
    const tip = await site.pushBeforeBuild({ ...PROJECT, "README.md": "" });
    expect(isApp(await site.page(""))).toBe(true);
    expect(await site.gitStatus()).toMatchObject({ refs: [{ oid: tip }], deploy: { commit: live, buildId: liveBuildId } });
    await site.deploy({ "a.txt": "built" }, { sourceCommit: tip });
    expect(await site.page("a.txt")).toEqual([200, "built"]);
  });

  it("is that of main, however many branches come along, and so are the rules", async () => {
    const site = await openSite("app-branches");
    const main = { "flamingo.jsonc": manifest(), "flamingo.rules": RULES, "site/index.html": "<h1>Main</h1>" };
    const others = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`refs/heads/z${i}`, { ...PROJECT, "flamingo.rules": "" }]));
    const { refused } = await site.tryPushNewBranches({ ...others, "refs/heads/main": main });
    expect(Object.values(refused)).toEqual(Array(13).fill(null));
    expect((await site.page(""))[1]).toContain("Main");
    const [rules] = await site.sql<{ rules: string }>("SELECT json_extract(bundle_json, '$.rules') AS rules FROM _rules");
    expect(rules!.rules).toContain("allow read");
  });

  it("is that of another branch when main is refused, or deleted", async () => {
    const site = await openSite("app-takes-over");
    const trunk = { ...PLAIN, "site/index.html": "<h1>Trunk</h1>" };
    const { refused } = await site.tryPushNewBranches({ "refs/heads/trunk": trunk, "refs/heads/main": PROJECT });
    expect(refused).toMatchObject({ "refs/heads/trunk": null, "refs/heads/main": expect.stringMatching(REFUSED) });
    expect((await site.page(""))[1]).toContain("Trunk");

    await site.pushBuilt(PROJECT, built());
    expect(isApp(await site.page(""))).toBe(true);
    expect((await site.tryPushBranches({ "refs/heads/main": null })).refused).toEqual({ "refs/heads/main": null });
    expect((await site.page(""))[1]).toContain("Trunk");
    expect(await site.gitStatus()).toMatchObject({ deploy: { ref: "refs/heads/trunk" } });
  });

  it("stays when main cannot be deleted, because the branch that would take over is not built", async () => {
    const site = await openSite("app-cannot-take-over");
    // The branch that starts the repository is the one to fall back to. Nobody needs a build of it while there is a main.
    await site.push(PLAIN, "refs/heads/trunk");
    await site.pushBuilt(PROJECT, built());
    await site.push({ ...PROJECT, "README.md": "" }, "refs/heads/trunk");
    const { refused } = await site.tryPushBranches({ "refs/heads/main": null });
    expect(refused["refs/heads/main"]).toContain("Without 'refs/heads/main' the site would be served from 'refs/heads/trunk', which does not work");
    expect(isApp(await site.page(""))).toBe(true);

    const all = { "refs/heads/main": null, "refs/heads/trunk": null };
    expect((await site.tryPushBranches(all)).refused).toEqual(all);
    expect(await site.page("")).toEqual([404, ""]);
  });

  it("ignores an app that flamingo.jsonc makes up", async () => {
    const site = await openSite("app-made-up");
    const app = { entry: "x.js", modules: ["x.js"], styles: [] };
    await site.push({ "flamingo.jsonc": manifest({ app }), "flamingo.rules": RULES, "site/index.html": "<h1>Plain</h1>" });
    expect((await site.page(""))[1]).toContain("<h1>Plain</h1>");
  });
});

it("loads on a page only those of Flamingo's packages that its app imports", async () => {
  const site = await openSite("app-packages");
  const app = { entry: "assets/app.js", modules: ["assets/app.js"], styles: [] };
  const loadedBy = async () => {
    const [, html] = await site.page("");
    const { imports } = JSON.parse(/<script type="importmap">(.*?)<\/script>/.exec(html)![1]!) as { imports: Record<string, string> };
    return { imports, preloaded: [...html.matchAll(/modulepreload" href="([^"]+)"/g)].map((match) => match[1]!) };
  };

  await site.pushBuilt(PROJECT, built("Tasks", { app }));
  expect(Object.keys((await loadedBy()).imports).sort()).toEqual(["flamingo/react", "react", "react-dom", "react-dom/client", "react/compiler-runtime", "react/jsx-runtime"]);

  await site.pushBuilt({ ...PROJECT, "a.txt": "" }, built("Tasks", { app: { ...app, packages: { page: ["flamingo/icons/rocket"], later: ["flamingo/charts"] } } }));
  const { imports, preloaded } = await loadedBy();
  expect(imports["flamingo/icons/rocket"]).toMatch(/^\/__flamingo\/react\/icons-\w+\/rocket\.js$/);
  expect(preloaded).toContain(imports["flamingo/icons/rocket"]);
  // Only once the module that imports it loads.
  expect(imports["flamingo/charts"]).toMatch(/^\/__flamingo\/react\/flamingo-charts-\w+\.js$/);
  expect(preloaded.filter((file) => file.includes("chart"))).toEqual([]);
});

it("tells a page that asks for a file of an earlier React to reload", async () => {
  const res = await SELF.fetch(`${ORIGIN}/__flamingo/react/react-gone.js`);
  expect([res.status, res.headers.get("Cache-Control"), res.headers.get("Access-Control-Allow-Origin")]).toEqual([404, "no-store", "*"]);
});
