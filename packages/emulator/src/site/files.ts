import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isIgnoredSiteFile } from "@flamingo/protocol";
import { onceQuiet, type Look } from "./once-quiet.ts";

/** A project's site directory, and what of it is no part of the site. */
export interface SiteDirectory {
  siteDir: string;
  /** The project's own directory, whose configuration is left out when the site is all of it. */
  projectDir?: string;
  /** `site.ignore` in `flamingo.jsonc`. */
  ignore: readonly string[];
}

export interface SiteFileStat {
  /** Changes when the file's content does. */
  version: string;
}

/** The files of a site directory at one moment. */
export interface SiteListing {
  /** By path within the site, with forward slashes: every file but those the site leaves out. */
  files: ReadonlyMap<string, SiteFileStat>;
  /** The directories they are in, the site's own first, as absolute paths. */
  directories: readonly string[];
  /** Changes when any of the files does, or which there are. */
  revision: string;
}

/** The site's files, as they are when none of them is being written. */
export function listSiteFiles(directory: SiteDirectory): Promise<SiteListing> {
  return onceQuiet(() => look(directory));
}

async function look({ siteDir, projectDir, ignore }: SiteDirectory): Promise<Look<SiteListing>> {
  const root = resolve(siteDir);
  const isProjectDir = projectDir !== undefined && resolve(projectDir) === root;
  const files = new Map<string, SiteFileStat>();
  const directories: string[] = [];
  let changedAt = 0;

  const visit = async (parent: string): Promise<void> => {
    const directory = join(root, parent);
    // What vanishes while this looks changed its directory, so there is another look.
    const [stat, entries] = await Promise.all([
      lstat(directory).catch(() => null),
      readdir(directory, { withFileTypes: true }).catch(() => []),
    ]);
    if (!stat) return;
    changedAt = Math.max(changedAt, stat.ctimeMs);
    directories.push(directory);
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = parent ? `${parent}/${entry.name}` : entry.name;
      if (isIgnoredSiteFile(path, ignore, { isProjectDir })) continue;
      if (entry.isDirectory()) {
        await visit(path);
      } else if (entry.isFile()) {
        const file = await lstat(join(root, path)).catch(() => null);
        if (!file) continue;
        changedAt = Math.max(changedAt, file.ctimeMs);
        files.set(path, { version: `${file.mtimeMs}-${file.size}` });
      }
    }
  };
  await visit("");

  const revision = createHash("sha256")
    .update(JSON.stringify([...files].map(([path, { version }]) => [path, version])))
    .digest("hex");
  return { found: { files, directories, revision }, changedAt };
}
