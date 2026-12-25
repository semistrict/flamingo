/** Serves the gallery as Flamingo serves a site: in a sandboxed frame without network, with the import map. */
import { build, type Plugin } from "esbuild";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, join, resolve } from "node:path";
import { SANDBOX_RESOURCE_HEADERS, sandboxCsp } from "../../../apps/cloudflare/src/sites/security.ts";
import { moduleOptions } from "../scripts/build/esbuild-options.ts";
import { compiledModules, kitPlugins } from "../scripts/build/kit.ts";
import { entryOutput, type RuntimeManifest } from "../scripts/build/manifest.ts";
import { appearanceOf, themeMarkup, THEMES, type ThemeName } from "./themes.ts";

const PACKAGE = resolve(import.meta.dirname, "..");
const DIST = join(PACKAGE, "dist-react");
const BUILT = join(PACKAGE, "node_modules/.gallery");
const UI_CSS = join(PACKAGE, "../../apps/cloudflare/src/browser/ui-kit.css");

const HEADERS = { ...SANDBOX_RESOURCE_HEADERS, "Content-Security-Policy": sandboxCsp() };

/** What has a page of its own: 3D, as drawing it without a graphics card slows every other check, and the sidebar, which is around a whole page. */
export type GalleryPage = "" | "3d" | "sidebar";
const pageOf = (name: string): GalleryPage => (name === "3d" || name === "sidebar" ? name : "");

export async function startGallery(port = 0): Promise<{ url(theme: ThemeName, page?: GalleryPage): string; close(): void }> {
  const { production } = JSON.parse(readFileSync(join(DIST, "manifest.json"), "utf8")) as RuntimeManifest;
  rmSync(BUILT, { recursive: true, force: true });
  const [app, css] = await Promise.all([
    build({ ...moduleOptions("production", BUILT), absWorkingDir: PACKAGE, entryPoints: { gallery: "gallery/entry.tsx" }, plugins: [builtIcons(production.icons.dir), compiledModules(join(PACKAGE, "src")), compiledModules(join(PACKAGE, "gallery")), ...kitPlugins(mermaidFile())] }),
    build({ entryPoints: [UI_CSS], bundle: true, write: false, logLevel: "warning" }),
  ]);
  const entry = entryOutput(app.metafile, "gallery");
  const importMap = JSON.stringify({ imports: Object.fromEntries(Object.entries(production.imports).map(([name, file]) => [name, `/files/${file}`])) });

  const frame = (theme: ThemeName, page: string) => `<!doctype html>
<html lang="en" data-page="${page}" data-flamingo-appearance="${appearanceOf(theme)}">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${themeMarkup(theme)}
<link rel="stylesheet" href="/ui.css">
<script type="importmap">${importMap}</script>
</head>
<body><div id="root"></div><script type="module" src="/files/${entry}"></script></body>
</html>`;
  const shell = (theme: ThemeName, page: GalleryPage) => `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>Gallery</title><style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}</style>
<iframe sandbox="allow-scripts allow-forms allow-modals" src="/sandbox/${theme}/${page}"></iframe>`;

  const server = createServer(({ url = "/" }, response) => {
    const { pathname } = new URL(url, "http://gallery");
    const send = (type: string, body: string | Uint8Array) => response.writeHead(200, { ...HEADERS, "Content-Type": type }).end(body);
    const [, kind, name = "", page = ""] = pathname.split("/");
    if (pathname === "/ui.css") return send("text/css", css.outputFiles[0]!.contents);
    if (kind === "sandbox" && name in THEMES) return send("text/html", frame(name as ThemeName, pageOf(page)));
    if (kind === "" || (kind && kind in THEMES)) return response.writeHead(200, { "Content-Type": "text/html" }).end(shell((kind || "light") as ThemeName, pageOf(name)));
    if (kind === "files") {
      for (const dir of [BUILT, DIST]) {
        try {
          return send("text/javascript", readFileSync(join(dir, basename(name))));
        } catch {
          // In the other one, or in neither.
        }
      }
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  const { port: actual } = server.address() as AddressInfo;
  return { url: (theme, page = "") => `http://127.0.0.1:${actual}/${theme}/${page}`, close: () => server.close() };
}

/** Icons as they were built: those of the page are bundled into it. */
function builtIcons(dir: string): Plugin {
  return {
    name: "built-icons",
    setup(build) {
      build.onResolve({ filter: /^flamingo\/icons\// }, ({ path }) => ({ path: join(DIST, dir, `${basename(path)}.js`) }));
    },
  };
}

const mermaidFile = () => readdirSync(DIST).find((file) => file.startsWith("mermaid-"))!;
