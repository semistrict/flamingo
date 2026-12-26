// @vitest-environment node
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { init, parse } from "es-module-lexer";
import { beforeAll, describe, expect, it } from "vitest";
import { ICON_NAMES, SITE_PACKAGES } from "@flamingo/core";
import { entryName, KIT_SPECIFIERS } from "../scripts/build/entries.ts";
import { iconNames } from "../scripts/build/icons.ts";
import type { RuntimeManifest } from "../scripts/build/manifest.ts";

const DIST = new URL("../dist-react/", import.meta.url);
const PACKAGE = new URL("../dist-package/", import.meta.url);
const read = (file: string, dir = DIST) => readFileSync(new URL(file, dir), "utf8");
const manifest = JSON.parse(read("manifest.json")) as RuntimeManifest;
const REACT = ["react", "react/jsx-runtime", "react/compiler-runtime", "react-dom", "react-dom/client"];

/** What a file imports: at once, or later. */
function importsOf(file: string, dir = DIST) {
  return parse(read(file, dir))[0].flatMap(({ n, d }) => (n ? [{ specifier: n, later: d >= 0 }] : []));
}

const kilobytes = (files: string[]) => files.reduce((sum, file) => sum + gzipSync(read(file)).length, 0) / 1024;

beforeAll(() => init);

