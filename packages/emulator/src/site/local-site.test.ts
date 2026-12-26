import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSite, type SiteCompileEvent } from "./local-site.ts";
import { ChangeWatcher } from "./watch.ts";

let projectDir: string;
let events: SiteCompileEvent[];
let site: LocalSite;

const siteIn = (dir: string) =>
  new LocalSite({ siteDir: join(projectDir, dir), projectDir, siteName: "tasks", reloads: true, onCompile: (event) => events.push(event) });

beforeEach(async () => {
  projectDir = await mkdtemp(join(tmpdir(), "flamingo-local-site-"));
  events = [];
  site = siteIn("site");
});
afterEach(() => rm(projectDir, { recursive: true, force: true }));

async function write(files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(projectDir, path)), { recursive: true });
    await writeFile(join(projectDir, path), text);
  }
}

const get = (route: string) => site.resolvePage(route, true);

const APP = {
  "flamingo.jsonc": `{ "name": "tasks" }`,
  "site/app.jsx": `import { Row } from "./parts/row";\nimport "./app.css";\nexport default () => <Row />;\n`,
  "site/parts/row.tsx": `export const Row = (props: { a?: string }) => <p>{props.a}</p>;\n`,
  "site/app.css": "p { margin: 0 }",
};

describe("an app's files", () => {
  it("answers pages with what the Worker writes their HTML from, and the rest as it is", async () => {
    await write({ ...APP, "site/report.html": "<title>Report</title>" });
    const page = (await get("/"))!;
    expect(page).toMatchObject({
      contentType: "text/html; charset=utf-8",
      app: { entry: expect.stringMatching(/^assets\/app-.+\.js$/), styles: [expect.stringMatching(/^assets\/app-.+\.css$/)] },
    });
    expect(page).not.toHaveProperty("body");
    expect(await get("/tasks/42")).toEqual(page);
    expect(await get(`/${page.app!.entry}`)).toMatchObject({
      contentType: "application/javascript; charset=utf-8",
      body: expect.stringContaining("react/jsx-runtime"),
    });
    expect(await get("/report")).toMatchObject({ route: "/report.html", title: "Report" });
    expect(await get("/gone.js")).toBeNull();
    // Its source is not part of the site.
    expect(await get("/app.jsx")).toBeNull();
  });

  it("are built anew when one has changed", async () => {
    await write(APP);
    const before = await get("/");
    expect(await get("/")).toEqual(before);
    await write({ "site/parts/row.js": "export const Row = () => null;" });
    expect((await get("/"))!.app!.entry).not.toBe(before!.app!.entry);
  });

  it("are its pages, whose types an editor finds beside the project", async () => {
    site = siteIn("pages");
    await write({
      "flamingo.jsonc": `{ "site": { "dir": "pages" } }`,
      "pages/__root.jsx": `import { createRootRoute } from "flamingo/router";\nexport const Route = createRootRoute();\n`,
      "pages/tasks.$id.jsx": `import { createFileRoute } from "flamingo/router";\nexport const Route = createFileRoute("/tasks/$id")({ component: () => null });\n`,
    });
    expect(await get("/tasks/42")).toHaveProperty("app");
    // Nothing lands in a project whose editor has nothing yet.
    expect(existsSync(join(projectDir, ".flamingo"))).toBe(false);
    await write({ ".flamingo/.gitignore": "*", "pages/index.jsx": `import { createFileRoute } from "flamingo/router";\nexport const Route = createFileRoute("/")({ component: () => null });\n` });
    expect(await get("/")).toHaveProperty("app");
    expect(await readFile(join(projectDir, ".flamingo/site/routeTree.gen.ts"), "utf8")).toContain("../../pages/tasks.$id");
  });

  it("leaves what site.build writes as it is", async () => {
    await write({ ...APP, "flamingo.jsonc": `{ "site": { "build": "true" } }`, "site/index.html": "built" });
    expect(await get("/")).toMatchObject({ body: "built" });
    expect(await get("/app.jsx")).toMatchObject({ contentType: "application/octet-stream" });
  });
});

describe("an app that cannot be built", () => {
  it("shows where and why on its pages, tells once, and recovers", async () => {
    await write({ ...APP, "site/app.jsx": `export default () => (\n\t<p>1 & 2 <b></p>\n);\n`, "site/logo.svg": "<svg/>" });
    const page = (await get("/tasks/42"))!;
    expect(page).not.toHaveProperty("app");
    expect(page.body).toMatch(/site\/app\.jsx:2:\d+/);
    expect(page.body).toContain("\t&lt;p&gt;1 &amp; 2 &lt;b&gt;&lt;/p&gt;");
    expect(page.body).toContain("console.error(");
    await get("/");
    expect(events).toEqual([{ ok: false, errors: [expect.objectContaining({ path: "site/app.jsx", line: 2 })] }]);
    expect(await get("/logo.svg")).toMatchObject({ body: "<svg/>" });

    await write(APP);
    expect(await get("/")).toHaveProperty("app");
    expect(events.at(-1)).toEqual({ ok: true });
  });

  it("follows the manifest: 'spa' cannot be off", async () => {
    await write({ ...APP, "flamingo.jsonc": `{ "name": "tasks", "site": { "spa": false } }` });
    expect((await get("/"))!.body).toContain("flamingo.jsonc");
    expect(events).toMatchObject([{ ok: false, errors: [{ path: "flamingo.jsonc", hint: "Remove 'spa' from 'site'." }] }]);
    await write({ "flamingo.jsonc": APP["flamingo.jsonc"] });
    expect(await get("/")).toHaveProperty("app");
  });

  it("names a file that two routes would share", async () => {
    await write({ ...APP, "site/index.html": "hi" });
    expect((await get("/"))!.body).toContain("site/index.html");
  });
});

