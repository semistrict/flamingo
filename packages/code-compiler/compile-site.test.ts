import type { ModuleImport } from "@flamingo/protocol";
import { statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { nodeSiteCompiler } from "./node.ts";

const compiler = nodeSiteCompiler();

/** The module at `path` compiled, in a site that has `others` too. */
function compile(path: string, source: string, others: string[] = []) {
  const { modules, errors } = compiler.compileSite([{ path, source }], [path, ...others]);
  return { js: modules[0]?.js, module: modules[0], errors: errors.map((e) => `${e.path}:${e.line}:${e.column}: ${e.message}`) };
}

const listed = (imports: ModuleImport[] | undefined) =>
  imports?.map(({ specifier, kind, resolved, line, column }) => `${line}:${column} ${kind} ${specifier} -> ${resolved}`);

describe("compiling a site's modules", () => {
  it("turns JSX into calls of React's JSX runtime", () => {
    const { js, module } = compile("app.jsx", `export const page = <p className="a">é &amp; 😀</p>;\nexport default page;\n`);
    expect(js).toBe(
      `import { jsx as _jsx } from "react/jsx-runtime";
export const page = /* @__PURE__ */ _jsx("p", {
	className: "a",
	children: "é & 😀"
});
export default page;
`,
    );
    // What compiling adds is no import of the module's own.
    expect(module).toMatchObject({ imports: [], hasDefaultExport: true });
  });

  it("has components and hooks remember what they made, with React Compiler", () => {
    const app = `import { useState } from "react";
export default function App({ rows }) {
  const [on, setOn] = useState(false);
  const shown = rows.filter((row) => row.on === on);
  return <List rows={shown} onToggle={() => setOn(!on)} />;
}`;
    const { js, module, errors } = compile("app.jsx", app);
    expect(errors).toEqual([]);
    expect(js).toContain(`import { c as _c } from "react/compiler-runtime";`);
    expect(js).toMatch(/if \(\$\[0\] !== on \|\| \$\[1\] !== rows\)/);
    // What compiling adds is no import of the module's own, and those it has keep their place.
    expect(module).toMatchObject({ hasDefaultExport: true });
    expect(listed(module?.imports)).toEqual(["1:26 static react -> null"]);

    expect(compile("use-open.ts", "import { useState } from 'react'; export function useOpen(): () => void { const [, set] = useState(false); return () => set(true); }").js).toContain("_c(");
    // Neither code that is no component, nor JavaScript, which is served as it is written.
    expect(compile("sum.ts", "export const sum = (a: number[]) => a.map((x) => x + 1);").js).not.toContain("_c(");
    expect(compile("app.js", "export function useRows(rows) { return rows.map(String); }").js).toBe("export function useRows(rows) { return rows.map(String); }");
  });

  it.each([
    ["given to a hook", `export function App() { const [open, setOpen] = useState(null); const save = useAction(async () => { await put(open.id); setOpen(null); }); return <Sheet open={open} onSave={save.run} />; }`],
    ["given to a hook by its name", `export function App({ open }) { const put = () => send(open.id); const save = useAction(put); return <Sheet onSave={save.run} />; }`],
    ["given to a hook of an object", `export function App({ open }) { const save = Kit.useAction(() => send(open.id)); return <Sheet onSave={save.run} />; }`],
    ["that a hook returns", `export function useSave(open) { const [to] = useState("a"); return () => send(open.id, to); }`],
    ["that a hook returns by its name", `export const useSave = (open) => { const [to] = useState("a"); const save = () => send(open.id, to); return save; }`],
  ])("reads nothing early that is read by a function %s", (_which, source) => {
    const { js, errors } = compile("app.jsx", `import { useState } from "react"; ${source}`);
    expect(errors).toEqual([]);
    expect(js).toMatch(/if \(\$\[\d+\] !== open\b(?!\.)/);
    expect(js).not.toMatch(/!== open\.id| as unknown/);
  });

  it.each([
    ["breaks React's rules", `import { useRef } from "react"; export function App({ on }) { const last = useRef(on); last.current = on; return <p>{last.current}</p>; }`],
    ["asks for it", `export function App({ rows }) { "use no memo"; return <p>{rows.map(String)}</p>; }`],
  ])("leaves a component as it is written that %s", (_why, source) => {
    const { js, errors } = compile("app.jsx", source);
    expect(errors).toEqual([]);
    expect(js).not.toContain("compiler-runtime");
  });

  it("erases types from .tsx and .ts, where <string>x is a cast only in .ts", () => {
    expect(compile("a.tsx", "export const id = <T,>(x: T): T => x; export const a = <b>{id<string>('x')}</b>;").js).toContain(
      `export const id = (x) => x;\nexport const a = /* @__PURE__ */ _jsx("b", { children: id("x") });`,
    );
    expect(compile("a.ts", "interface P { a: string }\nexport const a = <string>window.name;").js).toBe("export const a = window.name;\n");
    expect(compile("a.tsx", "const a = <string>foo;").errors).toEqual(["a.tsx:1:19: Unexpected token"]);
  });

  it("never lists what is imported only as a type", () => {
    const { js, module } = compile(
      "a.tsx",
      `import type { A } from "one"; import { type B } from "two"; import { C } from "three"; export type { D } from "four";
let c: C; let e: import("five").E; import { f } from "react"; f(c, e);`,
    );
    expect(js).not.toMatch(/one|two|three|four|five/);
    expect(listed(module?.imports)).toEqual(["2:54 static react -> null"]);
  });

  it("keeps an import that nothing uses in .jsx, which has no types", () => {
    expect(listed(compile("a.jsx", `import { setUp } from "./set-up";`, ["set-up.js"]).module?.imports)).toEqual([
      "1:23 static ./set-up -> set-up.js",
    ]);
  });

  it("lists imports in order, with their place, and writes files' full names", () => {
    const { js, module } = compile(
      "pages/home.jsx",
      `import { useState } from "react";
import { Row } from "../parts/row";
export * from "../lib";
import * as here from ".";
export const load = () => import("./later");
`,
      ["parts/row.tsx", "lib/index.ts", "pages/index.js", "pages/later.jsx"],
    );
    expect(listed(module?.imports)).toEqual([
      "1:26 static react -> null",
      "2:21 static ../parts/row -> parts/row.tsx",
      "3:15 static ../lib -> lib/index.ts",
      "4:23 static . -> pages/index.js",
      "5:34 dynamic ./later -> pages/later.jsx",
    ]);
    for (const written of ["../parts/row.tsx", "../lib/index.ts", "./index.js"]) expect(js).toContain(`from "${written}"`);
    expect(js).toContain(`import("./later.jsx")`);
  });

  it.each([
    // The file itself, then Vite's order of extensions, then a directory.
    ["a.jsx", "./b", ["b.tsx", "b.jsx", "b.ts", "b.js", "b.mjs"], "b.mjs"],
    ["a.jsx", "./b", ["b.tsx", "b.jsx", "b.ts"], "b.ts"],
    ["a.jsx", "./b", ["b/index.jsx", "b.tsx"], "b.tsx"],
    ["a.jsx", "./b/", ["b/index.jsx", "b.tsx"], "b/index.jsx"],
    ["a.jsx", "./b.js", ["b.js", "b.js.js"], "b.js"],
    ["x/a.jsx", "..", ["index.jsx"], "index.jsx"],
    ["x/y/a.jsx", "../../z/b", ["z/b.jsx"], "z/b.jsx"],
    // TypeScript names the file it becomes; elsewhere that is a file that is not there.
    ["a.tsx", "./b.js", ["b.tsx"], "b.tsx"],
    ["a.jsx", "./b.js", ["b.tsx"], null],
    ["a.jsx", "../b", ["b.jsx"], null],
    ["a.jsx", "b", ["b.jsx"], null],
    ["a.jsx", "/b.jsx", ["b.jsx"], null],
    ["a.jsx", "./B", ["b.jsx"], null],
  ])("in %s, %s among %j is %s", (path, specifier, others, resolved) => {
    expect(compile(path, `import * as b from "${specifier}"; b;`, others).module?.imports[0]?.resolved).toBe(resolved);
  });

  it("names a file whose name means something else in a URL as a browser finds it", () => {
    expect(compile("x/a.jsx", `import ".//50%";import "../é b"`, ["x/50%.js", "é b.js"]).js).toBe(`import "./50%25.js";\nimport "../é b.js";\n`);
  });

  it("leaves stylesheets to the page, and gives other files as URLs", () => {
    const { js, module } = compile(
      "parts/a.jsx",
      `import "./a.css";\nimport logo from "../logo.svg";\nimport "../logo.svg";\nexport { logo };\n`,
      ["parts/a.css", "logo.svg"],
    );
    expect(js).toBe(`const logo = new globalThis.URL("../logo.svg", import.meta.url).href;\nexport { logo };\n`);
    expect(listed(module?.imports)).toEqual([
      "1:8 css ./a.css -> parts/a.css",
      "2:18 asset ../logo.svg -> logo.svg",
      "3:8 asset ../logo.svg -> logo.svg",
    ]);
  });

  it("answers for every file at once: those that compile, and what is wrong with the others", () => {
    const { modules, errors } = compiler.compileSite(
      [
        { path: "a.jsx", source: "export const a = <a>;" },
        { path: "b.jsx", source: "export const b = <b/>;" },
        { path: "c.ts", source: "let c; let c;" },
      ],
      ["a.jsx", "b.jsx", "c.ts"],
    );
    expect(modules.map((m) => m.path)).toEqual(["b.jsx"]);
    expect(errors.map((e) => [e.path, e.line, e.column])).toEqual([
      ["a.jsx", 1, expect.any(Number)],
      ["c.ts", 1, 5],
    ]);
  });

  it.each([
    ["a default export", "export default () => 1;", true],
    ["a name exported as default", "const a = 1; export { a as default };", true],
    ["another module's", `export { default } from "./b.jsx";`, true],
    ["a type", "export default interface A {}", false],
    ["none", "export const a = 1;", false],
  ])("knows whether there is a default export: %s", (_, source, expected) => {
    expect(compile("a.tsx", source, ["b.jsx"]).module?.hasDefaultExport).toBe(expected);
  });
});

describe("places of errors", () => {
  // The closing tag's name is the 25th character: 26th in UTF-16, 29th in bytes.
  const broken = "  return <div>é😀<span></div>;";
  it.each([
    ["Unix line endings", `function App() {\n${broken}\n}`],
    ["Windows line endings", `function App() {\r\n${broken}\r\n}`],
    ["a byte order mark", `\ufefffunction App() {\n${broken}\n}`],
    ["non-ASCII text on earlier lines", `function App() { // é😀\n${broken}\n}`],
  ])("count lines and characters, with %s", (_, source) => {
    expect(compile("app.jsx", source).errors).toEqual(["app.jsx:2:25: Expected corresponding JSX closing tag for 'span'."]);
  });

  it("do so for imports", () => {
    expect(listed(compile("a.jsx", `/* é😀 */ import "x";\r\n/* 日本 */ import("y");`).module?.imports)).toEqual([
      "1:17 static x -> null",
      "2:17 dynamic y -> null",
    ]);
  });
});

describe("JavaScript served as it is written", () => {
  it("comes back unchanged, its imports listed", () => {
    const source = `import {a}   from './b.js'\nexport default a // é`;
    const { js, module } = compile("a.js", source, ["b.js"]);
    expect(js).toBe(source);
    expect(module).toMatchObject({ hasDefaultExport: true, imports: [{ resolved: "b.js", line: 1, column: 19 }] });
  });

  it("may look for a require() of its own", () => {
    expect(compile("a.mjs", `export default typeof require === "function" ? require("fs") : null;`).errors).toEqual([]);
  });

  it.each([
    [`import "./b";`, "1:8: a.js is served as it is written, and a browser cannot load this import. Write './b.jsx', or rename a.js to a.jsx to have it compiled."],
    [`import "./a.css";`, "1:8: a.js is served as it is written, and a browser cannot load this import. Import the stylesheet from a .jsx file, or rename a.js to a.jsx to have it compiled."],
    [
      `import logo from "./logo.svg";`,
      "1:18: a.js is served as it is written, and a browser cannot load this import. Write new URL('./logo.svg', import.meta.url).href instead, or rename a.js to a.jsx to have it compiled.",
    ],
    [`export const a = <p/>;`, "1:18: This file holds JSX, so its name must end in .jsx. Rename a.js to a.jsx."],
  ])("says what a browser cannot load: %s", (source, error) => {
    expect(compile("a.js", source, ["b.jsx", "a.css", "logo.svg"]).errors).toEqual([`a.js:${error}`]);
  });
});

describe("what does not compile", () => {
  it.each([
    ["a.ts", "export const a = <p>a</p>;", /^a\.ts:1:\d+: This file holds JSX, so its name must end in \.tsx\. Rename a\.ts to a\.tsx\.$/],
    ["a.jsx", `import s from "./a.css"; s;`, /^a\.jsx:1:15: A stylesheet has nothing to import from it\. Write import '\.\/a\.css' at the top/],
    ["a.jsx", `import("./a.css");`, /^a\.jsx:1:8: A stylesheet has nothing to import from it/],
    ["a.jsx", `import s from "./b.module.css"; s;`, /^a\.jsx:1:15: CSS modules need a build step\..*'npx @semistrict\/flamingo eject'/],
    ["a.jsx", `import "./c.scss";`, /^a\.jsx:1:8: c\.scss needs a build step to become CSS\..*'npx @semistrict\/flamingo eject'/],
    ["a.jsx", `import { x } from "./logo.svg"; x;`, /^a\.jsx:1:19: logo\.svg can only be imported as its URL\. Write import url from '\.\/logo\.svg'/],
    ["a.jsx", `export { default as x } from "./logo.svg";`, /^a\.jsx:1:30: logo\.svg can only be imported as its URL/],
    ["a.jsx", `import("./logo.svg");`, /^a\.jsx:1:8: logo\.svg can only be imported as its URL/],
    ["a.jsx", "import(`./${name}.jsx`);", /^a\.jsx:1:8: import\(\) needs the file's name as a plain string/],
    ["a.jsx", `const x = require("x");`, /^a\.jsx:1:11: Browsers have no require\(\)/],
    ["a.tsx", `@sealed export class A {}`, /^a\.tsx:1:1: Browsers do not have decorators yet/],
    ["a.jsx", `/** @jsxRuntime classic */ export const a = <p/>;`, /^a\.jsx:1:1: JSX is always compiled for React's JSX runtime/],
    ["a.jsx", `/** @jsxImportSource other */ export const a = <p/>;`, /^a\.jsx:1:5: JSX is always React's here/],
    ["a.jsx", "export default () => <p>\n  <b>Hi</b>;\n", /^a\.jsx:2:12: The file ends too early: a tag, bracket or quote before this is not closed\.$/],
    ["a.jsx", "export default f(});\n", /^a\.jsx:1:18: Unexpected token$/],
  ])("%s: %s", (path, source, error) => {
    const { errors } = compile(path, source, ["a.css", "b.module.css", "c.scss", "logo.svg"]);
    expect(errors).toEqual([expect.stringMatching(error)]);
  });

  it("lists every such import of a file, in order", () => {
    const { errors } = compile("a.jsx", `const a = () => import(b);\nimport "./c.scss";`, ["c.scss"]);
    expect(errors.map((e) => e.split(":").slice(1, 3).join(":"))).toEqual(["1:24", "2:8"]);
  });
});

// 1.1 MB of it is React Compiler, and 0.8 MB is for MDX, whose compiler has a parser of its own inside.
it("stays small enough to load for a push: under 3.4 MB", () => {
  expect(statSync(new URL("./wasm/compiler.wasm", import.meta.url)).size).toBeLessThan(3_400_000);
});

describe("compiling documents in MDX", () => {
  it("exports the text as a component, with what the document imports and exports", () => {
    const { js, module, errors } = compile(
      "notes.mdx",
      `---\ntitle: Notes\n---\n\nimport { Chart } from 'flamingo/charts'\nimport Row from "./parts/row"\n\nexport const max = 3\n\n# At most {max}\n\n<Row>\n  **bold**\n</Row>\n\n<Chart />\n`,
      ["parts/row.jsx"],
    );
    expect(errors).toEqual([]);
    expect(module?.hasDefaultExport).toBe(true);
    expect(listed(module?.imports)).toEqual([
      "5:23 static flamingo/charts -> null",
      "6:17 static ./parts/row -> parts/row.jsx",
      // What its headings, tables and code are shown as. Nobody wrote it.
      "1:1 static flamingo/mdx -> null",
    ]);
    expect(js).toContain(`import Row from "./parts/row.jsx";`);
    expect(js).toContain("export const max = 3;");
    expect(js).toContain(`_jsxs(_components.h1, { children: ["At most ", max] })`);
    expect(js).not.toContain("title: Notes");
  });

  it("knows GitHub's Markdown", () => {
    const { js } = compile("a.mdx", "| a |\n|--|\n| 1 |\n\n- [x] done\n\n~~old~~ https://example.com and[^1]\n\n[^1]: Why\n");
    for (const element of ["table", "input", "del", "a", "section"]) expect(js).toContain(`_components.${element}, {`);
  });

  it.each([
    ["# Hi\n\n<Card>\n\nText\n", /^a\.mdx:3:1: Expected a closing tag for `<Card>`/],
    ["# Hi\n\né {a b}\n", /^a\.mdx:3:\d: Expected `,` or `\)` but found/],
    ["<!-- no -->\n", /^a\.mdx:1:\d: .*to create a comment in MDX, use/],
    ["Text\n\nimport x from './c.scss'\n", /^a\.mdx:3:15: c\.scss needs a build step/],
    ["import { a } from 'b'\nimport { a } from 'c'\n", /^a\.mdx:1:1: Identifier `a` has already been declared/],
  ])("says where %j is wrong", (source, message) => {
    expect(compile("a.mdx", source, ["c.scss"]).errors).toEqual([expect.stringMatching(message)]);
  });
});
