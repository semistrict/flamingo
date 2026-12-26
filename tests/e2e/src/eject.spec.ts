import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { triangleGlb } from "@flamingo/protocol/testing";
import type { Page } from "@playwright/test";
import { CLI, runCli } from "./support/cli.ts";
import { expect, test } from "./support/fixtures.ts";
import { bootstrapOrg, type Org } from "./support/flamingo.ts";
import { signInToSite, siteUrl } from "./support/site.ts";
import { REPO_DIR } from "./support/worker-process.ts";

/**
 * From a site in built-in React to one with npm packages and a Vite build, as a user does it:
 * `flamingo init`, `eject`, `pnpm add`, `dev`, `deploy`. Its packages come from the npm registry,
 * but for `flamingo/react`, which is this checkout's (`packages/react/dist-package`). What eject
 * writes and refuses in every case: `packages/cli/src/eject.test.ts`.
 */

const run = promisify(execFile);

/** Uses what a site can have: files imported, one named by address, a stylesheet, a module for later, a document, a chart and an icon. */
const APP = `import { lazy, Suspense, useState } from "react";
import { Button, Card, CardContent, CardHeader, CardTitle, Page, useAction, useLive, useLoad, useLocation, useSite } from "flamingo/react";
import { Sparkline } from "flamingo/charts";
import { createRootRoute, createRoute, createRouter, Link, Outlet, RouterProvider } from "flamingo/router";
import Rocket from "flamingo/icons/rocket";
import logo from "./images/logo.svg";
import triangle from "./triangle.glb";
import Notes from "./notes.mdx";
import { unit } from "./items";
import "./app.css";

const Later = lazy(() => import("./later.jsx"));

const root = createRootRoute({ component: Outlet });
const item = createRoute({ getParentRoute: () => root, path: "/items/$id", component: Item });
const router = createRouter({ routeTree: root.addChildren([item]) });

function Item() {
  const { id } = item.useParams();
  return <p id="item">Item {id} <Link to="/items/$id" params={{ id: Number(id) + 1 }}>Next</Link></p>;
}

// What the action reads is not there until something is chosen.
function Choice() {
  const [open, setOpen] = useState(null);
  const say = useAction(async () => setOpen({ id: open.id + "!" }));
  return open ? <Button onClick={() => say.run()}>{"Chose " + open.id}</Button> : <Button onClick={() => setOpen({ id: "soup" })}>Choose</Button>;
}

export default function App() {
  const { site } = useSite();
  const { path } = useLocation();
  const model = useLoad("model", () => site.readFile(triangle));
  const { records, loading } = useLive("items");
  return (
    <Page>
      <title>Our items</title>
      <Card>
        <CardHeader><CardTitle>Version one</CardTitle></CardHeader>
        <CardContent>
        <img alt="Logo" src={logo} />
        <p id="route">{path}</p>
        <RouterProvider router={router} />
        <Choice />
        <p id="model">{model.data?.length} bytes</p>
        <p id="items">{loading ? "…" : records.length + " " + unit}</p>
        <Rocket aria-label="Rocket" />
        <Sparkline values={[1, 3, 2]} aria-label="Items by day" />
        <Notes />
        <Suspense>
          <Later />
        </Suspense>
        </CardContent>
      </Card>
    </Page>
  );
}
`;
// Too large to be put into the module that imports it.
const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20">${'<rect width="20" height="20"/>'.repeat(300)}</svg>`;
// Small enough for Vite to put into the module, where the page could not read it.
const MODEL = triangleGlb();
const SITE = {
  "site/app.jsx": APP,
  // Beside the route /items, whose page must not be taken for it.
  "site/items.jsx": `export const unit = "items";\n`,
  "site/later.jsx": `export default () => <p id="later">Loaded later</p>;\n`,
  "site/notes.mdx": `---\ntitle: Notes\n---\n\nimport { unit } from "./items";\n\n## What is new\n\n| Version | Of |\n| --- | --- |\n| Two | {unit} |\n`,
  "site/app.css": `#route { color: rgb(1, 2, 3); background: url("./images/logo.svg") }\n`,
  "site/images/logo.svg": LOGO,
  "site/triangle.glb": MODEL,
  "site/report.html": `<!doctype html><title>Report</title><h1>Report</h1><script type="module" src="./report.js"></script>`,
  "site/report.js": `import { createSiteClient } from "/__flamingo/client.js";
const { db } = await createSiteClient();
const { records } = await db.collection("items").query();
document.querySelector("h1").textContent = "Report on " + records.length;`,
};

