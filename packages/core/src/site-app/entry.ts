import { DEFAULT_PAGES_DIR, DEFAULT_SITE_DIR, type SiteError } from "@flamingo/protocol";
import { projectPath } from "./paths.ts";

/**
 * The files that make a site an app by being at the top of its directory. With its first page, or one that
 * is around all others, each file of the directory is a page at the address its name says.
 */
const FIRST_PAGES = ["index.tsx", "index.jsx"];
const ROOT_ROUTES = ["__root.tsx", "__root.jsx"];

/** Or the whole app in one file. */
const APP_ENTRIES = ["app.jsx", "app.tsx", "app.mdx"];

/** What people are told to look for. */
export const APP_ENTRY_NAMES = "index.tsx, index.jsx, app.tsx, app.jsx or app.mdx";

/** Whether a module is a document in MDX: text, which as the app's entry gets a page put around it. */
export const isDocument = (path: string): boolean => path.endsWith(".mdx");

/** Whether the app with this entry has the site's files for its pages: its router is then made for it. */
export const isSiteOfPages = (entry: string): boolean => ROOT_ROUTES.includes(entry) || FIRST_PAGES.includes(entry);

/** The entry of the app among a site's files (paths within the site), or null: the site is no app. */
export function findSiteAppEntry(paths: Iterable<string>): string | null {
  const all = new Set(paths);
  // Beside a page of plain HTML at '/', or an app that has its own idea of what is there, it is a module like others.
  const firstPages = all.has("index.html") ? [] : FIRST_PAGES;
  return [...ROOT_ROUTES, ...APP_ENTRIES, ...firstPages].find((entry) => all.has(entry)) ?? null;
}

/**
 * The directory of a project's site when its `flamingo.jsonc` names none: `site/`, or else `pages/` if
 * an app is in it, or null. `namesIn` lists a directory at the top of the project, null when there is none.
 */
export async function defaultSiteDir(namesIn: (dir: string) => Promise<Iterable<string> | null>): Promise<string | null> {
  const [site, pages] = await Promise.all([namesIn(DEFAULT_SITE_DIR), namesIn(DEFAULT_PAGES_DIR)]);
  if (site) return DEFAULT_SITE_DIR;
  // Other projects have pages/ for something else, and their site at the top.
  return pages && findSiteAppEntry(pages) ? DEFAULT_PAGES_DIR : null;
}

/** What else in the site claims the entry's place. */
export function entryConflicts(paths: ReadonlySet<string>, entry: string, dir: string): SiteError[] {
  const here = projectPath(dir, entry);
  const errors: SiteError[] = [];
  if (dir === "" && isSiteOfPages(entry)) {
    errors.push({
      path: here,
      message: `${here} makes each file beside it a page, and in the project's own directory not all are.`,
      hint: `Move the pages to ${DEFAULT_PAGES_DIR}/, where Flamingo finds them without 'site.dir' in flamingo.jsonc.`,
    });
  }
  const second = [...ROOT_ROUTES, ...APP_ENTRIES].find((other) => other !== entry && paths.has(other));
  if (second) {
    errors.push({
      path: here,
      message: `This site has both ${here} and ${projectPath(dir, second)}, and only one of them can be the app.`,
      hint: "Delete the one you do not use.",
    });
  }
  if (paths.has("index.html")) {
    const html = projectPath(dir, "index.html");
    errors.push({
      path: html,
      message: `This site has both ${html} and ${here}, and only one of them can answer '/'.`,
      hint: `Delete ${html}: an app needs no HTML of its own. To keep the page beside the app, rename it, for example to ${projectPath(dir, "about.html")}, and link to it as '/about.html'.`,
    });
  }
  return errors;
}
