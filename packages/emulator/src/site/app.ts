import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findSiteAppEntry } from "@flamingo/core";
import { buildSiteApp, buildTools, type SiteAppBuild } from "@flamingo/site-build";
import { listSiteFiles, type SiteDirectory, type SiteListing } from "./files.ts";

/** What an editor has of a project's app, which Git ignores: the CLI makes it, and only where someone works on the site. */
const EDITOR_DIR = ".flamingo";
/** Where in there it reads the types of the routes from. */
const ROUTE_TREE_DIR = "site";

/** What the project's manifest says about its app. */
export interface LocalAppOptions {
  /** The project's directory, and the site's in it (`site.dir`). */
  projectDir: string;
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
  #beside: ReadonlySet<string> = new Set();

  /** The files outside the site that the app used when it was last built. */
  get beside(): ReadonlySet<string> {
    return this.#beside;
  }

  /** The app, or null when the directory holds none. */
  async build(directory: SiteDirectory, options: LocalAppOptions): Promise<LocalApp | null> {
    for (let builds = 1; ; builds++) {
      const listing = await listSiteFiles(directory, this.#beside);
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
    const key = keyOf(listing, options);
    if (this.#last?.key === key) return this.#last;
    const before = this.#beside;
    const app = buildLocalApp(directory, listing, options);
    const build: Build = {
      key,
      app,
      isWhole: app.then(
        async ({ result }) => {
          this.#beside = result.beside;
          const now = await listSiteFiles(directory, result.beside);
          build.key = keyOf(now, options);
          // Only of files it used before is it known how they were.
          return now.revision === listing.revision && (now.besideRevision === listing.besideRevision || !isSameSet(before, result.beside));
        },
        () => false,
      ),
    };
    return (this.#last = build);
  }

  #forget(build: Build): void {
    if (this.#last === build) this.#last = null;
  }
}

const keyOf = ({ revision, besideRevision }: SiteListing, options: LocalAppOptions) => JSON.stringify([revision, besideRevision, options]);

const isSameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((value) => b.has(value));

async function buildLocalApp({ projectDir }: SiteDirectory, { files }: SiteListing, options: LocalAppOptions): Promise<LocalApp> {
  const result = await buildSiteApp({ ...options, paths: new Set(files.keys()), tools: await buildTools() });
  if (projectDir && result.routeTree !== null) await showRoutesToEditor(projectDir, result.routeTree);
  return { result, files };
}

/** The routes of the pages, which import them from the top of the project, for editors to read their types. */
async function showRoutesToEditor(projectDir: string, routeTree: string): Promise<void> {
  const editorDir = join(projectDir, EDITOR_DIR);
  if (!existsSync(editorDir)) return;
  const dir = join(editorDir, ROUTE_TREE_DIR);
  const file = join(dir, "routeTree.gen.ts");
  const text = routeTree.replaceAll("'./", "'../../");
  // An editor reads it again whenever it is written.
  if ((await readFile(file, "utf8").catch(() => null)) === text) return;
  await mkdir(dir, { recursive: true });
  await writeFile(file, text);
}
