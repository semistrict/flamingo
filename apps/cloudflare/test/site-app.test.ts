import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { SiteBuildList } from "@flamingo/protocol";
import { ORIGIN } from "./encryption-helpers.ts";
import { useFakeSsec } from "./fake-r2-ssec.ts";
import { exhaustStorage, large, openSite, type TestSite } from "./site-builds-helper.ts";

// What the compiler says of a site's modules: packages/code-compiler. Pushing one with Git's own
// client and opening it in a browser: tests/e2e/src/built-in-react.spec.ts.

useFakeSsec();

const manifest = (site: Record<string, unknown> = {}) => JSON.stringify({ rules: "flamingo.rules", site });
const RULES = "match /{document=**} {\n  allow read: if request.auth != null;\n}\n";
const APP = `import { Page } from "flamingo/react";
import { Row } from "./parts/row";
import "./app.css";
export default function App() {
  return <Page title="Tasks"><Row name="one" /></Page>;
}
`;
const PROJECT = {
  "flamingo.jsonc": manifest(),
  "flamingo.rules": RULES,
  "site/app.jsx": APP,
  "site/parts/row.tsx": "export const Row = ({ name }: { name: string }) => <p>{name}</p>;\n",
  "site/app.css": "p { margin: 0 }",
};
const BROKEN = {
  ...PROJECT,
  "site/app.jsx": "export default () => (\n  <div><span>Tasks</div>\n);\n",
  "site/list.jsx": `import pad from "left-pad";\nexport const list = pad;\n`,
};

const isApp = ([status, html]: [number, string]) => status === 200 && html.includes('<script type="importmap">');
const newestFirst = ({ builds }: SiteBuildList) => builds.map(({ id }) => id);

async function storedBuilds(site: TestSite): Promise<number> {
  const [row] = await site.sql<{ count: number }>("SELECT COUNT(*) AS count FROM _site_builds");
  return Number(row!.count);
}

