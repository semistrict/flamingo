import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";

/**
 * Bundles Flamingo's real Cloudflare Worker API + 4 Durable Objects (`OrgDO`, `UserDO`,
 * `MemberDO`, `DatabaseDO`) into a single Node-importable ESM module at
 * `packages/emulator/generated/worker-runtime.mjs`.
 *
 * Only two build-time adaptations are applied:
 *  1. Vite `?raw` imports (browser bundles + docs markdown) are inlined as strings.
 *  2. `"cloudflare:workers"` resolves to `src/runtime/cloudflare-workers-shim.ts`.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const emulatorRoot = resolve(__dirname, "..");
const repoRoot = resolve(emulatorRoot, "../..");
const cfAppDir = resolve(repoRoot, "apps/cloudflare");
const distBrowserDir = resolve(cfAppDir, "dist-browser");
const shimPath = resolve(emulatorRoot, "src/runtime/cloudflare-workers-shim.ts");
const outFile = resolve(emulatorRoot, "generated/worker-runtime.mjs");

const requiredBrowserBundles = [
  "shell.js",
  "embed.js",
  "sandbox-bootstrap.js",
  "client.js",
  "page-bridge.js",
  "preview-runtime.js",
  "ui.js",
  "ui.css.txt",
];

function ensureBrowserBundles(): void {
  const missing = requiredBrowserBundles.some((file) => !existsSync(resolve(distBrowserDir, file)));
  if (!missing) return;
  execFileSync("node", ["--experimental-strip-types", "scripts/build-browser.ts"], {
    cwd: cfAppDir,
    stdio: "inherit",
  });
}

const rawAssetPlugin: Plugin = {
  name: "flamingo-raw-assets",
  setup(b) {
    b.onResolve({ filter: /\?raw$/ }, (args) => {
      const clean = args.path.slice(0, -"?raw".length);
      return {
        path: resolve(args.resolveDir, clean),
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

const virtualStartersPlugin: Plugin = {
  name: "flamingo-virtual-starters",
  setup(b) {
    b.onResolve({ filter: /^virtual:flamingo-starters(?:-meta)?$/ }, (args) => ({
      path: args.path,
      namespace: "virtual-starters",
    }));
    b.onLoad({ filter: /.*/, namespace: "virtual-starters" }, () => ({
      contents: "export const STARTERS = Object.freeze([]); export const STARTER_SUMMARIES = Object.freeze([]);",
      loader: "js",
    }));
    // Bindings / code_execute emulation is intentionally omitted in the local SQLite emulator,
    // so stub `@flamingo/code-compiler` (and `@cloudflare/puppeteer`) to keep the runtime pure JS.
    b.onResolve({ filter: /^@flamingo\/code-compiler$/ }, (args) => ({
      path: args.path,
      namespace: "emulator-code-stub",
    }));
    b.onLoad({ filter: /.*/, namespace: "emulator-code-stub" }, () => ({
      contents:
        'export const COMPILER_VERSION = "emulator-disabled"; export function compilerModules() { throw new Error("Code/bindings execution is not enabled in the local Flamingo emulator."); }',
      loader: "js",
    }));
    b.onResolve({ filter: /^@cloudflare\/puppeteer$/ }, (args) => ({
      path: args.path,
      namespace: "emulator-puppeteer-stub",
    }));
    b.onLoad({ filter: /.*/, namespace: "emulator-puppeteer-stub" }, () => ({
      contents:
        'export default { launch() { throw new Error("Cloudflare Browser Rendering is not available in the local emulator; use a local browser or Playwright against the emulator URL."); }, connect() { throw new Error("Cloudflare Browser Rendering is not available in the local emulator."); } };',
      loader: "js",
    }));
  },
};

export async function buildWorkerRuntime(): Promise<void> {
  ensureBrowserBundles();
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
    plugins: [rawAssetPlugin, cloudflareWorkersShimPlugin, virtualStartersPlugin],
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildWorkerRuntime();
}
