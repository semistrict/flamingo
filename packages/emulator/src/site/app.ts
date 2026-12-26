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

/** When files are saved during every build, what this many of them make has to do. */
const MAX_BUILDS = 5;

interface Build {
  /** What it was made from. */
  key: string;
  app: Promise<LocalApp>;
  /** Whether the files were the same when it was done. A build reads them for a while, and one may be half-saved then. */
  isWhole: Promise<boolean>;
}

/** Builds a site directory's app when asked for it, and anything has changed since it was last asked for. */
export class LocalAppBuilder {
  #last: Build | null = null;

  /** The app, or null when the directory holds none. */
  async build(directory: SiteDirectory, options: LocalAppOptions): Promise<LocalApp | null> {
    for (let builds = 1; ; builds++) {
      const listing = await listSiteFiles(directory);
      if (!findSiteAppEntry(listing.files.keys())) return null;
      const build = this.#buildOf(directory, listing, options);
      try {
        const app = await build.app;
        if ((await build.isWhole) || builds === MAX_BUILDS) return app;
      } catch (err) {
        // A file that went away meanwhile, for one: what is there next time is another matter.
        this.#forget(build);
        throw err;
      }
      this.#forget(build);
    }
  }

  /** The last build, if it is of these files, or a new one. */
  #buildOf(directory: SiteDirectory, listing: SiteListing, options: LocalAppOptions): Build {
    const key = JSON.stringify([listing.revision, options]);
    if (this.#last?.key === key) return this.#last;
    const app = buildLocalApp(directory, listing, options);
    const isWhole = app.then(
      async () => (await listSiteFiles(directory)).revision === listing.revision,
      () => false,
    );
    return (this.#last = { key, app, isWhole });
  }

  #forget(build: Build): void {
    if (this.#last === build) this.#last = null;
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
