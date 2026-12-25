import { buildSiteApp } from "@flamingo/core";
import { formatSiteError } from "@flamingo/protocol";
import { describe, expect, it } from "vitest";
import { nodeSiteCompiler } from "./node.ts";

const compiler = nodeSiteCompiler();
const text = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);

function build(files: Record<string, string>, dir?: string) {
  const encoder = new TextEncoder();
  return buildSiteApp({ files: new Map(Object.entries(files).map(([path, source]) => [path, encoder.encode(source)])), compiler, dir });
}

/** What is wrong with a site, as people read it. */
async function errorsOf(files: Record<string, string>, dir?: string): Promise<string[]> {
  const result = await build(files, dir);
  return result.ok ? [] : result.errors.map(formatSiteError);
}

const APP = "export default function App() { return <p>Hi</p>; }";

describe("building a site's app", () => {
  it("compiles modules in place and says what a page loads", async () => {
    const result = await build({
      "app.jsx": `import { Row } from "./parts/row"; import "./app.css"; import { sum } from "./lib/sum.js"; import logo from "./logo.svg";
const Later = () => import("./later");
export default () => <Row total={sum()} logo={logo} later={Later} />;`,
      "parts/row.tsx": `import "./row.css"; import type { Total } from "../types"; import App from "../app"; export const Row = ({ total }: { total: Total }) => <p title={String(App)}>{total}</p>;`,
      "parts/row.css": "p {}",
      "app.css": "body {}",
      "lib/sum.js": `import { one } from "./one.mjs"; export const sum = () => one`,
      "lib/one.mjs": `export const one = 1`,
      "later.jsx": `import "./later.css"; import { one } from "./lib/one.mjs"; import "./after"; export default one;`,
      "after.ts": `export const after: number = 1;`,
      "later.css": "",
      "types.ts": "export type Total = number;",
      "logo.svg": "<svg/>",
      "report.html": "<h1>Report</h1>",
    });
    if (!result.ok) throw new Error(result.errors.map(formatSiteError).join("\n"));
    expect(result.app).toEqual({
      entry: "app.jsx",
      modules: ["app.jsx", "parts/row.tsx", "lib/sum.js", "lib/one.mjs"],
      styles: ["parts/row.css", "app.css", "later.css"],
    });
    expect([...result.files.keys()]).toHaveLength(12);
    expect(text(result.files.get("parts/row.tsx"))).toContain(`import App from "../app.jsx";`);
    expect(text(result.files.get("types.ts"))).toBe("export {};\n");
    expect(text(result.files.get("lib/sum.js"))).toBe(`import { one } from "./one.mjs"; export const sum = () => one`);
    expect(text(result.files.get("report.html"))).toBe("<h1>Report</h1>");
  });

  it("refuses a second entry, and an index.html beside one", async () => {
    expect(await errorsOf({ "app.jsx": APP, "app.tsx": APP, "index.html": "" })).toEqual([
      "site/app.jsx: This site has both site/app.jsx and site/app.tsx, and only one of them can be the app. Delete the one you do not use.",
      "site/index.html: This site has both site/index.html and site/app.jsx, and only one of them can answer '/'. Delete site/index.html: an app needs no HTML of its own. To keep the page beside the app, rename it, for example to site/about.html, and link to it as '/about.html'.",
    ]);
  });

  it("asks for the entry's default export", async () => {
    expect(await errorsOf({ "app.jsx": "export function App() { return <p/>; }" })).toEqual([
      "site/app.jsx: app.jsx has no default export, and that is the component Flamingo renders. Write 'export default' before the app's component.",
    ]);
  });

  it("says everything that is wrong, by file and place", async () => {
    const errors = await errorsOf({
      "app.jsx": `import { a } from "./list";\nimport { b } from "zod";\nexport default () => <p>{a}{b}</p>;`,
      "list.jsx": `import { pad } from "left-pad";\nimport "./missing";\nexport const a = pad;`,
      "alone.jsx": "\n  <p>",
    });
    expect(errors.map((error) => error.split(" ")[0])).toEqual([
      expect.stringMatching(/^site\/alone\.jsx:2:\d+:$/),
      "site/app.jsx:2:19:",
      "site/list.jsx:1:21:",
      "site/list.jsx:2:8:",
    ]);
  });

  it("does not check what modules outside the app import", async () => {
    expect(await errorsOf({ "app.jsx": APP, "row.test.jsx": `import { it } from "a-test-runner"; it();` })).toEqual([]);
  });

  it("reads JavaScript the app reaches, and only that", async () => {
    expect(await errorsOf({ "app.jsx": APP, "old.js": "this is no JavaScript" })).toEqual([]);
    expect(await errorsOf({ "app.jsx": `import "./a.js"; ${APP}`, "a.js": `import "./b.js"`, "b.js": `import x from "left-pad"; let` })).toEqual([
      expect.stringMatching(/^site\/b\.js:1:\d+: /),
    ]);
  });

  it("says which of Flamingo's packages the page needs, and which only later", async () => {
    const result = await build({
      "app.jsx": `import Rocket from "flamingo/icons/rocket"; import { Card } from "flamingo/react"; import { useState } from "react";
const Report = () => import("./report"); const Undo = () => import("flamingo/icons/undo"); export default () => <Card><Rocket />{String([Report, Undo, useState])}</Card>;`,
      "report.tsx": `import { Chart } from "flamingo/charts"; import type { IconProps } from "flamingo/icons/x"; import Rocket from "flamingo/icons/rocket"; export default (props: IconProps) => <Chart {...props} x="a" y="b" data={[Rocket]} aria-label="a" />;`,
    });
    if (!result.ok) throw new Error(result.errors.map(formatSiteError).join("\n"));
    expect(result.app.packages).toEqual({ page: ["flamingo/icons/rocket"], later: ["flamingo/icons/undo", "flamingo/charts"] });

    const plain = await build({ "app.jsx": APP });
    expect(plain.ok && "packages" in plain.app).toBe(false);
  });

  it("can be a document, or have some", async () => {
    const page = await build({ "app.mdx": `import Notes from "./notes.mdx"\n\n# Hi\n\n<Notes />\n`, "notes.mdx": "Text" });
    expect(page.ok && page.app).toEqual({ entry: "app.mdx", modules: ["app.mdx", "notes.mdx"], styles: [], packages: { page: ["flamingo/mdx"], later: [] } });

    const later = await build({ "app.jsx": `const Notes = () => import("./notes.mdx"); ${APP} Notes;`, "notes.mdx": "Text" });
    expect(later.ok && later.app.packages).toEqual({ page: [], later: ["flamingo/mdx"] });

    expect(await errorsOf({ "app.jsx": `import text from "./notes.md"; ${APP} text;`, "notes.md": "Text" })).toEqual([
      "site/app.jsx:1:18: './notes.md' is plain Markdown, which cannot be imported. Rename it to notes.mdx and import that: its default export is a component that shows the text.",
    ]);
  });

  it("names files from the site's directory", async () => {
    const files = { "app.jsx": `import "../lib/x"; import "./y"; ${APP}` };
    expect(await errorsOf(files, "./web/site/")).toEqual([
      "web/site/app.jsx:1:8: '../lib/x' is outside web/site/, and a page can only load the files in there. Move the file there and import it from its new place.",
      "web/site/app.jsx:1:27: There is no file 'web/site/y'. Check the name, or add the file.",
    ]);
    expect((await errorsOf(files, "."))[1]).toMatch(/^app\.jsx:1:27: There is no file 'y'/);
  });
});

