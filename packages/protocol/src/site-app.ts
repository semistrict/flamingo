/**
 * An app site: a site written in the React that is built into Flamingo. It is built before it is
 * pushed (`@flamingo/site-build`), without React and `flamingo/*`, which its pages get from
 * Flamingo. Their HTML is written when they are served, from what {@link SiteAppDescriptor} says.
 *
 * Paths here are within the site and have no leading slash (`assets/app.js`), except
 * {@link SiteError.path}, which people read.
 */

/** What serving a built app's pages needs to know about it. */
export interface SiteAppDescriptor {
  /** The module whose default export is the app's component. */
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

/** Something that keeps a site from being built. */
export interface SiteError {
  /** The file at fault, from the project's root (`pages/index.tsx`). */
  path: string;
  /** Where in the file, from 1. A column counts characters. Absent when the whole file is at fault. */
  line?: number;
  column?: number;
  /** What is wrong, in one sentence or two. */
  message: string;
  /** What to do about it, where the message does not say. */
  hint?: string;
}

/** `error` on one line: `pages/index.tsx:2:23: message hint`. */
export function formatSiteError({ path, line, column, message, hint }: SiteError): string {
  const place = line === undefined ? path : `${path}:${line}:${column ?? 1}`;
  return `${place}: ${message}${hint ? ` ${hint}` : ""}`;
}
