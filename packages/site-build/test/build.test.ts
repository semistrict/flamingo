import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { build, buildProject, built, directoryOf, errorsOf, textOf } from "./site.ts";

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
    // Other tests build at the same time.
    const temp = await directoryOf({});
    vi.stubEnv("TMPDIR", temp);

    const app = await buildProject(dir);
    vi.unstubAllEnvs();

    if (!app.ok) throw new Error(JSON.stringify(app.errors));
    expect(textOf(app, app.app.entry)).not.toContain("from-env");
    expect(await readdir(dir, { recursive: true })).toEqual(before);
    expect(await readdir(temp)).toEqual([]);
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

  it("makes each file a page, which loads when it is opened", async () => {
    const files = { "pages/__root.jsx": ROOT, "pages/index.jsx": route("/", "the-start"), "pages/items.$id.tsx": route("/items/$id", "one-item") };
    const dir = await directoryOf(files);
    const app = await buildProject(dir, { dir: "pages" });

    if (!app.ok) throw new Error(JSON.stringify(app.errors));
    const withPage = app.app.modules.map((path) => textOf(app, path)).join("\n");
    expect(withPage).toContain("/items/$id");
    expect(withPage).not.toContain("the-start");
    expect(withPage).not.toContain("one-item");
    expect([...app.files.keys()].filter((path) => textOf(app, path).includes("one-item"))).toHaveLength(1);
    expect(await readFile(join(dir, "pages/items.$id.tsx"), "utf8")).toBe(files["pages/items.$id.tsx"]);
  });

  it("returns them as a module, for editors to read their types", async () => {
    const { routeTree } = await build({ "__root.jsx": ROOT, "index.jsx": route("/", "x") }, { dir: "pages" });
    expect(routeTree).toContain("declare module 'flamingo/router'");
    expect(routeTree).toContain("'./pages/index'");
  });

  it("needs no root route: a page then has nothing around it", async () => {
    const files = { "index.tsx": route("/", "the-start"), "items.$id.tsx": route("/items/$id", "one-item") };
    const { routeTree, app, files: made } = await built(files, { dir: "pages" });
    expect(routeTree).toContain("const rootRouteImport = createRootRoute()");
    expect(routeTree).not.toContain("__root'");
    expect(app.modules.length).toBeGreaterThan(0);
    expect([...made.values()].some((bytes) => new TextDecoder().decode(bytes).includes("one-item"))).toBe(true);
  });

  it("has Tailwind for the pages and what they import, in the organization's theme", async () => {
    const styled = (text: string, className: string) => route("/", text).replace("<p>", `<p className="${className}">`);
    const app = await built(
      {
        "index.tsx": `import { Card } from "@/components/card";\nimport "@/lib/names";\n${styled("x", "p-4 text-muted-foreground dark:underline")}\nexport const used = Card;`,
        "@/components/card.tsx": 'export const Card = () => <div className="rounded-lg border bg-card" />;',
        "@/lib/names.ts": 'export const NAMES = "grid-cols-3";',
        "@/bindings/tasks.ts": 'const NOT_A_CLASS = "rotate-45";',
        "@/README.md": "skew-x-12",
      },
      { dir: "pages" },
    );
    const css = app.app.styles.map((path) => textOf(app, path)).join("\n");
    expect(css).toMatch(/\.text-muted-foreground\{color:var\(--muted-foreground\)!important\}/);
    for (const name of [".p-4{", ".bg-card{", ".grid-cols-3{", "data-flamingo-appearance", "prefers-color-scheme"]) expect(css).toContain(name);
    for (const name of ["rotate-45", "skew-x-12"]) expect(css).not.toContain(name);
  });

  it("has classes for motion, which is off for who wants none", async () => {
    const page = route("/", "x").replace("<p>", '<p className="animate-rise stagger ease-spring animate-reveal">');
    const app = await built({ "index.jsx": page }, { dir: "pages" });
    const css = textOf(app, app.app.styles[0]!);
    for (const part of ["@keyframes flamingo-rise", "sibling-index()", "animation-timeline:view()", "linear(", "prefers-reduced-motion"]) expect(css).toContain(part);
  });

  it("takes a tailwind.css of the project's own in place of that", async () => {
    const own = '@import "flamingo/tailwind.css";\n@source "./pages";\n@theme { --color-brand: #123456; }\n';
    const page = route("/", "x").replace("<p>", '<p className="bg-brand">');
    const app = await built({ "index.jsx": page, "@/tailwind.css": own }, { dir: "pages" });
    expect(textOf(app, app.app.styles[0]!)).toContain("#123456");
  });

  it("leaves an app in one file its own styles", async () => {
    const app = await built({ "app.jsx": 'export default () => <p className="p-4">Hello</p>;' });
    expect(app.app.styles).toEqual([]);
  });
});

