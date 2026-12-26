import { readdir, readFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { isDocument, isSiteOfPages } from "@flamingo/core";
import { importableFiles } from "../files.ts";
import { indexHtml, mainModule, routesApp, ROUTE_TREE, STYLESHEET, TAILWIND } from "./modules.ts";
import { packageJson } from "./packages.ts";
import { EDITOR_TSCONFIG, newTsconfig, standaloneTsconfig } from "./tsconfig.ts";
import { viteConfig } from "./vite-config.ts";

/** A site written in React, in the directory of its project. */
export interface ReactSite {
  /** The project's directory. */
  projectDir: string;
  /** The site's in it, with forward slashes; empty when it is the project's own. */
  siteDir: string;
  /** Every file of the site, by its path within it. */
  paths: ReadonlySet<string>;
  /** Which of them the app starts at. */
  entry: string;
  /** What its page is called until the app says. */
  title: string;
}

/** The project around a site, as far as it is not there yet. */
export interface SiteProject {
  /** The files that make it a project of Vite, by their paths in it. Only `tsconfig.json` may replace one it has. */
  files: Record<string, string>;
  /** Every file of the project that the app can import. */
  importable: ReadonlySet<string>;
  /** The module whose default export is the app. */
  app: string;
  /** The file that the names of the pages are written to as routes, once it is built; null for an app in one file. */
  routeTree: string | null;
  /** Where its own build writes the site to. */
  outDir: string;
  /** Whether its types are checked. */
  isTypeScript: boolean;
}

/**
 * The project that builds `site`. There is one definition: `flamingo eject` writes these files into
 * the project, and every other build into a temporary copy of it. So ejecting changes nothing about a site.
 */
export async function projectOf({ projectDir, siteDir, paths, entry, title }: ReactSite): Promise<SiteProject> {
  const atTop = await readdir(projectDir);
  const importable = await importableFiles(projectDir, { dir: siteDir, paths });
  const ownTsconfig = atTop.includes("tsconfig.json") ? await readFile(join(projectDir, "tsconfig.json"), "utf8") : null;
  const hasPages = isSiteOfPages(entry);
  const contents = {
    hasPages,
    hasDocuments: [...importable].some(isDocument),
    isTypeScript: [...importable].some((path) => /\.tsx?$/.test(path) && !path.endsWith(".d.ts")) || (ownTsconfig?.includes(EDITOR_TSCONFIG) ?? false),
  };
  const outDir = freeName("dist", atTop);

  const extension = contents.isTypeScript ? ".tsx" : ".jsx";
  const nameFor = (name: string, among: readonly string[]) => `${freeName(name, among.map((path) => basename(path, extname(path))))}${extension}`;
  const inSite = (path: string) => (siteDir === "" ? path : `${siteDir}/${path}`);
  // Where each file is a page, what starts them is beside them.
  const app = hasPages ? nameFor("app", atTop) : inSite(entry);
  const main = hasPages ? nameFor("main", atTop) : inSite(nameFor("main", [...paths]));

  const files: Record<string, string> = {
    "package.json": packageJson(contents),
    "vite.config.js": viteConfig({ siteDir, outDir, ...contents }),
    [inSite("index.html")]: indexHtml({ title, main, siteDir }),
    [main]: mainModule(`./${hasPages ? app : entry}`),
  };
  if (hasPages) {
    files[app] = routesApp(contents);
    if (!atTop.includes(STYLESHEET)) files[STYLESHEET] = TAILWIND;
  }
  if (contents.isTypeScript) {
    const checked = { site: [...(hasPages ? [app] : []), main, siteDir || "."], outDir };
    const tsconfig = ownTsconfig === null ? newTsconfig(checked) : standaloneTsconfig(ownTsconfig, checked);
    if (tsconfig !== null) files["tsconfig.json"] = tsconfig;
  }
  return { files, importable, app, routeTree: hasPages ? ROUTE_TREE : null, outDir, isTypeScript: contents.isTypeScript };
}

/** `name`, or with a number after it when that is taken. */
function freeName(name: string, taken: readonly string[]): string {
  const isTaken = (candidate: string) => taken.some((other) => other.toLowerCase() === candidate);
  let candidate = name;
  for (let number = 2; isTaken(candidate); number++) candidate = `${name}-${number}`;
  return candidate;
}
