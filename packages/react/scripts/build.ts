/**
 * Builds `flamingo/react` and the packages beside it (`build/entries.ts`) in two forms:
 * - `dist-react/`: what Flamingo serves to sites, with React, the types for editors, and
 *   `manifest.json`, which says what a page loads.
 * - `dist-package/`: the npm package for ejected apps, ready for `pnpm publish`.
 */
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildIcons } from "./build/icons.ts";
import { buildKit, buildMermaid } from "./build/kit.ts";
import { manifestOf, type RuntimeManifest } from "./build/manifest.ts";
import { writeNpmPackage } from "./build/npm-package.ts";
import { buildReact } from "./build/react.ts";
import { copyReactTypes } from "./build/react-types.ts";
import { buildTypes } from "./build/types.ts";

process.chdir(join(import.meta.dirname, ".."));
const DIST = "dist-react";
const PACKAGE = "dist-package";
for (const dir of [DIST, PACKAGE]) rmSync(dir, { recursive: true, force: true });

const types = buildTypes(join(DIST, "types"));
const [mermaid, icons] = await Promise.all([buildMermaid(DIST), buildIcons(DIST)]);
const [production, development] = await Promise.all(
  (["production", "development"] as const).map(async (mode) => {
    const [react, kit] = await Promise.all([buildReact(mode, DIST), buildKit(mode, DIST, mermaid.file)]);
    return { kit, files: manifestOf(react, kit, icons) };
  }),
);
await types;
copyReactTypes(join(DIST, "types"));

const manifest: RuntimeManifest = { production: production!.files, development: development!.files };
writeFileSync(join(DIST, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
await writeNpmPackage(PACKAGE, DIST, manifest, [mermaid.metafile, icons.metafile, production!.kit, development!.kit]);
