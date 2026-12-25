import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { rolldown, type Plugin } from "rolldown";
import { dts } from "rolldown-plugin-dts";
import { mergeAugmentations } from "./augmentations.ts";

const PACKAGES = resolve(import.meta.dirname, "../..");
const fromClient = createRequire(join(PACKAGES, "client/package.json"));
const fromProtocol = createRequire(join(PACKAGES, "protocol/package.json"));

/** The types of a workspace package that is published. */
export interface PublishedTypes {
  /** The package's directory, with a `tsconfig.types.json` that writes the declarations of all it needs of the workspace. */
  packageDir: string;
  /** The declaration files to write: `<name>.d.ts`, of what the module `source` exports. */
  entries: ReadonlyArray<{ name: string; source: string }>;
  /** The packages whose types stay with them: those who install this one have these too. */
  outside: RegExp;
  /** What the bundler may say about the sources. */
  expectedLogs?: RegExp;
}

/** Writes each entry's types to `outdir` as one file that needs nothing but the packages `outside`. */
export async function bundleTypes({ packageDir, entries, outside, expectedLogs }: PublishedTypes, outdir: string): Promise<void> {
  // Inside the package, for what is written there to find other packages as its sources do.
  const parent = join(packageDir, "node_modules/.types");
  mkdirSync(parent, { recursive: true });
  const work = mkdtempSync(join(parent, "build-"));
  const packages = join(work, "packages");
  // Of zod nothing is left in the end.
  const isOutside = (specifier: string) => specifier === "zod" || outside.test(specifier);
  const bundle = (input: string, dir: string, name: string) => bundleFile({ input, dir, name, packages, isOutside, expectedLogs });
  try {
    tsc(packageDir, ["-p", "tsconfig.types.json", "--outDir", work]);
    await Promise.all(
      entries.map(async ({ name, source }) => {
        const bundled = await bundle(join(packages, basename(packageDir), declarationOf(source)), join(work, name), "bundled");
        const types = mergeAugmentations(readFileSync(bundled, "utf8").replace(LEFT_OUT, ""), isOutside);
        // Again after the schemas are written out, as nothing uses them any more.
        writeFileSync(bundled, types.match(INFERRED) ? withoutSchemas(types, dirname(bundled), packageDir) : types);
        await bundle(bundled, outdir, name);
      }),
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function tsc(packageDir: string, options: string[]): void {
  execFileSync(join(import.meta.dirname, "../node_modules/.bin/tsc"), options, { cwd: packageDir, stdio: "inherit" });
}

/**
 * What a file of a package adds to another one of it, as three's shader language does to its nodes:
 * there are no such files any more. And the package with the types of virtual reality, which editors do not have.
 */
const LEFT_OUT = /^declare module "\.[^]*?^}\n|^\/\/\/ <reference types=.*\n/gm;

interface FileBundle {
  input: string;
  dir: string;
  name: string;
  /** Where the declarations of the workspace's packages are. */
  packages: string;
  isOutside: (specifier: string) => boolean;
  expectedLogs: RegExp | undefined;
}

async function bundleFile({ input, dir, name, packages, isOutside, expectedLogs }: FileBundle): Promise<string> {
  const build = await rolldown({
    input: { [name]: input },
    external: isOutside,
    resolve: { conditionNames: ["types", "import", "default"] },
    plugins: [declarationsIn(packages, isOutside), dts({ dtsOnly: true, tsconfig: false, generator: "oxc" })],
    logLevel: "warn",
    onLog: (level, log, report) => expectedLogs?.test(log.message) || report(level, log),
    checks: { pluginTimings: false },
  });
  await build.write({ dir, format: "es" });
  await build.close();
  return join(dir, `${name}.d.ts`);
}

/** Those of the workspace are in `packages`. Declarations name each other as the sources do: `./client.ts`, `@flamingo/protocol`. Those of other packages name their JavaScript. */
function declarationsIn(packages: string, isOutside: (specifier: string) => boolean): Plugin {
  return {
    name: "emitted-declarations",
    resolveId: {
      order: "pre",
      async handler(specifier, importer, options) {
        const workspace = /^@flamingo\/([\w-]+)$/.exec(specifier);
        if (workspace) return join(packages, workspace[1]!, "src/index.d.ts");
        if (specifier === "capnweb") return fromClient.resolve("capnweb").replace(/\.c?js$/, ".d.ts");
        if (!importer || isOutside(specifier) || specifier.startsWith("node:")) return null;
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
 * out: `type Order = { field: string; … }`. Who uses the package has no use for zod.
 */
function withoutSchemas(types: string, work: string, packageDir: string): string {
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
  writeFileSync(join(work, "tsconfig.json"), JSON.stringify({ extends: join(packageDir, "tsconfig.types.json"), compilerOptions, include: ["inferred.ts"] }));
  tsc(packageDir, ["-p", join(work, "tsconfig.json")]);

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
