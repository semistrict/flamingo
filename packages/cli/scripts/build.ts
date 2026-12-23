import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import pkg from "../package.json" with { type: "json" };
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
  // Optional native performance addons of `ws` (pure JS fallback is bundled).
  external: ["bufferutil", "utf-8-validate"],
});
chmodSync("dist/flamingo.js", 0o755);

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
  files: ["flamingo.js", "THIRD_PARTY_NOTICES.txt"],
};
writeFileSync("dist/package.json", JSON.stringify(manifest, null, 2) + "\n");
copyFileSync("../../LICENSE", "dist/LICENSE");
copyFileSync("README.md", "dist/README.md");

// Include the licenses of the third-party code actually bundled into the CLI.
const packages = new Set<string>();
for (const input of Object.keys(metafile.inputs)) {
  const root = input.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0];
  if (root) packages.add(root);
}
const notices = [...packages].sort().map((root) => {
  const { name, version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const license = readdirSync(root).find((file) => /^licen[cs]e(\.(md|txt))?$/i.test(file));
  if (!license) throw new Error(`Missing license for ${name}`);
  return `${name} ${version}\n\n${readFileSync(join(root, license), "utf8")}`;
});
writeFileSync("dist/THIRD_PARTY_NOTICES.txt", notices.join("\n\n"));
