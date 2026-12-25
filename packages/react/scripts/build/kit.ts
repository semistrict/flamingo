import { build, type Metafile, type Plugin } from "esbuild";
import { basename, resolve, sep } from "node:path";
import { entryName, KIT_ENTRIES } from "./entries.ts";
import { entryOutput } from "./manifest.ts";
import { moduleOptions, reactOutside, type Mode } from "./esbuild-options.ts";
import { compileReact } from "./react-compiler.ts";

/** Mermaid, one file for each kind of diagram. The same for both builds: nobody debugs a page in it. */
export async function buildMermaid(outdir: string): Promise<{ file: string; metafile: Metafile }> {
  const { metafile } = await build({ ...moduleOptions("production", outdir), entryPoints: { mermaid: "mermaid" } });
  return { file: entryOutput(metafile, "mermaid"), metafile };
}

/** `flamingo/react` and the packages beside it. What only some pages of one need are files of their own, loaded with `import()`. */
export async function buildKit(mode: Mode, outdir: string, mermaidFile: string): Promise<Metafile> {
  const { metafile } = await build({
    ...moduleOptions(mode, outdir),
    entryPoints: Object.fromEntries(Object.entries(KIT_ENTRIES).map(([specifier, source]) => [entryName(specifier), source])),
    plugins: [kitModules(), ...kitPlugins(mermaidFile)],
  });
  return metafile;
}

/** Compiles the modules in a directory with React Compiler, with what `addition` has for one added to it. */
export function compiledModules(dir: string, addition: (path: string) => string = () => ""): Plugin {
  const own = resolve(dir) + sep;
  return {
    name: `compiled-${basename(dir)}`,
    setup(build) {
      build.onLoad({ filter: /\.tsx?$/ }, async ({ path }) =>
        path.startsWith(own) ? { contents: (await compileReact(path)) + addition(path), loader: "jsx" } : undefined,
      );
    },
  };
}

/**
 * The kit's own modules. Each package also imports `flamingo/react`, which
 * every page has loaded already. esbuild makes a file for each set of entries that share a module: this
 * way what `flamingo/react` consists of has one such set, and stays in one file however many packages
 * use parts of it.
 */
function kitModules(): Plugin {
  const { "flamingo/react": react, ...packages } = KIT_ENTRIES;
  const entries = new Set(Object.values(packages).map((source) => resolve(source)));
  return compiledModules("src", (path) => (entries.has(path) ? `\nimport ${JSON.stringify(resolve(react))};\n` : ""));
}

/** What the kit imports and is not built into it: React from the page, and the file Mermaid was built to. */
export function kitPlugins(mermaidFile: string): Plugin[] {
  const mermaidBeside: Plugin = {
    name: "mermaid-beside",
    setup(build) {
      build.onResolve({ filter: /^mermaid$/ }, () => ({ path: `./${basename(mermaidFile)}`, external: true }));
    },
  };
  return [reactOutside, mermaidBeside, withoutMarkdownIt];
}

/** prosemirror-markdown sets up a parser that nobody asks for: the kit has one, and uses only what writes Markdown. */
const withoutMarkdownIt: Plugin = {
  name: "without-markdown-it",
  setup(build) {
    build.onResolve({ filter: /^markdown-it$/ }, ({ path }) => ({ path, namespace: "without" }));
    build.onLoad({ filter: /.*/, namespace: "without" }, () => ({ contents: "export default () => null;" }));
  },
};
