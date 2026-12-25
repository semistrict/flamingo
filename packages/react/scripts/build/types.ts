import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { rolldown, type Plugin } from "rolldown";
import { dts } from "rolldown-plugin-dts";

const PACKAGE = resolve(import.meta.dirname, "../..");
/** Inside the package, for what is written there to find `zod` and `capnweb` as its sources do. */
const WORK = join(PACKAGE, "node_modules/.types");

const fromClient = createRequire(join(PACKAGE, "../client/package.json"));
const fromProtocol = createRequire(join(PACKAGE, "../protocol/package.json"));

/** The types of `flamingo/react` as one file, `<outdir>/<name>.d.ts`, that needs no other package's than React's. */
export async function buildTypes(outdir: string, name: string): Promise<void> {
  mkdirSync(WORK, { recursive: true });
  const work = mkdtempSync(join(WORK, "build-"));
  try {
    tsc(["-p", "tsconfig.types.json", "--outDir", work]);
    const bundled = await bundle(join(work, "packages/react/src/index.d.ts"), work, "bundled");
    writeFileSync(bundled, withoutSchemas(readFileSync(bundled, "utf8"), work));
    // Again, as nothing uses the schemas any more.
    await bundle(bundled, outdir, name);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function tsc(options: string[]): void {
  execFileSync(join(PACKAGE, "node_modules/.bin/tsc"), options, { cwd: PACKAGE, stdio: "inherit" });
}

async function bundle(input: string, outdir: string, name: string): Promise<string> {
  const build = await rolldown({
    input: { [name]: input },
    external: [/^react(-dom)?($|\/)/, "zod"],
    plugins: [declarationsNear(input), dts({ dtsOnly: true, tsconfig: false, generator: "oxc" })],
    logLevel: "warn",
  });
  await build.write({ dir: outdir, format: "es" });
  await build.close();
  return join(outdir, `${name}.d.ts`);
}

/** Declarations name each other as the sources do: `./client.ts`, `@flamingo/protocol`. */
function declarationsNear(input: string): Plugin {
  const packages = resolve(input, "../../..");
  return {
    name: "emitted-declarations",
    resolveId: {
      order: "pre",
      handler(specifier, importer) {
        const workspace = /^@flamingo\/([\w-]+)$/.exec(specifier);
        if (workspace) return join(packages, workspace[1]!, "src/index.d.ts");
        if (specifier === "capnweb") return fromClient.resolve("capnweb").replace(/\.c?js$/, ".d.ts");
        if (!specifier.startsWith(".") || !importer) return null;
        const path = resolve(importer, "..", specifier).replace(/\.tsx?$/, ".d.ts");
        return existsSync(path) ? path : null;
      },
    },
  };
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
  writeFileSync(join(work, "tsconfig.json"), JSON.stringify({ extends: "../../../tsconfig.types.json", compilerOptions, include: ["inferred.ts"] }));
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
