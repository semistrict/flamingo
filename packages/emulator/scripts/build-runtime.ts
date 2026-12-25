import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";
import { buildCompiler } from "../../code-compiler/build.ts";

/**
 * Bundles Flamingo's real Cloudflare Worker API + 4 Durable Objects (`OrgDO`, `UserDO`,
 * `MemberDO`, `DatabaseDO`) into a single Node-importable ESM module at
 * `packages/emulator/generated/worker-runtime.mjs`.
 *
 * Only two build-time adaptations are applied:
 *  1. Vite `?raw` imports (browser bundles + docs markdown) are inlined as strings.
 *  2. `"cloudflare:workers"` resolves to `src/runtime/cloudflare-workers-shim.ts`.
 *
 * Also what an app in built-in React needs here: the compiler (`packages/code-compiler/wasm`), and
 * React's files, copied to `generated/react/`.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const emulatorRoot = resolve(__dirname, "..");
const repoRoot = resolve(emulatorRoot, "../..");
const cfAppDir = resolve(repoRoot, "apps/cloudflare");
const shimPath = resolve(emulatorRoot, "src/runtime/cloudflare-workers-shim.ts");
const outFile = resolve(emulatorRoot, "generated/worker-runtime.mjs");
/** Names what the compiler was built from (`COMPILER_VERSION` in `packages/code-compiler`). */
const compilerHashFile = resolve(repoRoot, "packages/code-compiler/wasm/inputs.sha256");
/** Apart from the Worker's own `dist-browser/`, which its build may be emptying or reading at the same time. */
const browserDir = resolve(emulatorRoot, "generated/browser");
/** Built by `packages/react`, which the Worker's browser build runs when its sources changed. */
const builtReactDir = resolve(repoRoot, "packages/react/dist-react");
const reactDir = resolve(emulatorRoot, "generated/react");

/** Always rebuilt (under a second): bundles left by an older checkout would run against today's Worker. */
function buildBrowserBundles(): void {
  execFileSync("node", ["--experimental-strip-types", "scripts/build-browser.ts", browserDir], {
    cwd: cfAppDir,
    stdio: "inherit",
  });
}

/**
 * Copy what `flamingo dev` serves of built-in React, which is its development files, and the types
 * for editors. Like the bundles above, apart from where the next build empties it.
 */
async function copyReact(): Promise<void> {
  const { development } = JSON.parse(readFileSync(join(builtReactDir, "manifest.json"), "utf8")) as {
    development: { imports: Record<string, string>; packages: Record<string, { file: string }>; icons: { dir: string; preload: string[] } };
  };
  const { imports, packages, icons } = development;
  // The files import each other, some only once a component needs them, and only esbuild knows which.
  const { metafile } = await build({
    entryPoints: [...Object.values(imports), ...Object.values(packages).map(({ file }) => file), ...icons.preload],
    absWorkingDir: builtReactDir,
    bundle: true,
    splitting: true,
    format: "esm",
    external: Object.keys(imports),
    outdir: reactDir,
    write: false,
    metafile: true,
    logLevel: "warning",
  });
  rmSync(reactDir, { recursive: true, force: true });
  mkdirSync(reactDir, { recursive: true });
  for (const file of Object.keys(metafile.inputs)) cpSync(join(builtReactDir, file), join(reactDir, file));
  cpSync(join(builtReactDir, icons.dir), join(reactDir, icons.dir), { recursive: true });
  cpSync(join(builtReactDir, "types"), join(reactDir, "types"), { recursive: true });
}

const rawAssetPlugin: Plugin = {
  name: "flamingo-raw-assets",
  setup(b) {
    b.onResolve({ filter: /\?raw$/ }, (args) => {
      const path = resolve(args.resolveDir, args.path.slice(0, -"?raw".length));
      return {
        path: dirname(path) === resolve(cfAppDir, "dist-browser") ? resolve(browserDir, basename(path)) : path,
        namespace: "raw-asset",
      };
    });
    b.onLoad({ filter: /.*/, namespace: "raw-asset" }, (args) => ({
      contents: readFileSync(args.path, "utf8"),
      loader: "text",
    }));
  },
};

const cloudflareWorkersShimPlugin: Plugin = {
  name: "flamingo-cloudflare-workers-shim",
  setup(b) {
    b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
      path: shimPath,
    }));
  },
};

const emulatorStubsPlugin: Plugin = {
  name: "flamingo-emulator-stubs",
  setup(b) {
    // Bindings / code_execute emulation is intentionally omitted in the local SQLite emulator,
    // so the Worker's compiler isolate is stubbed. Sites' apps are compiled in Node.js (`src/site/`).
    b.onResolve({ filter: /^@flamingo\/code-compiler$/ }, (args) => ({
      path: args.path,
      namespace: "emulator-code-stub",
    }));
    // The version is the real one: what an older compiler made of an app is not used again.
    b.onLoad({ filter: /.*/, namespace: "emulator-code-stub" }, () => ({
      contents: `
        export const COMPILER_VERSION = ${JSON.stringify(readFileSync(compilerHashFile, "utf8").trim().slice(0, 16))};
        export function compilerModules() { throw new Error("Code/bindings execution is not enabled in the local Flamingo emulator."); }`,
      loader: "js",
    }));
    // The emulator serves the project it is started in, so it bundles no templates to import.
    b.onResolve({ filter: /^@flamingo\/templates$/ }, (args) => ({
      path: args.path,
      namespace: "emulator-templates-stub",
    }));
    b.onLoad({ filter: /.*/, namespace: "emulator-templates-stub" }, () => ({
      contents: "export const TEMPLATES = [];",
      loader: "js",
    }));
  },
};

export async function buildWorkerRuntime(): Promise<void> {
  buildCompiler();
  buildBrowserBundles();
  await copyReact();
  mkdirSync(dirname(outFile), { recursive: true });

  await build({
    stdin: {
      contents: `
        export { handleWorkerApiRequest } from "./src/worker-api.ts";
        export { withDurableObjects } from "./src/env.ts";
        export { OrgDO } from "./src/dos/org-do.ts";
        export { UserDO } from "./src/dos/user-do.ts";
        export { MemberDO } from "./src/dos/member-do.ts";
        export { DatabaseDO } from "./src/dos/database-do.ts";
        export { sandboxCsp, SANDBOX_RESOURCE_HEADERS } from "./src/sites/security.ts";
      `,
      resolveDir: cfAppDir,
      sourcefile: "emulator-worker-entry.ts",
      loader: "ts",
    },
    outfile: outFile,
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    packages: "external",
    plugins: [rawAssetPlugin, cloudflareWorkersShimPlugin, emulatorStubsPlugin],
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildWorkerRuntime();
}
