import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { bundleTypes } from "@flamingo/declarations";
import { ENV_TYPES } from "@flamingo/protocol";
import { AMBIENT_TYPES, entryName, ICON_TYPES, KIT_ENTRIES, VITE_PLUGIN } from "./entries.ts";

/** The types of each of the kit's packages as one file, `<outdir>/flamingo-react.d.ts`, that needs no other package's than React's. */
export async function buildTypes(outdir: string): Promise<void> {
  await bundleTypes(
    {
      packageDir: resolve(import.meta.dirname, "../.."),
      entries: [...Object.entries(KIT_ENTRIES).map(([specifier, source]) => ({ name: entryName(specifier), source })), ICON_TYPES, VITE_PLUGIN],
      // Editors have React beside these.
      outside: /^react(-dom)?($|\/)/,
      // Of `flamingo/3d`: what three's shader language adds to its nodes, and React's reconciler, which is no part of what it offers.
      expectedLogs: /Relative module declaration|react-reconciler\/index\.d\.ts uses CommonJS/,
    },
    outdir,
  );
  const packageDir = resolve(import.meta.dirname, "../..");
  writeFileSync(join(outdir, AMBIENT_TYPES), `${readFileSync(join(packageDir, "src/ambient.d.ts"), "utf8")}\n${ENV_TYPES}\n`);
}
