/**
 * Builds `dist-package/`: `@semistrict/flamingo-client`, ready for `pnpm publish`. What it uses of
 * the workspace is in its one file. `capnweb` stays a dependency, which has a build for each runtime.
 */
import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { bundleTypes } from "@flamingo/declarations";
import { build } from "esbuild";
import pkg from "../package.json" with { type: "json" };

const PACKAGE = resolve(import.meta.dirname, "..");
const OUT = join(PACKAGE, "dist-package");
rmSync(OUT, { recursive: true, force: true });

await Promise.all([
  build({
    absWorkingDir: PACKAGE,
    entryPoints: ["src/index.ts"],
    outdir: OUT,
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    external: ["capnweb"],
    logLevel: "warning",
  }),
  bundleTypes({ packageDir: PACKAGE, entries: [{ name: "index", source: "src/index.ts" }], outside: /^capnweb$/ }, OUT),
]);
cpSync(join(PACKAGE, "../../LICENSE"), join(OUT, "LICENSE"));
cpSync(join(PACKAGE, "README.md"), join(OUT, "README.md"));
writeFileSync(
  join(OUT, "package.json"),
  `${JSON.stringify(
    {
      name: "@semistrict/flamingo-client",
      version: pkg.version,
      description: "TypeScript SDK for Flamingo: records, live queries, assets and batches, in browsers, Node.js, Bun, Deno and Workers",
      license: pkg.license,
      homepage: "https://flamingo.semistrict.com/docs/client-sdk",
      repository: { type: "git", url: "git+https://github.com/semistrict/flamingo.git", directory: "packages/client" },
      type: "module",
      sideEffects: false,
      exports: { ".": { types: "./index.d.ts", default: "./index.js" }, "./package.json": "./package.json" },
      dependencies: { capnweb: pkg.dependencies.capnweb },
    },
    null,
    2,
  )}\n`,
);
