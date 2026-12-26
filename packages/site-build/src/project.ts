/**
 * The project around a site written in React: what `flamingo eject` writes beside it, and what every
 * build uses without writing it there. There is one definition, so ejecting changes nothing about a site.
 */

/** What builds it. `tools/package.json` has the same, and `project.test.ts` compares them. */
export const TOOL_VERSIONS = { "@vitejs/plugin-react": "^6.4.0", "oxc-transform-react": "0.164.0", vite: "^8.4.1" };
/** For documents in MDX. */
export const MDX_VERSIONS = { "@mdx-js/rollup": "^3.1.1", "remark-frontmatter": "^5.0.0", "remark-gfm": "^4.0.1" };
/** For routes from the names of files. */
export const ROUTES_VERSIONS = { "@tanstack/router-generator": "1.169.0", "@tanstack/router-plugin": "1.170.0" };

export interface SiteProject {
  /** The site's directory, and where to build it to: from the project's directory, or absolute. */
  siteDir: string;
  outDir: string;
  /** Whether it has documents in MDX. */
  hasDocuments: boolean;
  /** The file that holds the routes made from the names of files; null when the site has no `routes/`. */
  routeTree: string | null;
}

/** `vite.config.js` */
export function viteConfig({ siteDir, outDir, hasDocuments, routeTree }: SiteProject): string {
  const helpers = ["functionsRunLater", ...(routeTree ? ["fileRoutes"] : [])].sort().join(", ");
  return `import { cp } from "node:fs/promises";
import { join, resolve } from "node:path";
${hasDocuments ? MDX_IMPORTS : ""}import react from "@vitejs/plugin-react";
import { ${helpers} } from "flamingo/vite";
import { defineConfig } from "vite";

const site = ${JSON.stringify(siteDir)};
const out = ${JSON.stringify(outDir)};

export default defineConfig({
  root: site,
  // The site does not know its own address, so its files find each other by relative ones.
  base: "./",
  // flamingo/3d reads models by their address.
  assetsInclude: ["**/*.glb"],
  // Files stay files however small they are, for the site to read by their address.
  // flamingo/react and React are most of the first one, which is a little over Vite's limit of 500 kB.
  build: { outDir: resolve(out), emptyOutDir: true, assetsInlineLimit: 0, chunkSizeWarningLimit: 1000 },
  plugins: [${hasDocuments ? "\n    documents()," : ""}${routeTree ? `\n    // A route for each file in routes/, which loads when it is opened.\n    fileRoutes({ site, routeTree: ${JSON.stringify(routeTree)} }),` : ""}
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

const MDX_IMPORTS = `import mdx from "@mdx-js/rollup";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
`;

const MDX_PLUGIN = `/** Documents in MDX, which look as flamingo/mdx has it. */
function documents() {
  return { enforce: "pre", ...mdx({ providerImportSource: "flamingo/mdx", remarkPlugins: [remarkFrontmatter, remarkGfm] }) };
}

`;

/** The app of a site that has only `routes/`. */
export const ROUTES_APP = `import { createRouter, RouterProvider } from "flamingo/router";
import { routeTree } from "./routeTree.gen";

const router = createRouter({ routeTree });

export default function App() {
  return <RouterProvider router={router} />;
}
`;

/** The same in TypeScript, where links then know the routes. */
export const TYPED_ROUTES_APP = `${ROUTES_APP}
declare module "flamingo/router" {
  interface Register {
    router: typeof router;
  }
}
`;
