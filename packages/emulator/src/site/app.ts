import { existsSync } from "node:fs";
import { join } from "node:path";
import { findSiteAppEntry } from "@flamingo/core";
import { buildSiteApp, buildTools, type SiteAppBuild } from "@flamingo/site-build";
import { listSiteFiles, type SiteDirectory, type SiteListing } from "./files.ts";

/** What an editor has of a project's app, which Git ignores: the CLI makes it, and only where someone works on the site. */
const EDITOR_DIR = ".flamingo";
/** Where in there it reads the types of the routes from. */
const ROUTE_TREE = "site/routeTree.gen.ts";

/** What the project's manifest says about its app. */
export interface LocalAppOptions {
  /** What the project calls the site's directory (`site.dir`), for errors to name files as people do. */
  dir: string;
  /** `site.spa`. */
  spa: boolean;
}

/** The app of a site directory, built from the files as they are now. */
export interface LocalApp {
  result: SiteAppBuild;
  /** Every file of the site, by its path within it. */
  files: SiteListing["files"];
}

/** Builds a site directory's app when asked for it, and anything has changed since it was last asked for. */
export class LocalAppBuilder {
  #last: { key: string; app: Promise<LocalApp> } | null = null;

  /** The app, or null when the directory holds none. */
  async build(directory: SiteDirectory, options: LocalAppOptions): Promise<LocalApp | null> {
    const listing = await listSiteFiles(directory);
    if (!findSiteAppEntry(listing.files.keys())) return null;
    const key = JSON.stringify([listing.revision, options]);
    if (this.#last?.key !== key) this.#last = { key, app: buildLocalApp(directory, listing, options) };
    try {
      return await this.#last.app;
    } catch (err) {
      // A file that went away meanwhile, for one: what is there next time is another matter.
      this.#last = null;
      throw err;
    }
  }
}

async function buildLocalApp({ siteDir, projectDir }: SiteDirectory, { files }: SiteListing, options: LocalAppOptions): Promise<LocalApp> {
  const editorDir = projectDir && join(projectDir, EDITOR_DIR);
  const result = await buildSiteApp({
    ...options,
    siteDir,
    paths: new Set(files.keys()),
    tools: await buildTools(),
    routeTree: editorDir && existsSync(editorDir) ? join(editorDir, ROUTE_TREE) : undefined,
  });
  return { result, files };
}
