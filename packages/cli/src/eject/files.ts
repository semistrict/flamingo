import { isDocument } from "@flamingo/core";
import { REACT_VERSIONS } from "@flamingo/react/versions";
import { MDX_VERSIONS, ROUTES_VERSIONS, TOOL_VERSIONS } from "@flamingo/site-build/project";
import pkg from "../../package.json" with { type: "json" };

/** What eject writes into a project, each a function of the project alone. */

export const TYPE_VERSIONS = { "@types/react": "^19.3.3", "@types/react-dom": "^19.3.0" };

const DEV_PORT = 5173;
/** `flamingo dev` runs the command, and shows what is at `upstream`. */
export const DEV_SETTINGS = {
  command: `vite --port ${DEV_PORT} --strictPort`,
  upstream: `http://localhost:${DEV_PORT}`,
};
/** Without its list of files, of which `flamingo/react` alone makes almost 200 (its diagrams, loaded when used). */
export const BUILD_COMMAND = "vite build --logLevel warn";

/** What a site needs to be built, besides Vite and React. */
export interface SiteContents {
  isTypeScript: boolean;
  hasDocuments: boolean;
  hasFileRoutes: boolean;
}

export function packageJson({ isTypeScript, hasDocuments, hasFileRoutes }: SiteContents): string {
  const manifest = {
    private: true,
    type: "module",
    dependencies: { flamingo: `npm:@semistrict/flamingo-react@${pkg.version}`, ...REACT_VERSIONS },
    devDependencies: { ...(isTypeScript ? TYPE_VERSIONS : {}), ...(hasDocuments ? MDX_VERSIONS : {}), ...(hasFileRoutes ? ROUTES_VERSIONS : {}), ...TOOL_VERSIONS },
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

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
