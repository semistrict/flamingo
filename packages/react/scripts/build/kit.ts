import { build, type Metafile, type Plugin } from "esbuild";
import { basename } from "node:path";
import { entryOutput } from "./manifest.ts";
import { moduleOptions, reactOutside, type Mode } from "./esbuild-options.ts";

/** Mermaid, one file for each kind of diagram. The same for both builds: nobody debugs a page in it. */
export async function buildMermaid(outdir: string): Promise<{ file: string; metafile: Metafile }> {
  const { metafile } = await build({ ...moduleOptions("production", outdir), entryPoints: { mermaid: "mermaid" } });
  return { file: entryOutput(metafile, "mermaid"), metafile };
}

/** `flamingo/react`. What only some pages need are files of their own, loaded with `import()`. */
export async function buildKit(mode: Mode, outdir: string, mermaidFile: string): Promise<Metafile> {
  const { metafile } = await build({
    ...moduleOptions(mode, outdir),
    entryPoints: { "flamingo-react": "src/index.ts" },
    plugins: kitPlugins(mermaidFile),
  });
  return metafile;
}

/** What `flamingo/react` imports and is not built into it: React from the page, and the file Mermaid was built to. */
export function kitPlugins(mermaidFile: string): Plugin[] {
  const mermaidBeside: Plugin = {
    name: "mermaid-beside",
    setup(build) {
      build.onResolve({ filter: /^mermaid$/ }, () => ({ path: `./${basename(mermaidFile)}`, external: true }));
    },
  };
  return [reactOutside, mermaidBeside];
}
