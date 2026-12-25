import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import pkg from "../package.json" with { type: "json" };
import { templateDirs } from "../src/project/templates.ts";
import { thirdPartyNotices } from "./notices.ts";
import { syncEmbeddedDocs } from "./sync-docs.ts";

// Publish only the Node entrypoint. The workspace packages and the separately hosted
// Bouncer client must all resolve at build time, without any consumer registry setup.
syncEmbeddedDocs();
execFileSync("node", ["../emulator/scripts/build-runtime.ts"], { stdio: "inherit" });
mkdirSync("dist", { recursive: true });
const { metafile } = await build({
  entryPoints: ["src/bin.ts"],
  outfile: "dist/flamingo.js",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: true,
  metafile: true,
  // CJS dependencies bundled into the ESM CLI (such as `ws`) use `require("events")`, etc.
  banner: {
    js: 'import { createRequire as __flCreateRequire } from "node:module"; const require = __flCreateRequire(import.meta.url);',
  },
  // What Node.js loads of it by default is written in a way that cannot be bundled.
  alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
  // Optional native performance addons of `ws` (pure JS fallback is bundled).
  external: ["bufferutil", "utf-8-validate"],
});
chmodSync("dist/flamingo.js", 0o755);

// What `flamingo init --template` starts projects from.
rmSync("dist/templates", { recursive: true, force: true });
for (const [name, dir] of await templateDirs()) cpSync(dir, join("dist/templates", name), { recursive: true });

// What only a site written in built-in React needs, read when there is one: the compiler, and React
// for its pages and its author's editor.
for (const dir of ["dist/react", "dist/wasm"]) rmSync(dir, { recursive: true, force: true });
cpSync("../emulator/generated/react", "dist/react", { recursive: true });
mkdirSync("dist/wasm");
copyFileSync("../code-compiler/wasm/compiler.wasm", "dist/wasm/compiler.wasm");

const manifest = {
  name: "@semistrict/flamingo",
  version: pkg.version,
  description: "Flamingo CLI for database projects, hosted sites, realtime queries and offline guides",
  license: pkg.license,
  homepage: "https://flamingo.semistrict.com/docs/cli",
  repository: { type: "git", url: "git+https://github.com/semistrict/flamingo.git", directory: "packages/cli" },
  type: "module",
  engines: { node: ">=22" },
  bin: { flamingo: "./flamingo.js" },
  files: ["flamingo.js", "react", "templates", "wasm", "THIRD_PARTY_NOTICES.txt"],
};
writeFileSync("dist/package.json", JSON.stringify(manifest, null, 2) + "\n");
copyFileSync("../../LICENSE", "dist/LICENSE");
copyFileSync("README.md", "dist/README.md");

writeFileSync("dist/THIRD_PARTY_NOTICES.txt", thirdPartyNotices(metafile));
