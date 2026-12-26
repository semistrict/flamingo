import type { SiteError } from "@flamingo/protocol";
import { projectPath } from "./paths.ts";

/** The files that make a site an app, by being there. */
const APP_ENTRIES = ["app.jsx", "app.tsx", "app.mdx"];

/** The page around all others, which makes each file in `routes/` a route. Without an entry of its own, a site is then an app all the same. */
const ROOT_ROUTES = ["routes/__root.jsx", "routes/__root.tsx"];

/** What people are told to look for. */
export const APP_ENTRY_NAMES = "app.jsx, app.tsx, app.mdx or routes/__root.jsx";

/** Whether a module is a document in MDX: text, which as the app's entry gets a page put around it. */
export const isDocument = (path: string): boolean => path.endsWith(".mdx");

/** Whether the app's entry is its root route: its router is then made for it. */
export const isRootRoute = (path: string): boolean => ROOT_ROUTES.includes(path);

/** Whether a site's routes come from the names of the files in `routes/`. */
export const hasFileRoutes = (paths: ReadonlySet<string>): boolean => ROOT_ROUTES.some((path) => paths.has(path));

/** The entry of the app among a site's files (paths within the site), or null: the site is no app. */
export function findSiteAppEntry(paths: Iterable<string>): string | null {
  const all = new Set(paths);
  return [...APP_ENTRIES, ...ROOT_ROUTES].find((entry) => all.has(entry)) ?? null;
}

/** What else in the site claims the entry's place. */
export function entryConflicts(paths: ReadonlySet<string>, entry: string, dir: string): SiteError[] {
  const here = projectPath(dir, entry);
  const errors: SiteError[] = [];
  const same = isRootRoute(entry) ? ROOT_ROUTES : APP_ENTRIES;
  const second = same.find((other) => other !== entry && paths.has(other));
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
