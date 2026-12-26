import { build, type Metafile } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { AMBIENT_TYPES, entryName, ICON_TYPES, KIT_SPECIFIERS, TAILWIND, VITE_PLUGIN, type KitSpecifier } from "./entries.ts";
import type { ModeManifest, RuntimeManifest } from "./manifest.ts";

const REPOSITORY = resolve(import.meta.dirname, "../../../..");

/**
 * The package an ejected app installs as `flamingo`: the same files as in Flamingo, without React,
 * which is the app's own there.
 */
export async function writeNpmPackage(outdir: string, dist: string, manifest: RuntimeManifest, metafiles: readonly Metafile[]): Promise<void> {
  mkdirSync(outdir, { recursive: true });
  const files = [...new Set(metafiles.flatMap(({ outputs }) => Object.keys(outputs).map((path) => basename(path))))];
  for (const file of files) cpSync(join(dist, file), join(outdir, file));
  const { dir: icons } = manifest.production.icons;
  cpSync(join(dist, icons), join(outdir, icons), { recursive: true });
  for (const name of [...KIT_SPECIFIERS.map(entryName), ICON_TYPES.name, VITE_PLUGIN.name]) cpSync(join(dist, "types", `${name}.d.ts`), join(outdir, `${name}.d.ts`));
  await build({ entryPoints: { [VITE_PLUGIN.name]: VITE_PLUGIN.source }, outdir, bundle: true, format: "esm", platform: "node", target: "node22", external: ["@tanstack/*"] });
  cpSync(join(dist, "types", AMBIENT_TYPES), join(outdir, AMBIENT_TYPES));
  cpSync(join("src", TAILWIND), join(outdir, TAILWIND));
  cpSync(join(REPOSITORY, "LICENSE"), join(outdir, "LICENSE"));
  cpSync("README.md", join(outdir, "README.md"));
  writeFileSync(join(outdir, "THIRD_PARTY_NOTICES.txt"), noticesOf(metafiles));
  writeFileSync(join(outdir, "package.json"), `${JSON.stringify(packageJson(manifest), null, 2)}\n`);
}

/** What `flamingo/vite` and `flamingo/tailwind.css` load, which only a project of pages has. */
const { "@tanstack/router-generator": generator, "@tanstack/router-plugin": routerPlugin, tailwindcss } = pkg.devDependencies;
const BUILD_PEERS = { "@tanstack/router-generator": generator, "@tanstack/router-plugin": routerPlugin, tailwindcss };

const fileOf = ({ imports, packages }: ModeManifest, specifier: KitSpecifier) => `./${imports[specifier] ?? packages[specifier]!.file}`;

function packageJson({ production, development }: RuntimeManifest) {
  return {
    name: "@semistrict/flamingo-react",
    version: pkg.version,
    description: "flamingo/react: hooks and components for Flamingo sites, for apps with a build of their own",
    license: "BSD-3-Clause",
    homepage: "https://flamingo.semistrict.com/docs",
    repository: { type: "git", url: "git+https://github.com/semistrict/flamingo.git", directory: "packages/react" },
    type: "module",
    sideEffects: ["*.css"],
    exports: {
      ...Object.fromEntries(
        KIT_SPECIFIERS.map((specifier) => [
          specifier.replace(/^flamingo/, "."),
          { types: `./${entryName(specifier)}.d.ts`, development: fileOf(development, specifier), default: fileOf(production, specifier) },
        ]),
      ),
      "./icons/*": { types: `./${ICON_TYPES.name}.d.ts`, default: `./${production.icons.dir}/*.js` },
      "./vite": { types: `./${VITE_PLUGIN.name}.d.ts`, default: `./${VITE_PLUGIN.name}.js` },
      "./tailwind.css": `./${TAILWIND}`,
      "./types": { types: `./${AMBIENT_TYPES}` },
      "./package.json": "./package.json",
    },
    peerDependencies: { ...pkg.peerDependencies, ...BUILD_PEERS },
    peerDependenciesMeta: Object.fromEntries(Object.keys(BUILD_PEERS).map((name) => [name, { optional: true }])),
  };
}

/** The licenses of the packages whose code is in the files, or, as lucide's, whose drawings are. */
function noticesOf(metafiles: readonly Metafile[]): string {
  const roots = new Set<string>();
  roots.add(dirname(createRequire(import.meta.url).resolve("lucide-react/package.json")));
  for (const { inputs } of metafiles) {
    for (const input of Object.keys(inputs)) {
      const root = /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(input)?.[0];
      if (root) roots.add(root);
    }
  }
  const notices = [...roots].map((root) => {
    const { name, version, license } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, string>;
    const file = readdirSync(root).find((entry) => /^licen[cs]e(\.(md|txt))?$/i.test(entry));
    const text = file ? readFileSync(join(root, file), "utf8") : UNSHIPPED_LICENSES[name!];
    if (!text) throw new Error(`Missing license for ${name} (${license})`);
    const others = join(root, "THIRD_PARTY_NOTICES");
    return [`${name} ${version}`, text, existsSync(others) ? readFileSync(others, "utf8") : ""].join("\n\n");
  });
  return [...new Set(notices)].sort().join("\n\n");
}

/** Of packages that name a license but do not contain it: what their repository has. */
const UNSHIPPED_LICENSES: Readonly<Record<string, string>> = {
  // It also contains React's reconciler, which is under the same license, by Meta Platforms, Inc. and affiliates.
  "@react-three/fiber": `MIT License

Copyright (c) 2019-2025 Poimandres

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`,
};
