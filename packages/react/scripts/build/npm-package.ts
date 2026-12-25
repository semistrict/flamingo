import type { Metafile } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import type { RuntimeManifest } from "./manifest.ts";

const REPOSITORY = resolve(import.meta.dirname, "../../../..");

/**
 * The package an ejected app installs as `flamingo`: the same files as in Flamingo, without React,
 * which is the app's own there.
 */
export function writeNpmPackage(outdir: string, dist: string, manifest: RuntimeManifest, metafiles: readonly Metafile[]): void {
  mkdirSync(outdir, { recursive: true });
  const files = [...new Set(metafiles.flatMap(({ outputs }) => Object.keys(outputs).map((path) => basename(path))))];
  for (const file of files) cpSync(join(dist, file), join(outdir, file));
  cpSync(join(dist, "types/flamingo-react.d.ts"), join(outdir, "flamingo-react.d.ts"));
  cpSync(join(REPOSITORY, "LICENSE"), join(outdir, "LICENSE"));
  cpSync("README.md", join(outdir, "README.md"));
  writeFileSync(join(outdir, "THIRD_PARTY_NOTICES.txt"), noticesOf(metafiles));
  writeFileSync(join(outdir, "package.json"), `${JSON.stringify(packageJson(manifest), null, 2)}\n`);
}

function packageJson({ production, development }: RuntimeManifest) {
  return {
    name: "@semistrict/flamingo-react",
    version: pkg.version,
    description: "flamingo/react: hooks and components for Flamingo sites, for apps with a build of their own",
    license: "BSD-3-Clause",
    homepage: "https://flamingo.semistrict.com/docs",
    repository: { type: "git", url: "git+https://github.com/semistrict/flamingo.git", directory: "packages/react" },
    type: "module",
    sideEffects: false,
    exports: {
      "./react": {
        types: "./flamingo-react.d.ts",
        development: `./${development.imports["flamingo/react"]}`,
        default: `./${production.imports["flamingo/react"]}`,
      },
      "./package.json": "./package.json",
    },
    peerDependencies: pkg.peerDependencies,
  };
}

/** The licenses of the packages whose code is in the files. */
function noticesOf(metafiles: readonly Metafile[]): string {
  const roots = new Set<string>();
  for (const { inputs } of metafiles) {
    for (const input of Object.keys(inputs)) {
      const root = /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(input)?.[0];
      if (root) roots.add(root);
    }
  }
  const notices = [...roots].map((root) => {
    const { name, version, license } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, string>;
    const file = readdirSync(root).find((entry) => /^licen[cs]e(\.(md|txt))?$/i.test(entry));
    if (!file) throw new Error(`Missing license for ${name} (${license})`);
    const others = join(root, "THIRD_PARTY_NOTICES");
    return [`${name} ${version}`, readFileSync(join(root, file), "utf8"), existsSync(others) ? readFileSync(others, "utf8") : ""].join("\n\n");
  });
  return [...new Set(notices)].sort().join("\n\n");
}
