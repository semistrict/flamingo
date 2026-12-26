import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildTools } from "../src/index.ts";
import { build, buildDirectory, built, directoryOf, textOf } from "./site.ts";

const APP = "export default function App() { return <p>Hello</p>; }\n";

describe("buildSiteApp", () => {
  it("leaves React and Flamingo's packages to the page, and says which it needs", async () => {
    const app = await built({
      "app.jsx": `import { Button } from "flamingo/react";
import Rocket from "flamingo/icons/rocket";
const later = () => import("flamingo/charts");
export default function App() { return <Button onClick={later}><Rocket /></Button>; }`,
    });

    expect(app.app).toEqual({
      entry: expect.stringMatching(/^assets\/app-.+\.js$/),
      modules: [app.app.entry],
      styles: [],
      packages: { page: ["flamingo/icons/rocket"], later: ["flamingo/charts"] },
    });
    expect([...app.files.keys()]).toEqual([app.app.entry]);
    expect(textOf(app, app.app.entry)).toContain('from"flamingo/react"');
  });

  it("lists what loads with the page, and not what is loaded later", async () => {
    const app = await built({
      "app.jsx": `import "./app.css";
import { lazy } from "react";
const Report = lazy(() => import("./report.jsx"));
export default function App() { return <Report />; }`,
      "app.css": ".page { color: red }",
      "report.jsx": `import "./report.css";
import { BarChart } from "flamingo/charts";
export default () => <BarChart data={[]} />;`,
      "report.css": ".report { color: blue }",
    });

    const [style] = app.app.styles;
    expect(app.app.styles).toHaveLength(1);
    expect(textOf(app, style!)).toContain("red");
    expect(app.app.modules.some((path) => path.includes("report"))).toBe(false);
    expect(app.app.packages).toEqual({ page: [], later: ["flamingo/charts"] });
    expect([...app.files.keys()].filter((path) => path.includes("report"))).toHaveLength(2);
  });

  it("has what a build can do: CSS modules, data, and the text or address of any file", async () => {
    const app = await built({
      "app.jsx": `import styles from "./app.module.css";
import data from "./data.json";
import table from "./table.csv?raw";
import logo from "./logo.png";
export default () => <img className={styles.logo} src={logo} alt={data.name + table} />;`,
      "app.module.css": ".logo { width: 1em }",
      "data.json": '{ "name": "from-json" }',
      "table.csv": "from,csv",
      "logo.png": "png",
    });

    const js = textOf(app, app.app.entry);
    expect(js).toContain("from-json");
    expect(js).toContain("from,csv");
    // An address, however small the file.
    expect([...app.files.keys()].some((path) => /^assets\/logo-.+\.png$/.test(path))).toBe(true);
  });

  it("compiles with React Compiler", async () => {
    const app = await built({ "app.jsx": "export default function App({ name }) { return <p>{name.toUpperCase()}</p>; }" });
    expect(textOf(app, app.app.entry)).toContain("react/compiler-runtime");
  });

  it("puts a page around a document", async () => {
    const app = await built({ "app.mdx": "---\ntitle: Handbook\n---\n\n# Welcome\n\n| a | b |\n| - | - |\n| 1 | 2 |\n" });
    const js = textOf(app, app.app.entry);
    expect(js).toContain("Welcome");
    expect(js).not.toContain("title: Handbook");
    expect(app.app.packages?.page).toEqual(["flamingo/mdx"]);
  });

  it("reads no settings from around the site, and leaves nothing there", async () => {
    const dir = await directoryOf({
      // The types it extends are not in Git.
      "tsconfig.json": '{ "extends": "./.flamingo/tsconfig.json" }',
      "vite.config.js": "throw new Error('not this one')",
      "postcss.config.js": "throw new Error('nor this')",
      "site/.env": "VITE_SECRET=from-env",
      "site/app.tsx": "const name: string = String(import.meta.env.VITE_SECRET);\nexport default () => <p>{name}</p>;",
    });
    const before = await readdir(dir, { recursive: true });
    const tools = await buildTools();
    // Other tests build at the same time.
    const workDir = join(tools.workDir, "of-this-test");

    const app = await buildDirectory(join(dir, "site"), { tools: { ...tools, workDir } });

    if (!app.ok) throw new Error(JSON.stringify(app.errors));
    expect(textOf(app, app.app.entry)).not.toContain("from-env");
    expect(await readdir(dir, { recursive: true })).toEqual(before);
    expect(await readdir(workDir)).toEqual([]);
  });

  it("names files by what is in them, wherever the site is", async () => {
    const files = { "app.jsx": 'import "./app.css";\n' + APP, "app.css": "p { color: red }" };
    const [first, second] = [await built(files), await built(files)];
    expect(second.app).toEqual(first.app);
    expect(second.files).toEqual(first.files);
  });
});

describe("routes from the names of files", () => {
  const ROOT = `import { createRootRoute, Outlet } from "flamingo/router";
export const Route = createRootRoute({ component: () => <main><Outlet /></main> });`;
  const route = (path: string, text: string) => `import { createFileRoute } from "flamingo/router";
export const Route = createFileRoute("${path}")({ component: Page });
function Page() { return <p>${text}</p>; }`;

  it("needs no app.jsx, and loads each page when it is opened", async () => {
    const files = { "routes/__root.jsx": ROOT, "routes/index.jsx": route("/", "the-start"), "routes/items.$id.tsx": route("/items/$id", "one-item") };
    const dir = await directoryOf(files);
    const app = await buildDirectory(dir);

    if (!app.ok) throw new Error(JSON.stringify(app.errors));
    const withPage = app.app.modules.map((path) => textOf(app, path)).join("\n");
    expect(withPage).toContain("/items/$id");
    expect(withPage).not.toContain("the-start");
    expect(withPage).not.toContain("one-item");
    expect([...app.files.keys()].filter((path) => textOf(app, path).includes("one-item"))).toHaveLength(1);
    expect(await readFile(join(dir, "routes/items.$id.tsx"), "utf8")).toBe(files["routes/items.$id.tsx"]);
  });

  it("gives an app of the site's own the routes to make its router with", async () => {
    const app = await built({
      "app.tsx": `import { createRouter, RouterProvider } from "flamingo/router";
import { routeTree } from "./routeTree.gen";
const router = createRouter({ routeTree, defaultPreload: "intent" });
export default () => <RouterProvider router={router} />;`,
      "routes/__root.tsx": ROOT,
      "routes/index.tsx": route("/", "the-start"),
    });
    expect(textOf(app, app.app.entry)).toContain("defaultPreload");
  });

  it("writes them where an editor can read their types", async () => {
    const dir = await directoryOf({ "site/routes/__root.jsx": ROOT, "site/routes/index.jsx": route("/", "x") });
    const routeTree = join(dir, "routeTree.gen.ts");
    await buildDirectory(join(dir, "site"), { routeTree });
    const text = await readFile(routeTree, "utf8");
    expect(text).toContain("declare module 'flamingo/router'");
    expect(text).toContain("./site/routes/index");
  });

  it("leaves a directory of that name alone that has no root route", async () => {
    expect((await build({ "app.jsx": APP, "routes/list.js": "export const routes = [];" })).ok).toBe(true);
  });
});