describe("imports an app cannot have", () => {
  const NPM = "Built in are 'react', 'react-dom', 'flamingo/react', 'flamingo/router', 'flamingo/charts', 'flamingo/table', 'flamingo/csv', 'flamingo/command', 'flamingo/combobox', 'flamingo/calendar', 'flamingo/editor', 'flamingo/sortable', 'flamingo/3d', 'flamingo/mdx' and 'flamingo/icons/<name>'. Run 'npx @semistrict/flamingo eject' to use npm packages.";
  it.each([
    ["left-pad", `This site cannot import 'left-pad'. ${NPM}`],
    ["bootstrap/dist/bootstrap.css", `This site cannot import 'bootstrap/dist/bootstrap.css'. ${NPM}`],
    ["react-dom/server", `This site cannot import 'react-dom/server'. ${NPM}`],
    ["/npm/htm@3.1.1", `This site cannot import '/npm/htm@3.1.1'. ${NPM}`],
    ["https://example.com/x.js", `This site cannot import 'https://example.com/x.js'. Pages cannot load code from other places. ${NPM}`],
    ["react-dom/client", "This site cannot import 'react-dom/client'. Flamingo renders the app: export its component as the default export of app.jsx or app.tsx."],
    ["react/jsx-runtime", "This site cannot import 'react/jsx-runtime'. Write JSX and remove this import: compiling adds what JSX needs."],
    ["/__flamingo/client.js", "This site cannot import '/__flamingo/client.js'. Use useSite() from 'flamingo/react': it has db and site."],
    ["@flamingo/client", "This site cannot import '@flamingo/client'. Use useSite() from 'flamingo/react': it has db and site."],
    ["/__flamingo/ui.js", "This site cannot import '/__flamingo/ui.js'. Use the hooks and components of 'flamingo/react'."],
    ["recharts", "This site cannot import 'recharts'. Use 'flamingo/charts', which is built in and has the site's theme."],
    ["react-router-dom", "This site cannot import 'react-router-dom'. Use 'flamingo/router', which is built in and has the site's theme."],
    ["lucide-react", "This site cannot import 'lucide-react'. Import each icon by its name on lucide.dev/icons: import Rocket from 'flamingo/icons/rocket'."],
    ["flamingo/icons/Trash2", "This site cannot import 'flamingo/icons/Trash2'. Icons are named as on lucide.dev/icons, in lower case with dashes: there is 'flamingo/icons/trash-2'."],
    ["flamingo/icons/left-pad", "This site cannot import 'flamingo/icons/left-pad'. Icons are named as on lucide.dev/icons, in lower case with dashes."],
    ["node:fs", "This site cannot import 'node:fs'. Pages run in the browser, which has no Node.js modules."],
    ["@/row", "This site cannot import '@/row'. Import the site's files by relative path, such as './row.jsx'."],
    ["/parts/row.jsx", "This site cannot import '/parts/row.jsx'. Import the site's files by relative path: './parts/row.jsx'."],
    [
      "../bindings/issues",
      "'../bindings/issues' is a binding, which runs on the server, so a page cannot import it. Call it through useEnv() from 'flamingo/react'. 'import type' is fine, for its types.",
    ],
    ["../lib/x", "'../lib/x' is outside site/, and a page can only load the files in there. Move the file there and import it from its new place."],
    ["./parts/Row", "There is no file 'site/parts/Row'. There is site/parts/row.jsx: write './parts/row.jsx'. Upper and lower case must match."],
    ["./nothing", "There is no file 'site/nothing'. Check the name, or add the file."],
    ["./nothing.css", "There is no file 'site/nothing.css'. Check the name, or add the file."],
    ["./logo.svg?raw", "This site cannot import './logo.svg?raw': '?raw' needs a build step. Write './logo.svg': an image or another asset gives its URL. Or run 'npx @semistrict/flamingo eject'."],
    [
      "./data.json",
      "'./data.json' is not a kind of file that can be imported. Modules, stylesheets, images, fonts, audio and video can. Put other data in a .js file that exports it.",
    ],
  ])("%s", async (specifier, error) => {
    const others = { "parts/row.jsx": "", "logo.svg": "", "data.json": "{}" };
    expect(await errorsOf({ ...others, "app.jsx": `import x from "${specifier}"; ${APP} x;` })).toEqual([`site/app.jsx:1:15: ${error}`]);
    // Later is no better.
    expect(await errorsOf({ ...others, "app.jsx": `const x = () => import("${specifier}"); ${APP} x;` })).toHaveLength(1);
  });

  it("but as types only", async () => {
    const source = `import type { Issues } from "../bindings/issues"; import { Other } from "left-pad"; let a: Issues, b: Other; export default () => <p>{a}{b}</p>;`;
    expect(await errorsOf({ "app.tsx": source })).toEqual([]);
  });

  it.each(["react", "react-dom", "flamingo/react"])("%s is there", async (specifier) => {
    expect(await errorsOf({ "app.jsx": `import * as x from "${specifier}"; ${APP} x;` })).toEqual([]);
  });
});