describe("types", () => {
  const PAGE = `import { createFileRoute, Link } from "flamingo/router";
import { count } from "@/lib/count";
export const Route = createFileRoute("/")({ component: Page });
function Page() { return <Link to="/">{count.toFixed()}</Link>; }`;

  it("are checked when asked to, with those of React and Flamingo's packages", async () => {
    const files = { "index.tsx": PAGE, "@/lib/count.ts": "export const count: number = 1;" };
    expect((await built(files, { dir: "pages", checksTypes: true })).ok).toBe(true);
    const wrong = { "index.tsx": PAGE.replace('to="/"', 'to="/nowhere"'), "@/lib/count.ts": 'export const count: number = "one";' };
    expect(await errorsOf(wrong, { dir: "pages", checksTypes: true })).toEqual([
      { path: "lib/count.ts", line: 1, column: 14, message: "TS2322: Type 'string' is not assignable to type 'number'." },
      { path: "pages/index.tsx", line: 4, column: expect.any(Number), message: expect.stringContaining("TS2322: Type '\"/nowhere\"' is not assignable") },
    ]);
    expect((await build(wrong, { dir: "pages" })).ok).toBe(true);
  });

  it("are not checked of what is no part of the site, or in JavaScript", async () => {
    const files = { "index.tsx": PAGE, "@/lib/count.ts": "export const count = 1;", "@/scripts/seed.ts": 'const a: number = "";', "@/lib/old.js": "null.a.b;" };
    expect((await built(files, { dir: "pages", checksTypes: true })).ok).toBe(true);
  });

  it("know the site's stored bindings", async () => {
    const files = {
      "@/bindings/polls.ts": `import { RpcTarget } from "cloudflare:workers";
class Poll extends RpcTarget {
  constructor(private env: BindingEnv, private id: string) { super(); }
  async vote(choice: string): Promise<{ votes: number }> { await this.env.DB.get(this.id); return { votes: choice.length }; }
}
export default class Polls {
  declare private env: BindingEnv;
  async poll(id: string): Promise<Poll> { return new Poll(this.env, id); }
}`,
      "app.tsx": `import { useAction, useEnv } from "flamingo/react";
import type Polls from "@/bindings/polls";
export default function App() {
  const { POLLS } = useEnv<{ POLLS: Polls }>();
  const vote = useAction(async () => (await POLLS.poll("a").vote("Ramen")).votes.toFixed());
  return <button onClick={vote.run}>Vote</button>;
}`,
    };
    expect((await built(files, { checksTypes: true })).ok).toBe(true);
    const wrong = { ...files, "app.tsx": files["app.tsx"].replace('vote("Ramen")', "vote(1)") };
    expect(await errorsOf(wrong, { checksTypes: true })).toEqual([expect.objectContaining({ path: "site/app.tsx", line: 5 })]);
  });

  it("goes by the project's own settings", async () => {
    const loose = '{ "extends": "./.flamingo/tsconfig.json", "compilerOptions": { "strict": false } }';
    const files = { "app.tsx": "export default function App(props) { return <p>{props.a}</p>; }" };
    expect(await errorsOf(files, { checksTypes: true })).toEqual([expect.objectContaining({ path: "site/app.tsx", message: expect.stringContaining("TS7006") })]);
    expect((await built({ ...files, "@/tsconfig.json": loose }, { checksTypes: true })).ok).toBe(true);
  });
});

describe("files beside the site", () => {
  it("are imported from the project's root, and by each other", async () => {
    const app = await built(
      {
        "app.jsx": `import "@/app.css";
import { lazy } from "react";
import Card from "@/components/card";
const Later = lazy(() => import("@/components/later.jsx"));
export default () => <Card><Later /></Card>;`,
        "@/app.css": ".page { color: red }",
        "@/components/card.jsx": `import { NAME } from "../lib/name.js";
import { Row } from "./row.tsx";
import Words from "@/components/words.mdx";
import logo from "@/components/logo.png";
export default function Card({ children }) { return <Row><img src={logo} alt={NAME} /><Words />{children}</Row>; }`,
        "@/components/row.tsx": "export const Row = ({ children }: { children: unknown }) => <div>{children as string}</div>;",
        "@/components/later.jsx": 'export default () => <p>{"shown-later"}</p>;',
        "@/components/words.mdx": "Some *words*.",
        "@/components/logo.png": "png",
        "@/lib/name.js": 'export const NAME = "from-lib";',
      },
      { dir: "pages" },
    );
    const js = textOf(app, app.app.entry);
    expect(js).toContain("from-lib");
    // Compiled as the site's own files are.
    expect(js).toContain("react/compiler-runtime");
    expect(js).not.toContain("shown-later");
    expect(textOf(app, app.app.styles[0]!)).toContain("red");
    const names = [...app.beside].map((file) => file.split("/").slice(-2).join("/"));
    expect(names).toEqual(expect.arrayContaining(["components/card.jsx", "components/row.tsx", "components/later.jsx", "lib/name.js"]));
  });

  it("are known when they are not there yet", async () => {
    const result = await build({ "app.jsx": `import "@/lib/soon.js";\n${APP}` });
    expect(result.ok).toBe(false);
    expect([...result.beside]).toEqual([expect.stringMatching(/\/lib\/soon\.js$/)]);
  });
});