describe("a file that is being saved", () => {
  /** Long enough for a request to see the file as it is in between. */
  const inBetween = () => new Promise((resolve) => setTimeout(resolve, 15));

  it("is not shown empty", async () => {
    await write(APP);
    await get("/");
    await truncate(join(projectDir, "site/app.jsx"));
    const page = get("/");
    await inBetween();
    await write(APP);
    expect(await page).toHaveProperty("app");
    expect(events).toEqual([]);
  });

  it("is not taken for a deleted one while its editor replaces it", async () => {
    await write(APP);
    await rename(join(projectDir, "site/app.jsx"), join(projectDir, "site/app.jsx~"));
    const page = get("/");
    await inBetween();
    await write({ "site/app.jsx": APP["site/app.jsx"] });
    expect(await page).toHaveProperty("app");
  });
});

/** What waits for builds, which take more than the usual second when other tests run beside them. */
const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 15_000 });

describe("watching", () => {
  let seen: string[];
  let watcher: ChangeWatcher;

  const watch = async () => {
    seen = [];
    watcher = new ChangeWatcher(
      () => site.watched(),
      async (revision) => void seen.push(revision),
    );
    await watcher.start();
  };
  afterEach(() => watcher.close());
  /** The watcher has seen the files as they are now. */
  const settled = () => eventually(async () => expect(watcher.revision).toBe((await site.watched()).revision));

  it("follows the files beside the site that its app uses, from when it uses them", async () => {
    const card = (text: string) => `export default () => <p>${text}</p>;\n`;
    await write({ "flamingo.jsonc": "{}", "README.md": "", "components/card.jsx": card("one"), "site/app.jsx": card("alone") });
    await site.build();
    await watch();
    await write({ "components/card.jsx": card("two!") });
    await settled();
    expect(seen).toEqual([]);

    await write({ "site/app.jsx": `import Card from "@/components/card";\nimport { NAME } from "@/lib/name";\nexport default () => <Card>{NAME}</Card>;\n` });
    await eventually(() => expect(events).toMatchObject([{ ok: false, errors: [{ message: "There is no file 'lib/name'." }] }]));
    await write({ "lib/name.js": `export const NAME = "one";\n` });
    await eventually(() => expect(events.at(-1)).toEqual({ ok: true }));
    await settled();
    const before = await get("/");
    const count = seen.length;
    await write({ "components/card.jsx": card("three") });
    await eventually(() => expect(seen).toHaveLength(count + 1));
    expect((await get("/"))!.app!.entry).not.toBe(before!.app!.entry);
    await write({ "README.md": "Not the site's" });
    await settled();
    expect(seen).toHaveLength(count + 1);
  });

  it("announces each change of the site and its settings once, whatever the kind of site", async () => {
    await write({ "flamingo.jsonc": "{}", "site/index.html": "one" });
    await watch();
    expect(seen).toEqual([]);

    await write({ "site/index.html": "two!" });
    await eventually(() => expect(seen).toHaveLength(1));
    await write({ "flamingo.jsonc": `{ "site": { "hideChrome": true } }` });
    await eventually(() => expect(seen).toHaveLength(2));
    // In a directory that was not there before.
    await write({ "site/deep/er/page.html": "new" });
    await settled();
    await write({ "site/deep/er/page.html": "newer" });
    await settled();
    expect(new Set(seen).size).toBe(seen.length);
    expect((await get("/deep/er/page"))!.body).toBe("newer");
  });

  it("says nothing of files that are not the site's", async () => {
    await write({ "site/index.html": "one", "site/node_modules/a.js": "", "notes.txt": "" });
    await watch();
    await write({ "site/node_modules/a.js": "changed", "notes.txt": "changed", "site/.index.html.swp": "x" });
    await write({ "site/index.html": "two!" });
    await eventually(() => expect(seen).toHaveLength(1));
    await settled();
    expect(seen).toHaveLength(1);
  });

  it("follows a directory that a build deletes and writes anew", async () => {
    await write({ "flamingo.jsonc": `{ "site": { "build": "true" } }`, "site/index.html": "one" });
    await watch();
    await rm(join(projectDir, "site"), { recursive: true });
    await eventually(async () => expect((await site.watched()).revision).toBeNull());
    await write({ "site/index.html": "two!" });
    await settled();
    await write({ "site/index.html": "three" });
    await settled();
    expect((await get("/"))!.body).toBe("three");
  });

  it("follows a directory that is another one before anybody could look, which Linux may give the same inode", async () => {
    await write({ "flamingo.jsonc": `{ "site": { "build": "true" } }`, "site/index.html": "one" });
    await watch();
    const directory = join(projectDir, "site");
    rmSync(directory, { recursive: true });
    mkdirSync(directory);
    writeFileSync(join(directory, "index.html"), "two!");
    await settled();
    await write({ "site/index.html": "three" });
    await settled();
    expect((await get("/"))!.body).toBe("three");
  });
});
