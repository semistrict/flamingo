/**
 * An app site: a site whose directory holds `app.jsx` or `app.tsx`, written in the React that is
 * built into Flamingo. Its files are compiled one by one and never bundled, and the HTML of its
 * pages is written when they are served, from what {@link SiteAppDescriptor} says.
 *
 * Paths here are within the site and have no leading slash (`parts/row.jsx`), except
 * {@link SiteError.path}, which people read.
 */

/** What serving a compiled app's pages needs to know about it. */
export interface SiteAppDescriptor {
  /** The module whose default export is the app's component: `app.jsx` or `app.tsx`. */
  entry: string;
  /** Every module that loads with the page, the entry first: what its HTML preloads. */
  modules: string[];
  /** Every stylesheet the app imports, in the order its HTML links them. */
  styles: string[];
  /**
   * What the app imports of Flamingo besides `flamingo/react`, by specifier (`flamingo/charts`,
   * `flamingo/icons/rocket`): a page has only these. Absent when there is nothing.
   */
  packages?: SiteAppPackages;
}

export interface SiteAppPackages {
  /** Imported by modules that load with the page, which preloads these too. */
  page: string[];
  /** Imported only by modules that load later. */
  later: string[];
}

/** One import of a site's module, as listed once types are erased. */
export interface ModuleImport {
  /** The specifier as written (`./row`, `react`). */
  specifier: string;
  /**
   * `static` and `dynamic` (`import()`) name modules. `css` is a stylesheet the page links, and
   * `asset` any other file, imported as its URL.
   */
  kind: "static" | "dynamic" | "css" | "asset";
  /** The site's file it names, or null: a package, a file that is not there, or one outside the site. */
  resolved: string | null;
  /** Where the specifier starts, from 1. A column counts characters. */
  line: number;
  column: number;
}

/** Something that keeps a site from being built. */
export interface SiteError {
  /** The file at fault, from the project's root (`site/app.jsx`). */
  path: string;
  /** Where in the file, from 1. A column counts characters. Absent when the whole file is at fault. */
  line?: number;
  column?: number;
  /** What is wrong, in one sentence or two. */
  message: string;
  /** What to do about it, where the message does not say. */
  hint?: string;
}

/** `error` on one line: `site/app.jsx:2:23: message hint`. */
export function formatSiteError({ path, line, column, message, hint }: SiteError): string {
  const place = line === undefined ? path : `${path}:${line}:${column ?? 1}`;
  return `${place}: ${message}${hint ? ` ${hint}` : ""}`;
}

/** A module to compile: its path within the site, and its text. */
export interface SiteSource {
  path: string;
  source: string;
}

/** A module of the site, compiled. */
export interface CompiledSiteModule {
  path: string;
  /** The JavaScript to serve at `path`. A `.js` or `.mjs` file is served as it is written. */
  js: string;
  /** Its imports, in the order they are written. */
  imports: ModuleImport[];
  hasDefaultExport: boolean;
}

/** What `compileSite` answers: every module that compiled, and what is wrong with the others. */
export interface CompiledSite {
  modules: CompiledSiteModule[];
  /** `path` is within the site. */
  errors: { path: string; line: number; column: number; message: string }[];
}
