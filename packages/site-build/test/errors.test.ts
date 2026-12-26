import { describe, expect, it } from "vitest";
import { errorsOf } from "./site.ts";

const APP = "export default function App() { return <p>Hello</p>; }\n";
/** An app whose first line is `line`. */
const starting = (line: string, more: Record<string, string> = {}) => ({ "app.jsx": `${line}\n${APP}`, ...more });

describe("what is wrong with a site", () => {
  it("is said of the file and the place", async () => {
    expect(await errorsOf({ "app.jsx": "export default function App() {\n  return <p>Hello</div>;\n}\n" })).toEqual([
      { path: "site/app.jsx", line: 2, column: expect.any(Number), message: expect.stringContaining("closing") },
    ]);
    expect(await errorsOf({ "app.mdx": "# Hi\n\nThis {is" })).toEqual([
      { path: "site/app.mdx", line: 3, column: expect.any(Number), message: expect.stringContaining("closing brace") },
    ]);
  });

  it("names files as the project does", async () => {
    const files = starting('import { nope } from "./parts/list.js";\nexport { nope };', { "parts/list.js": "export const yes = 1;" });
    expect(await errorsOf(files, { dir: "pages/" })).toEqual([
      { path: "pages/app.jsx", line: 1, column: 10, message: '"nope" is not exported by "pages/parts/list.js".' },
    ]);
  });

  it("is all said at once for imports", async () => {
    const errors = await errorsOf({
      "app.jsx": `import _ from "lodash";\nimport Row from "./row.jsx";\n${APP}`,
      "row.jsx": 'import { format } from "date-fns";\nexport default format;',
    });
    expect(errors.map(({ path, line }) => `${path}:${line}`)).toEqual(["site/app.jsx:1", "site/row.jsx:1"]);
  });

  it.each([
    ["an npm package", 'import _ from "lodash";', {}, "cannot import 'lodash'", "eject"],
    ["one that Flamingo has another for", 'import * as Charts from "recharts";', {}, "cannot import 'recharts'", "flamingo/charts"],
    ["an icon by another name", 'import Trash from "flamingo/icons/Trash2";', {}, "cannot import", "flamingo/icons/trash-2"],
    ["a file that is not there", 'import "./gone.jsx";', {}, "There is no file 'site/gone.jsx'", "add the file"],
    ["a file in other letters", 'import "./Row.jsx";', { "row.jsx": "export {}" }, "There is no file 'site/Row.jsx'", "'./row.jsx'"],
    ["a file outside the site", 'import "../secret.js";', {}, "is outside site/", "Move the file"],
    ["a binding", 'import { Tasks } from "../bindings/tasks.ts";', {}, "is a binding", "useEnv()"],
    ["a file by its address", 'import "/row.jsx";', { "row.jsx": "export {}" }, "cannot import '/row.jsx'", "'./row.jsx'"],
    ["Flamingo's client", 'import "/__flamingo/client.js";', {}, "cannot import", "useSite()"],
    ["plain Markdown", 'import "./notes.md";', { "notes.md": "# Notes" }, "plain Markdown", "notes.mdx"],
    ["a file of another kind", 'import "./table.csv";', { "table.csv": "a,b" }, "not a kind of file", "'./table.csv?raw'"],
  ])("tells what to write instead of importing %s", async (_, line, files, message, hint) => {
    expect(await errorsOf(starting(line, files as Record<string, string>))).toEqual([
      { path: "site/app.jsx", line: 1, column: expect.any(Number), message: expect.stringContaining(message), hint: expect.stringContaining(hint) },
    ]);
  });

  it("is a component to render that is not exported", async () => {
    expect(await errorsOf({ "app.jsx": "export function App() { return null; }" })).toEqual([
      { path: "site/app.jsx", message: expect.stringContaining("no default export"), hint: expect.stringContaining("export default") },
    ]);
  });

  it("is a second entry, a page of HTML in its place, or 'spa' turned off", async () => {
    expect((await errorsOf({ "app.jsx": APP, "app.tsx": APP, "index.html": "" })).map(({ path }) => path)).toEqual(["site/app.jsx", "site/index.html"]);
    expect(await errorsOf({ "app.jsx": APP }, { spa: false })).toEqual([expect.objectContaining({ path: "flamingo.jsonc" })]);
  });

  it("is a file in routes/ that makes no route, and two that make the same", async () => {
    const root = 'import { createRootRoute } from "flamingo/router";\nexport const Route = createRootRoute();';
    const route = 'import { createFileRoute } from "flamingo/router";\nexport const Route = createFileRoute("/a/b")({ component: () => null });';
    expect(await errorsOf({ "routes/__root.jsx": root, "routes/a.jsx": APP, "routes/-parts/row.jsx": APP })).toEqual([
      { path: "site/routes/a.jsx", message: expect.stringContaining("'Route'"), hint: expect.stringContaining("createFileRoute") },
    ]);
    expect(await errorsOf({ "routes/__root.jsx": root, "routes/a.b.jsx": route, "routes/a/b.jsx": route })).toEqual([
      expect.objectContaining({ path: "site/routes/a.b.jsx", message: "This file and site/routes/a/b.jsx are the same route." }),
    ]);
    expect(await errorsOf({ "routes/__root.jsx": root, "routes/a.jsx": "export const Route = (" })).toEqual([
      expect.objectContaining({ path: "site/routes/a.jsx", line: 1 }),
    ]);
  });
});
