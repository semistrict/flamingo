import { isDocument, stemOf } from "@flamingo/core";

/** The modules and pages of a project that are the same for every site. */

/** What a site of pages gets its routes from, beside the app: written from the names of its files. */
export const ROUTE_TREE = "routeTree.gen.ts";

/** Where a site of pages has Tailwind from. One that the project has itself is used in its place. */
export const STYLESHEET = "tailwind.css";

/** The app of a site whose files are its pages. In TypeScript, links then know the routes. */
export function routesApp({ isTypeScript }: { isTypeScript: boolean }): string {
  return `import { createRouter, RouterProvider } from "flamingo/router";
import { routeTree } from "./routeTree.gen";
import "./${STYLESHEET}";

const router = createRouter({ routeTree });
${isTypeScript ? ROUTER_TYPES : ""}
export default function App() {
  return <RouterProvider router={router} />;
}
`;
}

const ROUTER_TYPES = `
declare module "flamingo/router" {
  interface Register {
    router: typeof router;
  }
}
`;

export const TAILWIND = `/* Tailwind, in your organization's theme. */
@import "flamingo/tailwind.css";

/* Where the names of its classes are. */
@source "./**/*.{js,jsx,ts,tsx,mdx}";
@source not "./bindings";
@source not "./dist";
`;

/** The component to show, of the app that a module finds at `app`. */
function importOfApp(app: string): { imports: string; component: string } {
  if (!isDocument(app)) return { imports: `import App from "${stemOf(app)}";\n`, component: "App" };
  return { imports: `import { documentPage } from "flamingo/mdx";\nimport App from "${app}";\n`, component: "documentPage(App)" };
}

/** The module that the page loads, which shows the app. */
export function mainModule(app: string): string {
  const { imports, component } = importOfApp(app);
  return `import { mount } from "flamingo/react";\n${imports}\nmount(${component});\n`;
}

/** The same for a page that Flamingo mounts: the app is its default export. */
export function exportModule(app: string): string {
  const { imports, component } = importOfApp(app);
  return `${imports}\nexport default ${component};\n`;
}

/** The page of the site in `siteDir` that loads `main`, a file in there or at the top of the project. */
export function indexHtml({ title, main, siteDir }: { title: string; main: string; siteDir: string }): string {
  const isInSite = siteDir === "" || main.startsWith(`${siteDir}/`);
  const script = isInSite
    ? `<script type="module" src="/${siteDir === "" ? main : main.slice(siteDir.length + 1)}"></script>`
    : `<script type="module">import "@/${main}";</script>`;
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
    ${script}
  </body>
</html>
`;
}
