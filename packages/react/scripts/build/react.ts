import { build, type Metafile } from "esbuild";
import { createRequire } from "node:module";
import { moduleOptions, REACT_SPECIFIERS, type Mode } from "./esbuild-options.ts";

const require = createRequire(import.meta.url);

/** React's own CommonJS modules as ES modules that share one copy of it. */
export async function buildReact(mode: Mode, outdir: string): Promise<Metafile> {
  const { metafile } = await build({
    ...moduleOptions(mode, outdir),
    entryPoints: REACT_SPECIFIERS.map((specifier) => ({ in: `react-entry:${specifier}`, out: entryName(specifier) })),
    plugins: [
      {
        name: "react-entries",
        setup(build) {
          build.onResolve({ filter: /^react-entry:/ }, ({ path }) => ({ path: path.slice("react-entry:".length), namespace: "react-entry" }));
          build.onLoad({ filter: /.*/, namespace: "react-entry" }, ({ path }) => ({ contents: entry(path), loader: "js", resolveDir: import.meta.dirname }));
        },
      },
    ],
  });
  return metafile;
}

export const entryName = (specifier: string) => specifier.replace("/", "-");

/** A module has to name its exports, and what CommonJS exports is known only when it runs. */
function entry(specifier: string): string {
  const names = Object.keys(require(specifier) as object).filter((name) => name !== "default" && !name.startsWith("__"));
  return `import all from "${specifier}";\nexport default all;\nexport const { ${names.join(", ")} } = all;\n`;
}