/** What goes wrong in the page, or on the way to it. */
function problems(page: Page): string[] {
  const found: string[] = [];
  page.on("pageerror", (error) => found.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") found.push(message.text());
  });
  return found;
}

async function write(dir: string, files: Record<string, string | Uint8Array>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
}

async function edit(file: string, change: (text: string) => string): Promise<void> {
  await writeFile(file, change(await readFile(file, "utf8")));
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Run `flamingo dev` until `stop`. */
async function startDev(dir: string, env: NodeJS.ProcessEnv): Promise<{ siteUrl: string; stop(): Promise<number | null> }> {
  const dev = spawn(process.execPath, [CLI, "dev", dir, "--port", "0"], { env, stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise<number | null>((resolve) => dev.once("exit", resolve));
  let printed = "";
  for await (const chunk of dev.stdout) {
    printed += String(chunk);
    if (printed.trimEnd().endsWith("\n}")) break;
  }
  const { siteUrl } = JSON.parse(printed) as { siteUrl: string };
  return {
    siteUrl,
    stop() {
      dev.kill("SIGINT");
      return exited;
    },
  };
}

function cliEnv(org: Org, home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    FLAMINGO_CONFIG_DIR: join(home, "flamingo"),
    FLAMINGO_URL: org.baseUrl,
    FLAMINGO_TOKEN: org.token,
    FLAMINGO_ORG_ID: org.orgId,
  };
}

/** The app at a nested route, with everything it is made of. */
async function expectApp(page: Page, url: string, version: string): Promise<void> {
  const app = page.frameLocator("#flamingo-site");
  await expect(page).toHaveURL(url);
  await expect(app.getByRole("heading", { name: version })).toBeVisible();
  await expect(app.locator("#route")).toHaveText("/items/42");
  await expect(app.locator("#item")).toHaveText("Item 42 Next");
  await expect(app.locator("#route")).toHaveCSS("color", "rgb(1, 2, 3)");
  await expect(app.locator("#items")).toHaveText("0 items");
  await expect(app.locator("#model")).toHaveText(`${MODEL.length} bytes`);
  await expect(app.locator("#later")).toHaveText("Loaded later");
  await expect(app.getByRole("img", { name: "Logo" })).toHaveJSProperty("naturalWidth", 20);
  await expect(app.getByRole("img", { name: "Rocket" })).toBeVisible();
  await expect(app.getByRole("img", { name: "Items by day" })).toBeVisible();
  await expect(app.getByRole("heading", { name: "What is new" })).toHaveId("what-is-new");
  await expect(app.getByRole("row", { name: "Two items" })).toBeVisible();
  await expect(page).toHaveTitle(/Our items/);
}

/** Not in Playwright's `test-results/`, where Vite watches nothing. */
const inTempDir = test.extend<{ root: string }>({
  root: async ({}, use) => {
    const root = await mkdtemp(join(tmpdir(), "flamingo-e2e-eject-"));
    await use(root);
    await rm(root, { recursive: true, force: true });
  },
});

inTempDir("an ejected site uses npm packages, in flamingo dev and once deployed", async ({ page, flamingo, root }) => {
  // Installing from the registry takes longer than the rest together, how much depends on the network.
  test.setTimeout(120_000);
  const org = await bootstrapOrg(flamingo.url, "Eject");
  const dir = join(root, "items");
  const env = cliEnv(org, root);
  const git = async (...args: string[]) => (await run("git", args, { cwd: dir })).stdout;
  const commit = async (message: string) => {
    await git("add", "-A");
    await git("-c", "user.name=E2E", "-c", "user.email=e2e@flamingo.test", "commit", "-m", message);
  };

  await test.step("init, then eject", async () => {
    await runCli(["init", dir], env);
    // This app is one file in site/, with a router of its own, in place of the pages of a new project.
    for (const own of ["pages", "components", "lib"]) await rm(join(dir, own), { recursive: true });
    await write(dir, SITE);
    await commit("In built-in React");
    expect(JSON.parse(await runCli(["eject", dir], env))).toMatchObject({ ejected: true });
    expect((await git("diff", "--name-only")).trim().split("\n")).toEqual(["flamingo.jsonc", "tsconfig.json"]);
  });

  await test.step("install its packages, and another one", async () => {
    const packed = await run("npm", ["pack", "--json", "--pack-destination", root], { cwd: join(REPO_DIR, "packages/react/dist-package") });
    const [{ filename }] = JSON.parse(packed.stdout) as [{ filename: string }];
    // Not on npm before the release that this checkout becomes.
    await edit(join(dir, "package.json"), (text) => text.replace(/npm:@semistrict\/flamingo-react@[^"]+/, `file:../${filename}`));
    await run("pnpm", ["add", "zustand@^5.0.0"], { cwd: dir });
    await edit(join(dir, "site/app.jsx"), (text) =>
      text
        .replace(`import logo`, `import { create } from "zustand";\nimport logo`)
        .replace("export default", "const useClicks = create((set) => ({ clicks: 0, click: () => set((s) => ({ clicks: s.clicks + 1 })) }));\n\nexport default")
        .replace("  const { path }", "  const { clicks, click } = useClicks();\n  const { path }")
        .replace("        <Suspense>", "        <button onClick={click}>{clicks} clicks</button>\n        <Suspense>"),
    );
    // Whoever runs the tests may have a server of their own at Vite's usual port.
    const port = String(await freePort());
    await edit(join(dir, "flamingo.jsonc"), (text) => text.replaceAll("5173", port));
  });

  const app = page.frameLocator("#flamingo-site");
  const wrong = problems(page);
  const goToNext = async (url: string) => {
    await app.getByRole("link", { name: "Next" }).click();
    await expect(app.locator("#item")).toHaveText("Item 43 Next");
    await expect(app.locator("#route")).toHaveText("/items/43");
    await expect(page).toHaveURL(url.replace(/42$/, "43"));
    await page.goBack();
    await expect(app.locator("#item")).toHaveText("Item 42 Next");
  };
  const useStore = async () => {
    await app.getByRole("button", { name: "0 clicks" }).click();
    await expect(app.getByRole("button", { name: "1 clicks" })).toBeVisible();
    await app.getByRole("button", { name: "Choose" }).click();
    await app.getByRole("button", { name: "Chose soup", exact: true }).click();
    await expect(app.getByRole("button", { name: "Chose soup!" })).toBeVisible();
  };

  await test.step("flamingo dev starts Vite, and shows a saved change", async () => {
    const dev = await startDev(dir, env);
    try {
      const url = `${dev.siteUrl}items/42`;
      await page.goto(url);
      await expectApp(page, url, "Version one");
      await goToNext(url);
      await useStore();
      // Not reloaded, but changed in place.
      await app.locator("body").evaluate((body) => body.setAttribute("data-same-page", ""));
      await edit(join(dir, "site/app.jsx"), (text) => text.replace("Version one", "Version two"));
      await expectApp(page, url, "Version two");
      await goToNext(url);
      await expect(app.locator("body")).toHaveAttribute("data-same-page", "");
      await page.reload();
      await expectApp(page, url, "Version two");

      await page.goto(`${dev.siteUrl}items`);
      await expect(app.locator("#route")).toHaveText("/items");
      await page.goto(`${dev.siteUrl}report`);
      await expect(app.getByRole("heading")).toHaveText("Report on 0");
      expect(wrong).toEqual([]);
      await page.goto("about:blank");
    } finally {
      expect(await dev.stop()).toBe(0);
    }
  });

  await test.step("flamingo deploy builds it, and a nested route survives a reload", async () => {
    await commit("Ejected");
    const { siteId } = JSON.parse(await runCli(["deploy", dir, "--create"], env)) as { siteId: string };
    await signInToSite(page, org, siteId);
    const url = siteUrl(org, siteId, "/items/42");
    await page.goto(url);
    await expectApp(page, url, "Version two");
    await goToNext(url);
    await useStore();
    await page.reload();
    await expectApp(page, url, "Version two");

    await page.goto(siteUrl(org, siteId, "/report"));
    await expect(app.getByRole("heading")).toHaveText("Report on 0");
    expect(wrong).toEqual([]);
  });
});
