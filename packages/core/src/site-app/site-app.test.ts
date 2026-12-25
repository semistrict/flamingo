import type { CompiledSiteModule, ModuleImport, SiteSource } from "@flamingo/protocol";
import { describe, expect, it } from "vitest";
import { buildSiteApp, compileSiteApp, findSiteAppEntry, MAX_SITE_APP_SOURCE_BYTES, type SiteCompiler } from "./index.ts";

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

describe("a site that is not in memory", () => {
  const sources = (files: Record<string, Uint8Array>) => {
    const read: string[] = [];
    return {
      read,
      input: {
        compiler: fakeCompiler(),
        paths: new Set(Object.keys(files)),
        read: async (path: string) => (read.push(path), files[path]!),
      },
    };
  };
  const text = (source: string) => new TextEncoder().encode(source);

  it("has only its modules read, and only compiled ones answered", async () => {
    const { read, input } = sources({ "app.jsx": text("static a.js,asset big.png"), "a.js": text(""), "big.png": text("x"), "b.js": text("") });
    const compiled = await compileSiteApp(input);
    expect(compiled).toMatchObject({ ok: true, app: { modules: ["app.jsx", "a.js"] } });
    expect(compiled.ok && [...compiled.modules.keys()]).toEqual(["app.jsx"]);
    expect(read).toEqual(["app.jsx", "a.js"]);
  });

  it("is refused by its largest module when there is too much to compile", async () => {
    const { read, input } = sources({
      "app.jsx": text(""),
      "data.ts": new Uint8Array(MAX_SITE_APP_SOURCE_BYTES),
      "more.ts": text("static app.jsx"),
      "unread.ts": text(""),
    });
    const compiled = await compileSiteApp({ ...input, dir: "web" });
    expect(compiled).toEqual({ ok: false, errors: [expect.objectContaining({ path: "web/data.ts", hint: expect.stringContaining("records") })] });
    expect(input.compiler.calls).toEqual([]);
    expect(read).not.toContain("unread.ts");
  });
});

it("refuses 'spa: false', which an app cannot have", async () => {
  const input = { files: new Map([["app.jsx", new Uint8Array()]]), compiler: fakeCompiler() };
  expect(await buildSiteApp({ ...input, spa: true })).toMatchObject({ ok: true });
  expect(await buildSiteApp({ ...input, spa: false })).toEqual({ ok: false, errors: [expect.objectContaining({ path: "flamingo.jsonc" })] });
});
