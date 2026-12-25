import { isDocument } from "@flamingo/core";
import { REACT_VERSIONS } from "@flamingo/react/versions";
import pkg from "../../package.json" with { type: "json" };

/** What eject writes into a project, each a function of the project alone. */

/** The versions Flamingo itself is built and tested with (`files.test.ts` compares them). */
export const TOOL_VERSIONS = { "@vitejs/plugin-react": "^6.4.0", "oxc-transform-react": "0.164.0", vite: "^8.4.1" };
/** What compiles documents in MDX as Flamingo does, for projects that have one. */
export const MDX_VERSIONS = { "@mdx-js/rollup": "^3.1.1", "remark-frontmatter": "^5.0.0", "remark-gfm": "^4.0.1" };
export const TYPE_VERSIONS = { "@types/react": "^19.3.3", "@types/react-dom": "^19.3.0" };

const DEV_PORT = 5173;
/** `flamingo dev` runs the command, and shows what is at `upstream`. */
export const DEV_SETTINGS = {
  command: `vite --port ${DEV_PORT} --strictPort`,
  upstream: `http://localhost:${DEV_PORT}`,
};
/** Without its list of files, of which `flamingo/react` alone makes almost 200 (its diagrams, loaded when used). */
export const BUILD_COMMAND = "vite build --logLevel warn";

export function packageJson({ isTypeScript, hasDocuments }: { isTypeScript: boolean; hasDocuments: boolean }): string {
  const manifest = {
    private: true,
    type: "module",
    dependencies: { flamingo: `npm:@semistrict/flamingo-react@${pkg.version}`, ...REACT_VERSIONS },
    devDependencies: { ...(isTypeScript ? TYPE_VERSIONS : {}), ...(hasDocuments ? MDX_VERSIONS : {}), ...TOOL_VERSIONS },
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** `siteDir` and `outDir` are paths from the project's directory. */
export function viteConfig({ siteDir, outDir, hasDocuments }: { siteDir: string; outDir: string; hasDocuments: boolean }): string {
  return `import { cp } from "node:fs/promises";
import { join, resolve } from "node:path";
${hasDocuments ? MDX_IMPORTS : ""}import react from "@vitejs/plugin-react";
import { functionsRunLater } from "flamingo/vite";
import { defineConfig } from "vite";

const site = ${JSON.stringify(siteDir)};
const out = ${JSON.stringify(outDir)};

export default defineConfig({
  root: site,
  // The site does not know its own address, so its files find each other by relative ones.
  base: "./",
  // flamingo/3d reads these by their address, so they stay files however small they are.
  assetsInclude: ["**/*.glb"],
  // flamingo/react and React are most of the first file, which is a little over Vite's limit of 500 kB.
  build: { outDir: resolve(out), emptyOutDir: true, chunkSizeWarningLimit: 1000, assetsInlineLimit: (file) => (file.endsWith(".glb") ? false : undefined) },
  plugins: [${hasDocuments ? "\n    documents()," : ""}
    // React Compiler, as in Flamingo: components remember what they made, without useMemo or useCallback.
    // It takes what hooks are given to run at once: the first plugin keeps it from reading early what that needs later.
    functionsRunLater(),
    react({ compiler: true }),
    otherFiles(),
  ],
});

${hasDocuments ? MDX_PLUGIN : ""}/** Images, pages of plain HTML and all else that is not compiled keeps its address in the site. */
function otherFiles() {
  const compiled = /\\.(jsx|tsx?|mdx)$/;
  const page = join(site, "index.html");
  const isFlamingos = (id) => id.startsWith("/__flamingo/");
  return {
    name: "other-files",
    enforce: "pre",
    // Pages of plain HTML import Flamingo's own scripts. Browsers get those from Flamingo, not from Vite.
    resolveId: (id) => (isFlamingos(id) ? id : null),
    load: (id) => (isFlamingos(id) ? "" : null),
    writeBundle: () => cp(site, out, { recursive: true, filter: (file) => !compiled.test(file) && file !== page }),
  };
}
`;
}

const MDX_IMPORTS = `import mdx from "@mdx-js/rollup";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
`;

const MDX_PLUGIN = `/** Documents in MDX, which look as flamingo/mdx has it. */
function documents() {
  return { enforce: "pre", ...mdx({ providerImportSource: "flamingo/mdx", remarkPlugins: [remarkFrontmatter, remarkGfm] }) };
}

`;

/** `entryModule` is a file beside the page. */
export function indexHtml({ title, entryModule }: { title: string; entryModule: string }): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <title>${title.replace(/[&<]/g, (character) => (character === "&" ? "&amp;" : "&lt;"))}</title>
    <!-- The styles of flamingo/react, in your organization's theme. Flamingo serves them, not Vite. -->
    <link rel="stylesheet" href="/__flamingo/ui.css" vite-ignore />
  </head>
  <body>
    <script type="module" src="/${entryModule}"></script>
  </body>
</html>
`;
}

export function entryModule(entry: string): string {
  const document = isDocument(entry);
  return `${document ? 'import { documentPage } from "flamingo/mdx";\n' : ""}import { mount } from "flamingo/react";
import App from "./${entry}";

mount(${document ? "documentPage(App)" : "App"});
`;
}

/** `.gitignore` with `directories` in it, or null when it has them already. */
export function gitignoreWith(text: string, directories: readonly string[]): string | null {
  const ignored = new Set(text.split(/\r?\n/).map((line) => line.trim().replace(/^\/|\/$/g, "")));
  const missing = directories.filter((directory) => !ignored.has(directory));
  if (missing.length === 0) return null;
  const start = text === "" || text.endsWith("\n") ? text : `${text}\n`;
  return `${start}${missing.map((directory) => `${directory}/\n`).join("")}`;
}
