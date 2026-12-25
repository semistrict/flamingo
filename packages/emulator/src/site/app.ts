import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { compileSiteApp, findSiteAppEntry, type CompiledSiteApp } from "@flamingo/core";
import { rememberingCompiler } from "./compiler.ts";
import { listSiteFiles, type SiteDirectory, type SiteListing } from "./files.ts";

/** What the project's manifest says about its app. */
export interface LocalAppOptions {
  /** What the project calls the site's directory (`site.dir`), for errors to name files as people do. */
  dir: string;
  /** `site.spa`. */
  spa: boolean;
}

/** The app of a site directory, compiled from the files as they are now. */
export interface LocalApp {
  result: CompiledSiteApp;
  /** Every file of the site, by its path within it. */
  files: SiteListing["files"];
  /** The text of the modules that were read, by path: what an error can be shown in. */
  sources: ReadonlyMap<string, Uint8Array>;
}

/** Builds a site directory's app when asked for it, and only what has changed since it was last asked for. */
export class LocalAppBuilder {
  readonly #compiler = rememberingCompiler();
  #sources = new Map<string, { version: string; bytes: Uint8Array }>();
  #last: { key: string; app: Promise<LocalApp> } | null = null;

  /** The app, or null when the directory holds none. */
  async build(directory: SiteDirectory, options: LocalAppOptions): Promise<LocalApp | null> {
    const listing = await listSiteFiles(directory);
    if (!findSiteAppEntry(listing.files.keys())) return null;
    const key = JSON.stringify([listing.revision, options]);
    if (this.#last?.key !== key) this.#last = { key, app: this.#compile(directory.siteDir, listing, options) };
    try {
      return await this.#last.app;
    } catch (err) {
      // A file that went away meanwhile, for one: what is there next time is another matter.
      this.#last = null;
      throw err;
    }
  }

  async #compile(siteDir: string, { files }: SiteListing, options: LocalAppOptions): Promise<LocalApp> {
    const before = this.#sources;
    const sources = new Map<string, { version: string; bytes: Uint8Array }>();
    const read = async (path: string) => {
      const { version } = files.get(path)!;
      const known = before.get(path);
      const source = known?.version === version ? known : { version, bytes: new Uint8Array(await readFile(join(siteDir, path))) };
      sources.set(path, source);
      return source.bytes;
    };
    const result = await compileSiteApp({ ...options, paths: new Set(files.keys()), read, compiler: this.#compiler });
    this.#sources = sources;
    return { result, files, sources: new Map([...sources].map(([path, { bytes }]) => [path, bytes])) };
  }
}
