// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { init, parse } from "es-module-lexer";
import { beforeAll, describe, expect, it } from "vitest";
import type { RuntimeManifest } from "../scripts/build/manifest.ts";

const DIST = new URL("../dist-react/", import.meta.url);
const PACKAGE = new URL("../dist-package/", import.meta.url);
const read = (file: string, dir = DIST) => readFileSync(new URL(file, dir), "utf8");
const manifest = JSON.parse(read("manifest.json")) as RuntimeManifest;
const REACT = ["react", "react/jsx-runtime", "react-dom", "react-dom/client"];

/** What a file imports: at once, or later. */
function importsOf(file: string, dir = DIST) {
  return parse(read(file, dir))[0].flatMap(({ n, d }) => (n ? [{ specifier: n, later: d >= 0 }] : []));
}

const kilobytes = (files: string[]) => files.reduce((sum, file) => sum + gzipSync(read(file)).length, 0) / 1024;

beforeAll(() => init);

describe.each(["production", "development"] as const)("the %s build", (mode) => {
  const { imports, preload } = manifest[mode];

  it("has a file for every module a site may import", () => {
    expect(Object.keys(imports).sort()).toEqual([...REACT, "flamingo/react"].sort());
    for (const file of Object.values(imports)) expect(file).toMatch(/^[\w-]+-[A-Z0-9]{8}\.js$/);
  });

  it("asks at once for all that is loaded first, and nothing else", () => {
    const first = new Set(Object.values(imports));
    for (const file of first) {
      for (const { specifier, later } of importsOf(file)) if (!later) first.add(specifier.startsWith(".") ? specifier.slice(2) : imports[specifier]!);
    }
    expect([...preload].sort()).toEqual([...first].sort());
  });

  it("loads what only some pages need when they do", () => {
    for (const heavy of ["hljs-", "securityLevel", "blockquoteStart"]) {
      expect(preload.filter((file) => read(file).includes(heavy)), heavy).toEqual([]);
      expect(readdirSync(DIST).some((file) => file.endsWith(".js") && read(file).includes(heavy)), heavy).toBe(true);
    }
    const later = preload.flatMap((file) => importsOf(file)).filter((entry) => entry.later);
    expect(later.map(({ specifier }) => specifier.replace(/-[A-Z0-9]{8}\.js$/, "")).sort()).toEqual(["./draw-diagram", "./highlight", "./markdown-document"]);
  });
});

it("leaves only React outside, and requires nothing", () => {
  for (const file of readdirSync(DIST).filter((file) => file.endsWith(".js"))) {
    for (const { specifier } of importsOf(file)) {
      if (!specifier.startsWith("./")) expect(REACT, `${file} imports ${specifier}`).toContain(specifier);
    }
    // What esbuild leaves of a call it cannot resolve.
    expect(/Dynamic require of|\brequire\(["']/.exec(read(file))?.[0], file).toBeUndefined();
  }
});

it("stays small", () => {
  const { preload } = manifest.production;
  const react = preload.filter((file) => file.startsWith("react"));
  expect(kilobytes(react)).toBeLessThan(72);
  // Until the client stops bringing zod along (92 KB, branch t3/smaller-client-js).
  const zod = preload.some((file) => read(file).includes("ZodError")) ? 95 : 0;
  expect(kilobytes(preload)).toBeLessThan(220 + zod);

  const later = (name: string) => {
    const loaded = preload.flatMap((file) => importsOf(file)).find(({ specifier }) => specifier.startsWith(`./${name}-`));
    return kilobytes([loaded!.specifier.slice(2)]);
  };
  expect(later("markdown-document")).toBeLessThan(25);
  expect(later("highlight")).toBeLessThan(30);
});

describe("the types", () => {
  const types = read("types/flamingo-react.d.ts");

  it("need nothing but React's", () => {
    const from = [...types.matchAll(/(?:^(?:import|export) .* from |import\()"([^"]+)"/gm)].map((match) => match[1]);
    expect([...new Set(from)]).toEqual(["react"]);
    expect(types).not.toMatch(/\bz\.|base-ui|reference types/);
  });

  it("have React's beside them", () => {
    for (const file of ["react/index.d.ts", "react/jsx-runtime.d.ts", "react-dom/index.d.ts", "react-dom/client.d.ts", "csstype/index.d.ts"]) {
      expect(read(`types/${file}`).length).toBeGreaterThan(100);
    }
  });
});

describe("the npm package", () => {
  const pkg = JSON.parse(read("package.json", PACKAGE)) as { exports: Record<string, Record<string, string>>; dependencies?: object; peerDependencies: Record<string, string>; private?: boolean };

  it("needs React from the app, and nothing else", () => {
    expect(pkg.dependencies).toBeUndefined();
    expect(Object.keys(pkg.peerDependencies)).toEqual(["react", "react-dom"]);
    expect(pkg.private).toBeUndefined();
  });

  it("has every file it leads to", () => {
    const visited = new Set<string>();
    const visit = (file: string) => {
      if (visited.has(file)) return;
      visited.add(file);
      for (const { specifier } of importsOf(file, PACKAGE)) if (specifier.startsWith("./")) visit(specifier.slice(2));
    };
    const { types, ...modules } = pkg.exports["./react"]!;
    for (const file of Object.values(modules)) visit(file.slice(2));
    expect(read(types!.slice(2), PACKAGE)).toBe(read("types/flamingo-react.d.ts"));
    expect(readdirSync(PACKAGE).filter((file) => file.endsWith(".js")).sort()).toEqual([...visited].sort());
  });

  it("names the licenses of what is in it", () => {
    const notices = read("THIRD_PARTY_NOTICES.txt", PACKAGE);
    for (const name of ["@base-ui/react", "capnweb", "highlight.js", "marked", "mermaid"]) expect(notices).toContain(`${name} `);
  });
});
