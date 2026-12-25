import type { BuildOptions, Plugin } from "esbuild";

export const MODES = ["production", "development"] as const;
export type Mode = (typeof MODES)[number];

/** What `react` and its parts are imported as. Everything else is built in. */
export const REACT_SPECIFIERS = ["react", "react/jsx-runtime", "react/compiler-runtime", "react-dom", "react-dom/client"] as const;
const IS_REACT = /^react(-dom)?(\/|$)/;

/** ES modules for browsers, each named by its content so that it can be cached forever. */
export function moduleOptions(mode: Mode, outdir: string) {
  return {
    outdir,
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    entryNames: "[name]-[hash]",
    chunkNames: "[name]-[hash]",
    define: { "process.env.NODE_ENV": JSON.stringify(mode) },
    jsx: "automatic",
    legalComments: "none",
    minifySyntax: true,
    minifyWhitespace: true,
    // In development, names are what errors and React's own tools show.
    minifyIdentifiers: mode === "production",
    metafile: true,
    logLevel: "warning",
  } as const satisfies BuildOptions;
}

/**
 * Leaves React to whoever loads the modules: the page's import map, or an ejected app's packages.
 * A CommonJS dependency's `require("react")`, which no browser has, becomes an import of the same.
 */
export const reactOutside: Plugin = {
  name: "react-outside",
  setup(build) {
    build.onResolve({ filter: IS_REACT }, ({ path, kind }) =>
      kind === "require-call" ? { path, namespace: "required-react" } : { path, external: true },
    );
    build.onLoad({ filter: /.*/, namespace: "required-react" }, ({ path }) => ({
      contents: `export * from ${JSON.stringify(path)};`,
      loader: "js",
    }));
  },
};
