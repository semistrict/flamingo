import { ROUTE_TREE } from "./modules.ts";
import type { SiteContents } from "./packages.ts";

interface ViteProject extends SiteContents {
  /** The site's directory, and where to build it to, both in the project's. */
  siteDir: string;
  outDir: string;
}

/** `vite.config.js` */
export function viteConfig({ siteDir, outDir, hasDocuments, hasPages }: ViteProject): string {
  const imports = [
    ...(hasDocuments ? [`import mdx from "@mdx-js/rollup";`] : []),
    ...(hasPages ? [`import tailwindcss from "@tailwindcss/vite";`] : []),
    `import react from "@vitejs/plugin-react";`,
    `import { ${hasPages ? "fileRoutes, functionsRunLater" : "functionsRunLater"} } from "flamingo/vite";`,
    ...(hasDocuments ? [`import remarkFrontmatter from "remark-frontmatter";`, `import remarkGfm from "remark-gfm";`] : []),
    `import { defineConfig } from "vite";`,
  ];
  return `import { cp } from "node:fs/promises";
import { join } from "node:path";
${imports.join("\n")}

const project = import.meta.dirname;
const site = join(project, ${JSON.stringify(siteDir)});
const out = join(project, ${JSON.stringify(outDir)});

export default defineConfig({
  root: site,
  // The site does not know its own address, so its files find each other by relative ones.
  base: "./",
  // In every file, "@/components/card" is the one at the top of the project.
  resolve: { alias: { "@": project } },
  // flamingo/3d reads models by their address.
  assetsInclude: ["**/*.glb"],
  // Files stay files however small they are, for the site to read by their address.
  // flamingo/react and React are most of the first one, which is a little over Vite's limit of 500 kB.
  build: { outDir: out, emptyOutDir: true, assetsInlineLimit: 0, chunkSizeWarningLimit: 1000 },
  plugins: [${hasDocuments ? "\n    documents()," : ""}${hasPages ? `\n    // Each file of the site is a page, which loads when it is opened.\n    fileRoutes({ pages: site, routeTree: join(project, "${ROUTE_TREE}") }),\n    tailwindcss(),` : ""}
    // React Compiler: components remember what they made, without useMemo or useCallback.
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

const MDX_PLUGIN = `/** Documents in MDX, which look as flamingo/mdx has it. */
function documents() {
  return { enforce: "pre", ...mdx({ providerImportSource: "flamingo/mdx", remarkPlugins: [remarkFrontmatter, remarkGfm] }) };
}

`;
