import type { SiteAppDescriptor } from "@flamingo/protocol";
import type { ReactRuntime } from "../react-runtime.ts";
import { escapeHtml, jsonForScript } from "./shared.ts";

export interface AppDocumentInput {
  descriptor: SiteAppDescriptor;
  runtime: ReactRuntime;
  /** Where the site's files are: `/sandbox/<token>`. Absolute, so that nested routes find them too. */
  base: string;
  /** Shown until the app renders a `<title>` of its own. */
  title: string;
  /** Flamingo's stylesheet, which the app's own come after. */
  uiCss: string;
}

/**
 * The HTML of an app's page. The app has none: it is written here for each request, so that it
 * always names the files of the running Flamingo.
 *
 * What the page needs to start is asked for at once, however deep its imports go. The import map
 * comes first, as a browser may ignore one that comes after a module.
 */
export function renderAppDocument({ descriptor, runtime, base, title, uiCss }: AppDocumentInput): string {
  const siteFile = (path: string) => `${base}/${siteFilePath(path)}`;
  const preloads = [...runtime.preload, ...descriptor.modules.map(siteFile)];
  const styles = [uiCss, ...descriptor.styles.map(siteFile)];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escapeHtml(title)}</title>
<script type="importmap">${jsonForScript({ imports: runtime.imports })}</script>
${preloads.map((url) => `<link rel="modulepreload" href="${escapeHtml(url)}">`).join("\n")}
${styles.map((url) => `<link rel="stylesheet" href="${escapeHtml(url)}">`).join("\n")}
</head>
<body>
<script type="module">
import { mount } from "flamingo/react";
import App from ${jsonForScript(siteFile(descriptor.entry))};
${START[isDocument(descriptor.entry) ? "document" : "app"]}
</script>
</body>
</html>
`;
}

/** An app is the whole page; a document (`app.mdx`) is text that the page is put around. */
const START = {
  app: "mount(App);",
  document: 'import { documentPage } from "flamingo/mdx";\nmount(documentPage(App));',
};

const isDocument = (entry: string) => entry.endsWith(".mdx");

/**
 * The file at `path` as a URL's path, written exactly as a browser writes the URL of a module that
 * another one imports (`browser_specifier` in the compiler): a module under two URLs loads twice.
 */
function siteFilePath(path: string): string {
  const specifier = path.replace(/[%?#\\\s]/g, encodeURIComponent);
  return new URL(`http://site.invalid/${specifier}`).pathname.slice(1);
}
