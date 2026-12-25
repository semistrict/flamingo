import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { rolldown, type Plugin } from "rolldown";
import { dts } from "rolldown-plugin-dts";
import { entryName, ICON_TYPES, KIT_ENTRIES } from "./entries.ts";

const PACKAGE = resolve(import.meta.dirname, "../..");
/** Inside the package, for what is written there to find `zod` and `capnweb` as its sources do. */
const WORK = join(PACKAGE, "node_modules/.types");

/** React, which editors have beside these; and zod, of which nothing is left in the end. */
const IS_OUTSIDE = /^(react(-dom)?($|\/)|zod$)/;

const fromClient = createRequire(join(PACKAGE, "../client/package.json"));
const fromProtocol = createRequire(join(PACKAGE, "../protocol/package.json"));

/** The types of each of the kit's packages as one file, `<outdir>/flamingo-react.d.ts`, that needs no other package's than React's. */
export async function buildTypes(outdir: string): Promise<void> {
  mkdirSync(WORK, { recursive: true });
  const work = mkdtempSync(join(WORK, "build-"));
  const packages = join(work, "packages");
  try {
    tsc(["-p", "tsconfig.types.json", "--outDir", work]);
    const entries = [...Object.entries(KIT_ENTRIES).map(([specifier, source]) => ({ name: entryName(specifier), source })), ICON_TYPES];
    await Promise.all(
      entries.map(async ({ name, source }) => {
        const bundled = await bundle(join(packages, "react", declarationOf(source)), join(work, name), "bundled", packages);
        const types = readFileSync(bundled, "utf8").replace(LEFT_OUT, "");
        // Again after the schemas are written out, as nothing uses them any more.
        writeFileSync(bundled, types.match(INFERRED) ? withoutSchemas(types, dirname(bundled)) : types);
        await bundle(bundled, outdir, name, packages);
      }),
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function tsc(options: string[]): void {
  execFileSync(join(PACKAGE, "node_modules/.bin/tsc"), options, { cwd: PACKAGE, stdio: "inherit" });
}

/**
 * What a file of a package adds to another one of it, as three's shader language does to its nodes:
 * there are no such files any more. And the package with the types of virtual reality, which editors do not have.
 */
const LEFT_OUT = /^declare module "\.[^]*?^}\n|^\/\/\/ <reference types=.*\n/gm;
/** Of `flamingo/3d`: the above, and React's reconciler, which is no part of what it offers. */
const EXPECTED_LOGS = /Relative module declaration|react-reconciler\/index\.d\.ts uses CommonJS/;

async function bundle(input: string, outdir: string, name: string, packages: string): Promise<string> {
  const build = await rolldown({
    input: { [name]: input },
    external: [IS_OUTSIDE],
    resolve: { conditionNames: ["types", "import", "default"] },
    plugins: [declarationsIn(packages), dts({ dtsOnly: true, tsconfig: false, generator: "oxc" })],
    logLevel: "warn",
    onLog: (level, log, report) => EXPECTED_LOGS.test(log.message) || report(level, log),
    checks: { pluginTimings: false },
  });
  await build.write({ dir: outdir, format: "es" });
  await build.close();
  return join(outdir, `${name}.d.ts`);
}

/** Those of the workspace are in `packages`. Declarations name each other as the sources do: `./client.ts`, `@flamingo/protocol`. Those of other packages name their JavaScript. */
function declarationsIn(packages: string): Plugin {
  return {
    name: "emitted-declarations",
    resolveId: {
      order: "pre",
      async handler(specifier, importer, options) {
        const workspace = /^@flamingo\/([\w-]+)$/.exec(specifier);
        if (workspace) return join(packages, workspace[1]!, "src/index.d.ts");
        if (specifier === "capnweb") return fromClient.resolve("capnweb").replace(/\.c?js$/, ".d.ts");
        if (!importer || IS_OUTSIDE.test(specifier) || specifier.startsWith("node:")) return null;
        if (specifier.startsWith(".")) {
          const path = resolve(importer, "..", specifier);
          return [declarationOf(path), `${path}.d.ts`, join(path, "index.d.ts")].find((file) => file.endsWith(".ts") && existsSync(file)) ?? null;
        }
        const found = await this.resolve(specifier, importer, { ...options, skipSelf: true });
        const declaration = found && declarationOf(found.id);
        return declaration && existsSync(declaration) ? declaration : typesPackage(specifier, importer);
      },
    },
  };
}

/** `src/index.ts` as `src/index.d.ts`, and `index.mjs` as `index.d.mts`. */
const declarationOf = (path: string) => (/\.d\.[cm]?ts$/.test(path) ? path : path.replace(/\.([cm]?)[jt]sx?$/, ".d.$1ts"));

/** Where the types are of a package without its own. */
function typesPackage(name: string, importer: string): string {
  const pkg = createRequire(importer).resolve(`@types/${name.replace(/^@/, "").replace("/", "__")}/package.json`);
  return join(dirname(pkg), "index.d.ts");
}

const INFERRED = /^(?:export )?type (\w+) = z\.(infer|input|output)<typeof (\w+)>;$/gm;

/**
 * `types` with each `type Order = z.infer<typeof OrderSchema>` written out, as TypeScript works it
 * out: `type Order = { field: string; … }`. Who writes a site has no use for zod.
 */
function withoutSchemas(types: string, work: string): string {
  const inferred = [...types.matchAll(INFERRED)].map(([, name, direction, schema]) => ({ name: name!, direction: direction!, schema: schema! }));
  // In the same module, for the types that have a name to be written as that.
  const source = [
    // They were checked as sources. Here, only some rules for sources would be broken.
    "// @ts-nocheck",
    types,
    "declare function output<S extends z.ZodType>(): z.output<S>;",
    "declare function input<S extends z.ZodType>(): z.input<S>;",
    // The type of a call is worked out, where a type that is named is written as its name.
    ...inferred.map(({ name, direction, schema }) => `export const inferred_${name} = ${direction === "input" ? "input" : "output"}<typeof ${schema}>();`),
  ];
  writeFileSync(join(work, "inferred.ts"), source.join("\n"));
  const compilerOptions = { rootDir: ".", outDir: "out", paths: { zod: [zodTypes()] } };
  writeFileSync(join(work, "tsconfig.json"), JSON.stringify({ extends: join(PACKAGE, "tsconfig.types.json"), compilerOptions, include: ["inferred.ts"] }));
  tsc(["-p", join(work, "tsconfig.json")]);

  const written = readFileSync(join(work, "out/inferred.d.ts"), "utf8");
  const typeOf = new Map(
    written
      .split(/^export declare const inferred_/m)
      .slice(1)
      .map((declaration) => [declaration.slice(0, declaration.indexOf(":")), declaration.slice(declaration.indexOf(":") + 1).trim()]),
  );
  return types.replace(INFERRED, (_type, name: string) => {
    const type = typeOf.get(name);
    if (!type) throw new Error(`TypeScript wrote no type for ${name}`);
    return `type ${name} = ${type}`;
  });
}

const zodTypes = () => fromProtocol.resolve("zod").replace(/\.c?js$/, ".d.ts");