describe("pushing an app", () => {
  it("compiles it and puts it live", async () => {
    const site = await openSite("app");
    const commit = await site.push({ ...PROJECT, "site/logo.svg": "<svg/>", "site/big.txt": large("big"), "site/about.html": "<h1>About</h1>" });

    const page = await site.open("");
    expect([page.status, page.headers.get("Content-Type")]).toEqual([200, "text/html; charset=utf-8"]);
    const html = await page.text();
    const base = /href="(\/sandbox\/[^"/]+)\/app\.jsx"/.exec(html)![1]!;
    expect(html.indexOf("importmap")).toBeLessThan(html.indexOf("modulepreload"));
    expect(html).toContain(`<link rel="modulepreload" href="${base}/parts/row.tsx">`);
    expect(html.indexOf("/__flamingo/ui.css")).toBeLessThan(html.indexOf(`${base}/app.css`));
    expect(html).toContain(`import App from "${base}/app.jsx";`);

    const module = await site.open("parts/row.tsx");
    expect(module.headers.get("Content-Type")).toBe("application/javascript; charset=utf-8");
    expect(await module.text()).not.toContain("name: string");
    expect((await site.page("app.jsx"))[1]).toContain("./parts/row.tsx");
    expect(await site.page("logo.svg")).toEqual([200, "<svg/>"]);
    expect(await site.page("big.txt")).toEqual([200, large("big")]);
    expect((await site.page("about"))[1]).toContain("<h1>About</h1>");

    const { liveBuildId, builds } = await site.builds();
    expect(builds).toMatchObject([{ id: liveBuildId, live: true, sourceCommit: commit, fileCount: 6 }]);
    expect(await site.gitStatus()).toMatchObject({ deploy: { commit, ref: "refs/heads/main", buildId: liveBuildId } });
  });

  it("answers every route that no file does, and says what a missing file is", async () => {
    const site = await openSite("app-routes");
    await site.push(PROJECT);
    const nested = await site.page("tasks/42");
    expect(isApp(nested)).toBe(true);
    // Nothing in it is relative to the route.
    expect(nested[1]).not.toMatch(/(?:src|href)="(?!\/)/);
    expect(await site.page("missing.js")).toEqual([404, ""]);
    expect(await site.page("parts/missing.jsx")).toEqual([404, ""]);
  });

  it("is a page to whoever lists the site", async () => {
    const site = await openSite("app-listed");
    await site.push(PROJECT);
    const { orgStub, mcp } = site.org;
    expect(await orgStub.getDatabaseMeta(site.databaseId)).toMatchObject({ hasSite: true, siteRoute: "/" });
    const inspected = JSON.stringify((await mcp("site_inspect", { siteId: site.databaseId })).body);
    expect(inspected).toContain('"route":"/"');
  });

  it("lets a browser keep the page until something in it changes", async () => {
    const site = await openSite("app-etag");
    await site.push({ ...PROJECT, "flamingo.jsonc": manifest({ cacheControl: "private, no-cache" }) });
    const page = await site.open("");
    expect(page.headers.get("Cache-Control")).toBe("private, no-cache");
    const etag = page.headers.get("ETag")!;
    const token = /\/sandbox\/([^"/]+)\//.exec(await page.text())![1]!;
    const again = () => SELF.fetch(`${ORIGIN}/sandbox/${token}/`, { headers: { "If-None-Match": etag } });
    expect((await again()).status).toBe(304);
    await site.push({ ...PROJECT, "flamingo.jsonc": manifest({ cacheControl: "private, no-cache" }), "site/app.jsx": `import "./new.css";\n${APP}`, "site/new.css": "" });
    expect((await again()).status).toBe(200);
  });

  it("refuses one that does not compile, names every place, and changes nothing", async () => {
    const site = await openSite("app-broken");
    await site.push(PROJECT);
    const before = [await site.gitStatus(), await site.builds(), await site.usedBytes()];

    const { refused, remote } = await site.tryPush(BROKEN);
    expect(refused).toMatch(/^site\/app\.jsx:2:\d+: .*'span'/);
    expect(remote).toEqual([refused]);
    expect([await site.gitStatus(), await site.builds(), await site.usedBytes()]).toEqual(before);
    expect(isApp(await site.page(""))).toBe(true);
    expect(await storedBuilds(site)).toBe(1);
  });

  it("names a package it cannot have, and a second claim to '/'", async () => {
    const site = await openSite("app-imports");
    const { refused, remote } = await site.tryPush({
      ...PROJECT,
      "flamingo.jsonc": manifest({ spa: false }),
      "site/index.html": "<h1>Mine</h1>",
      "site/parts/row.tsx": `import pad from "left-pad";\nexport const Row = () => pad;\n`,
    });
    expect(remote).toEqual([
      expect.stringMatching(/^flamingo\.jsonc: 'site\.spa' is false.*Remove 'spa'/),
      expect.stringMatching(/^site\/index\.html: .*Delete site\/index\.html/),
      expect.stringMatching(/^site\/parts\/row\.tsx:1:\d+: This site cannot import 'left-pad'/),
    ]);
    expect(refused).toBe(remote[0]);
    expect(await site.gitStatus()).toMatchObject({ refs: [], deploy: null });
  });

  it("shows what is wrong with a binding and the app at once, and activates neither", async () => {
    const site = await openSite("app-binding");
    const binding = "/** Counts. */\nexport default class Counter { count(): number { return 1; } }\n";
    const files = { ...PROJECT, "bindings/counter.ts": binding };
    const status = async () => (await site.sql<{ name: string }>("SELECT name FROM _site_bindings")).map(({ name }) => name);

    const both = await site.tryPush({ ...BROKEN, "bindings/counter.ts": "export default class {" });
    expect(both.remote).toEqual([expect.stringContaining("'COUNTER' does not load"), expect.stringMatching(/^site\/app\.jsx:2:/)]);
    expect((await site.tryPush({ ...BROKEN, "bindings/counter.ts": binding })).refused).toMatch(/^site\/app\.jsx:2:/);
    expect((await site.tryPush({ ...files, "bindings/counter.ts": "export default class {" })).refused).toContain("'COUNTER' does not load");
    expect([await status(), await storedBuilds(site)]).toEqual([[], 0]);

    await site.push(files);
    expect(await status()).toEqual(["COUNTER"]);
    expect(isApp(await site.page(""))).toBe(true);
  });

  it("refuses one the compiler cannot get through, and compiles the next site's", async () => {
    const [deep, other] = await Promise.all([openSite("app-deep"), openSite("app-after-deep")]);
    const { refused } = await deep.tryPush({ ...PROJECT, "site/deep.js": `export default ${"[".repeat(5_000)}${"]".repeat(5_000)};`, "site/app.jsx": `import "./deep";\n${APP}` });
    expect(refused).toMatch(/site\/deep\.js:1:1: .*nested too deeply/);
    await other.push(PROJECT);
    expect(isApp(await other.page(""))).toBe(true);
  });

  it("refuses one there is no storage left for, and keeps what is live", async () => {
    const site = await openSite("app-full");
    await site.push(PROJECT);
    const live = await site.builds();
    const next = await site.push({ ...PROJECT, "site/app.jsx": APP.replace("Tasks", "More") }, "refs/heads/next");
    await exhaustStorage(site);

    const { refused, remote } = await site.tryPushCommit(next);
    expect(refused).toContain("storage quota");
    expect(remote.join()).toContain("free storage");
    expect(await site.builds()).toEqual(live);
    expect(await storedBuilds(site)).toBe(1);
    expect((await site.page("app.jsx"))[1]).toContain("Tasks");
  });
});

describe("the next push", () => {
  it("does not build an unchanged app again", async () => {
    const site = await openSite("app-same");
    await site.push(PROJECT);
    const { liveBuildId } = await site.builds();
    const used = await site.usedBytes();

    const commit = await site.push({ ...PROJECT, "README.md": "" });
    expect(await site.builds()).toMatchObject({ liveBuildId, builds: [{ id: liveBuildId, sourceCommit: commit }] });
    expect(await site.gitStatus()).toMatchObject({ deploy: { commit, buildId: liveBuildId } });
    expect(await storedBuilds(site)).toBe(1);
    // The commit and its tree, and nothing of the app.
    expect((await site.usedBytes()) - used).toBeLessThan(1_000);

    await site.push({ ...PROJECT, "flamingo.jsonc": manifest({ hideChrome: true }) });
    expect((await site.builds()).liveBuildId).not.toBe(liveBuildId);
  });

  it("builds on an earlier build someone went back to", async () => {
    const site = await openSite("app-back");
    await site.push(PROJECT);
    await site.push({ ...PROJECT, "site/app.jsx": APP.replace("Tasks", "Second") });
    const [second, first] = newestFirst(await site.builds());

    expect(await site.goBackTo(first!)).toMatchObject({ isError: false, body: { live: true } });
    expect((await site.page("app.jsx"))[1]).toContain("Tasks");
    await site.push({ ...PROJECT, "site/app.jsx": APP.replace("Tasks", "Second"), "README.md": "" });
    expect((await site.builds()).liveBuildId).toBe(second);
    expect((await site.page("app.jsx"))[1]).toContain("Second");
  });

  it("replaces the app with plain HTML, and that with an app", async () => {
    const site = await openSite("app-and-html");
    const html = { "flamingo.jsonc": manifest(), "flamingo.rules": RULES, "site/index.html": "<h1>Plain</h1>", "site/row.tsx": "source" };
    await site.push(PROJECT);
    await site.push(html);
    expect((await site.page(""))[1]).toContain("<h1>Plain</h1>");
    expect((await site.open("row.tsx")).headers.get("Content-Type")).toBe("application/octet-stream");
    expect(await site.builds()).toMatchObject({ liveBuildId: null, builds: [{ live: false }] });

    await site.push(PROJECT);
    expect(isApp(await site.page(""))).toBe(true);
    expect(await storedBuilds(site)).toBe(1);

    await site.push({ "flamingo.jsonc": manifest(), "flamingo.rules": RULES });
    expect(await site.page("")).toEqual([404, ""]);
  });

  it("keeps the app until the build that site.build now makes is uploaded", async () => {
    const site = await openSite("app-ejected");
    await site.push(PROJECT);
    const commit = await site.push({ ...PROJECT, "flamingo.jsonc": manifest({ build: "vite build" }), "site/app.jsx": "not <compiled" });
    expect(isApp(await site.page(""))).toBe(true);
    expect(await storedBuilds(site)).toBe(1);

    await site.deploy({ "index.html": "<h1>Built</h1>" }, { sourceCommit: commit });
    expect((await site.page(""))[1]).toContain("<h1>Built</h1>");
  });

  it("neither compiles nor refuses one whose build is to follow, and keeps the app that is live", async () => {
    const site = await openSite("app-follows");
    const live = await site.push(PROJECT);
    const { liveBuildId } = await site.builds();
    // A file Git ignores is missing here, and the build will have it.
    const tip = await site.pushBeforeBuild({ ...PROJECT, "site/app.jsx": `export { default } from "./generated.js";\n` });
    expect(isApp(await site.page(""))).toBe(true);
    expect(await site.gitStatus()).toMatchObject({ refs: [{ oid: tip }], deploy: { commit: live, buildId: liveBuildId } });
    expect(await storedBuilds(site)).toBe(1);

    await site.deploy({ "a.txt": "built" }, { sourceCommit: tip });
    expect(await site.page("a.txt")).toEqual([200, "built"]);
  });

  it("goes live in place of a commit that was kept for a build that never came", async () => {
    const site = await openSite("app-after-kept");
    await site.push({ "site/a.txt": "live" });
    await site.pushBeforeBuild({ "site/a.txt": "never built" });
    expect(await site.page("a.txt")).toEqual([200, "live"]);
    await site.push({ "flamingo.jsonc": manifest({ build: "make" }), "flamingo.rules": RULES, "site/a.txt": "source" });
    expect(await site.page("a.txt")).toEqual([200, "live"]);
    await site.push(PROJECT);
    expect(isApp(await site.page(""))).toBe(true);
  });

  it("is that of main, however many branches come along, and so are the rules", async () => {
    const site = await openSite("app-branches");
    const others = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`refs/heads/z${i}`, { ...PROJECT, "flamingo.rules": "", "site/app.jsx": APP.replace("Tasks", `Branch ${i}`) }]),
    );
    const { refused } = await site.tryPushNewBranches({ ...others, "refs/heads/main": PROJECT, "refs/heads/broken": BROKEN });
    expect(Object.values(refused)).toEqual(Array(14).fill(null));
    expect((await site.page("app.jsx"))[1]).toContain("Tasks");
    expect(await storedBuilds(site)).toBe(1);
    const [rules] = await site.sql<{ rules: string }>("SELECT json_extract(bundle_json, '$.rules') AS rules FROM _rules");
    expect(rules!.rules).toContain("allow read");
  });

  it("is that of another branch when main is refused, or deleted", async () => {
    const site = await openSite("app-takes-over");
    const trunk = { ...PROJECT, "site/app.jsx": APP.replace("Tasks", "Trunk") };
    const { refused } = await site.tryPushNewBranches({ "refs/heads/trunk": trunk, "refs/heads/main": BROKEN });
    expect(refused).toMatchObject({ "refs/heads/trunk": null, "refs/heads/main": expect.any(String) });
    expect((await site.page("app.jsx"))[1]).toContain("Trunk");

    await site.push(PROJECT);
    expect((await site.page("app.jsx"))[1]).toContain("Tasks");
    expect((await site.tryPushBranches({ "refs/heads/main": null })).refused).toEqual({ "refs/heads/main": null });
    expect((await site.page("app.jsx"))[1]).toContain("Trunk");
    expect(isApp(await site.page(""))).toBe(true);
    expect(await site.gitStatus()).toMatchObject({ deploy: { ref: "refs/heads/trunk" } });
  });

  it("stays when main cannot be deleted, because the branch that would take over does not compile", async () => {
    const site = await openSite("app-cannot-take-over");
    await site.push(PROJECT, "refs/heads/trunk");
    await site.push(PROJECT);
    await site.push(BROKEN, "refs/heads/trunk");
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
  const withApp = (app: string, others: Record<string, string> = {}) => site.push({ ...PROJECT, "site/app.jsx": app, ...others });
  const loadedBy = async () => {
    const [, html] = await site.page("");
    const { imports } = JSON.parse(/<script type="importmap">(.*?)<\/script>/.exec(html)![1]!) as { imports: Record<string, string> };
    const preloaded = [...html.matchAll(/modulepreload" href="([^"]+)"/g)].map((match) => match[1]!);
    return { imports, preloaded };
  };

  await withApp("export default () => <p>Plain</p>;");
  const plain = await loadedBy();
  expect(Object.keys(plain.imports).sort()).toEqual(["flamingo/react", "react", "react-dom", "react-dom/client", "react/compiler-runtime", "react/jsx-runtime"]);

  await withApp(
    `import Rocket from "flamingo/icons/rocket"; const Report = () => import("./report"); export default () => <Rocket aria-label={String(Report)} />;`,
    { "site/report.jsx": `import { Chart } from "flamingo/charts"; export default () => <Chart aria-label="" data={[]} x="x" y="y" />;` },
  );
  const { imports, preloaded } = await loadedBy();
  expect(imports["flamingo/icons/rocket"]).toMatch(/^\/__flamingo\/react\/icons-\w+\/rocket\.js$/);
  expect(preloaded).toContain(imports["flamingo/icons/rocket"]);
  // Only once the report opens.
  expect(imports["flamingo/charts"]).toMatch(/^\/__flamingo\/react\/flamingo-charts-\w+\.js$/);
  expect(preloaded).not.toContain(imports["flamingo/charts"]);
  expect(preloaded.filter((file) => file.includes("chart"))).toEqual([]);
});

it("serves a document in MDX as the whole page", async () => {
  const site = await openSite("app-document");
  await site.push({ "flamingo.jsonc": manifest(), "flamingo.rules": RULES, "site/app.mdx": "# Hello\n" });
  const [status, html] = await site.page("");
  expect(status).toBe(200);
  expect(html).toContain("mount(documentPage(App));");
  expect(html).toMatch(/"flamingo\/mdx":"\/__flamingo\/react\/flamingo-mdx-\w+\.js"/);
  const [, js] = await site.page("app.mdx");
  expect(js).toContain("export default MDXContent;");
});

it("tells a page that asks for a file of an earlier React to reload", async () => {
  const res = await SELF.fetch(`${ORIGIN}/__flamingo/react/react-gone.js`);
  expect([res.status, res.headers.get("Cache-Control"), res.headers.get("Access-Control-Allow-Origin")]).toEqual([404, "no-store", "*"]);
});
