import type { CompiledSiteModule, ModuleImport, SiteSource } from "@flamingo/protocol";
import { describe, expect, it } from "vitest";
import { buildSiteApp, findSiteAppEntry, type SiteCompiler } from "./index.ts";

// With the real compiler: packages/code-compiler/site-app.test.ts.

/** A compiler of a language that has only imports: a file is a list of `kind target`. */
function fakeCompiler(): SiteCompiler & { calls: string[][] } {
  const calls: string[][] = [];
  const module = ({ path, source }: SiteSource): CompiledSiteModule => ({
    path,
    js: "compiled",
    hasDefaultExport: true,
    imports: source.split(",").filter(Boolean).map((line, i) => {
      const [kind, resolved] = line.split(" ") as [ModuleImport["kind"], string];
      return { specifier: `./${resolved}`, kind, resolved, line: i + 1, column: 1 };
    }),
  });
  return {
    calls,
    compileSite(files) {
      calls.push(files.map((file) => file.path));
      return { modules: files.map(module), errors: [] };
    },
  };
}

async function build(files: Record<string, string>) {
  const compiler = fakeCompiler();
  const encoder = new TextEncoder();
  const result = await buildSiteApp({ files: new Map(Object.entries(files).map(([path, source]) => [path, encoder.encode(source)])), compiler });
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return { ...result, calls: compiler.calls };
}

describe("what a page of an app loads", () => {
  it("follows cycles once, and orders styles as imports do", async () => {
    const { app } = await build({
      "app.jsx": "static a.jsx,css app.css,static b.jsx",
      "a.jsx": "css a.css,static b.jsx,static app.jsx",
      "b.jsx": "static a.jsx,css b.css,css a.css",
    });
    expect(app).toEqual({ entry: "app.jsx", modules: ["app.jsx", "a.jsx", "b.jsx"], styles: ["a.css", "b.css", "app.css"] });
  });

  it("leaves out modules that only import() reaches, but not their styles", async () => {
    const { app } = await build({
      "app.jsx": "dynamic later.jsx,dynamic now.jsx,static now.jsx,css app.css",
      "now.jsx": "",
      "later.jsx": "css later.css,static part.jsx,dynamic last.jsx,static app.jsx",
      "part.jsx": "",
      "last.jsx": "css last.css",
    });
    expect(app.modules).toEqual(["app.jsx", "now.jsx"]);
    expect(app.styles).toEqual(["app.css", "later.css", "last.css"]);
  });

  it("follows a chain of any length", async () => {
    const length = 20_000;
    const files = Object.fromEntries(Array.from({ length }, (_, i) => [`m${i}.ts`, i + 1 < length ? `static m${i + 1}.ts` : ""]));
    expect((await build({ ...files, "app.jsx": "static m0.ts" })).app.modules).toHaveLength(length + 1);
  });
});

describe("calls of the compiler", () => {
  it("is one for all modules that need compiling", async () => {
    const { calls, files } = await build({ "app.jsx": "static a.ts", "a.ts": "", "alone.tsx": "", "types.d.ts": "", "page.js": "", "a.css": "" });
    expect(calls).toEqual([["app.jsx", "a.ts", "alone.tsx"]]);
    expect(new TextDecoder().decode(files.get("types.d.ts"))).toBe("");
  });

  it("is another for each step of JavaScript that the app reaches, which stays as it is", async () => {
    const { calls, files } = await build({ "app.jsx": "static a.js", "a.js": "static b.mjs", "b.mjs": "static a.js", "page.js": "" });
    expect(calls).toEqual([["app.jsx"], ["a.js"], ["b.mjs"]]);
    expect(new TextDecoder().decode(files.get("a.js"))).toBe("static b.mjs");
  });
});

it("finds the entry that makes a site an app", () => {
  expect(findSiteAppEntry(["index.html", "app.js", "parts/app.jsx"])).toBeNull();
  expect(findSiteAppEntry(["a.css", "app.tsx"])).toBe("app.tsx");
});