describe.each(["production", "development"] as const)("the %s build", (mode) => {
  const { imports, preload, packages, icons } = manifest[mode];

  it("has on every page only React and flamingo/react", () => {
    expect(Object.keys(imports).sort()).toEqual([...REACT, "flamingo/react"].sort());
    for (const file of Object.values(imports)) expect(file).toMatch(/^[\w-]+-[A-Z0-9]{8}\.js$/);
  });

  it("has each other package apart, and says what it loads", () => {
    expect(Object.keys(packages).sort()).toEqual(KIT_SPECIFIERS.filter((specifier) => specifier !== "flamingo/react").sort());
    for (const { file, preload: own } of Object.values(packages)) {
      const loaded = new Set([file]);
      for (const from of loaded) {
        for (const { specifier, later } of importsOf(from)) if (!later && specifier.startsWith("./")) loaded.add(specifier.slice(2));
      }
      expect([...own].sort()).toEqual([...loaded].filter((name) => !preload.includes(name)).sort());
    }
  });

  it("keeps out of every page what is only in one of the packages", () => {
    const marks = { "flamingo/charts": "ts-chart", "flamingo/mdx": "fl-prose-table", "flamingo/table": "fl-data-table", "flamingo/csv": "replaceAll('\"\"'", "flamingo/command": "cmdk", "flamingo/combobox": "fl-combobox-popup", "flamingo/calendar": "fl-calendar-popup", "flamingo/editor": "fl-editor-toolbar", "flamingo/sortable": "fl-sortable-handle", "flamingo/3d": "WebGLRenderer", "flamingo/router": "__TSR_index" };
    expect(Object.keys(marks).sort()).toEqual(Object.keys(packages).sort());
    for (const [specifier, mark] of Object.entries(marks)) {
      expect(preload.filter((file) => read(file).includes(mark)), specifier).toEqual([]);
      expect(packages[specifier]!.preload.some((file) => read(file).includes(mark)), specifier).toBe(true);
    }
  });

  it("has a file for every icon, with nothing but its shape", () => {
    const files = readdirSync(new URL(`${icons.dir}/`, DIST));
    expect(files.sort()).toEqual([...ICON_NAMES].map((name) => `${name}.js`).sort());
    const rocket = `${icons.dir}/rocket.js`;
    expect(importsOf(rocket)).toEqual([{ specifier: `../${icons.preload[0]}`, later: false }]);
    expect(read(rocket).length).toBeLessThan(700);
    // A former name gives the same icon.
    expect(read(`${icons.dir}/activity-square.js`).replace("activity-square", "square-activity")).toBe(read(`${icons.dir}/square-activity.js`));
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

it("offers what the compiler lets a site import", () => {
  expect([...SITE_PACKAGES].sort()).toEqual(["react", "react-dom", ...KIT_SPECIFIERS].sort());
  // If not: node scripts/write-icon-names.ts
  expect(iconNames()).toEqual([...ICON_NAMES].sort());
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
  expect(kilobytes(preload)).toBeLessThan(260);

  const later = (name: string) => {
    const loaded = preload.flatMap((file) => importsOf(file)).find(({ specifier }) => specifier.startsWith(`./${name}-`));
    return kilobytes([loaded!.specifier.slice(2)]);
  };
  expect(later("markdown-document")).toBeLessThan(25);
  expect(later("highlight")).toBeLessThan(30);
});

it("adds little for a page that imports a package, and nothing for one that does not", () => {
  // What every page has stays in one file, however many packages use parts of it.
  expect(manifest.production.preload.length).toBeLessThan(15);
  const most = { charts: 110, mdx: 2, table: 7, csv: 2, command: 24, combobox: 17, calendar: 24, editor: 190, sortable: 48, "3d": 300, router: 32 };
  expect(Object.keys(manifest.production.packages).sort()).toEqual(Object.keys(most).map((name) => `flamingo/${name}`).sort());
  for (const [name, size] of Object.entries(most)) {
    expect(kilobytes(manifest.production.packages[`flamingo/${name}`]!.preload), name).toBeLessThan(size);
  }
});

describe("the types", () => {
  it.each([...KIT_SPECIFIERS.map(entryName), "flamingo-icon"])("of %s need nothing but React's", (name) => {
    const types = read(`types/${name}.d.ts`);
    const from = [...types.matchAll(/(?:^(?:import|export) .* from |import\()"([^"]+)"/gm)].map((match) => match[1]);
    expect(from.filter((specifier) => !["react", "react/jsx-runtime"].includes(specifier!))).toEqual([]);
    expect(types).not.toMatch(/\bz\.\w+[<(]|base-ui|reference types/);
  });

  it("add nothing to packages that editors do not have", () => {
    for (const file of readdirSync(new URL("types/", DIST)).filter((file) => file.endsWith(".d.ts"))) {
      const added = [...read(`types/${file}`).matchAll(/^declare module ["']([^"']+)/gm)].map((match) => match[1]);
      expect(added.filter((name) => !/^react($|\/)/.test(name!)), file).toEqual(file === "flamingo-types.d.ts" ? ["*.mdx", "*.glb", "cloudflare:workers"] : []);
    }
  });

  it("say of an app what the sources do", () => {
    const project = fileURLToPath(new URL("published-types/tsconfig.json", import.meta.url));
    const { stdout } = spawnSync(fileURLToPath(new URL("../node_modules/.bin/tsc", import.meta.url)), ["-p", project], { encoding: "utf8" });
    expect(stdout).toBe("");
  });

  it("have React's beside them", () => {
    for (const file of ["react/index.d.ts", "react/jsx-runtime.d.ts", "react-dom/index.d.ts", "react-dom/client.d.ts", "csstype/index.d.ts"]) {
      expect(read(`types/${file}`).length).toBeGreaterThan(100);
    }
  });
});

describe("the npm package", () => {
  const pkg = JSON.parse(read("package.json", PACKAGE)) as { exports: Record<string, Record<string, string>>; dependencies?: object; peerDependencies: Record<string, string>; peerDependenciesMeta: Record<string, { optional: boolean }>; private?: boolean };

  it("needs React from the app, and nothing else", () => {
    expect(pkg.dependencies).toBeUndefined();
    // What the build of a site of pages loads is for those who have one.
    expect(Object.keys(pkg.peerDependencies).filter((name) => !pkg.peerDependenciesMeta[name]?.optional)).toEqual(["react", "react-dom"]);
    expect(pkg.private).toBeUndefined();
  });

  it("has every file it leads to", () => {
    expect(Object.keys(pkg.exports).sort()).toEqual(["./3d", "./calendar", "./charts", "./combobox", "./command", "./csv", "./editor", "./icons/*", "./mdx", "./package.json", "./react", "./router", "./sortable", "./table", "./tailwind.css", "./types", "./vite"]);
    const visited = new Set<string>();
    const visit = (file: string) => {
      if (visited.has(file)) return;
      visited.add(file);
      for (const { specifier } of importsOf(file, PACKAGE)) if (specifier.startsWith("./")) visit(specifier.slice(2));
    };
    for (const [path, entry] of Object.entries(pkg.exports)) {
      if (typeof entry === "string") continue;
      const { types, ...modules } = entry;
      expect(read(types!.slice(2), PACKAGE)).toBe(read(`types/${types!.slice(2)}`));
      for (const file of Object.values(modules)) if (path !== "./icons/*") visit(file.slice(2));
    }
    const rocket = pkg.exports["./icons/*"]!.default!.slice(2).replace("*", "rocket");
    for (const { specifier } of importsOf(rocket, PACKAGE)) visit(specifier.slice("../".length));
    expect(readdirSync(PACKAGE).filter((file) => file.endsWith(".js")).sort()).toEqual([...visited].sort());
  });

  it("names the licenses of what is in it", () => {
    const notices = read("THIRD_PARTY_NOTICES.txt", PACKAGE);
    for (const name of ["@base-ui/react", "capnweb", "highlight.js", "marked", "mermaid", "@tanstack/charts", "@tanstack/react-router", "d3-shape", "lucide-react"]) expect(notices).toContain(`${name} `);
  });
});
