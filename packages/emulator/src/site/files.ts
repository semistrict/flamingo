import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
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
  /** The directories they are in, the site's own first, as absolute paths, and those of the files beside it. */
  directories: readonly string[];
  /** Changes when any of the files does, or which there are. */
  revision: string;
  /** The same of the files beside the site. */
  besideRevision: string;
}

/** The site's files, and those `beside` it that its app uses (absolute paths), as they are when none of them is being written. */
export function listSiteFiles(directory: SiteDirectory, beside: Iterable<string> = []): Promise<SiteListing> {
  return onceQuiet(() => look(directory, [...beside]));
}

async function look({ siteDir, projectDir, ignore }: SiteDirectory, beside: readonly string[]): Promise<Look<SiteListing>> {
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
        files.set(path, { version: versionOf(file) });
      }
    }
  };
  await visit("");

  const versions = await Promise.all(
    beside.map(async (path) => {
      const directory = dirname(path);
      const [file, parent] = await Promise.all([lstat(path).catch(() => null), lstat(directory).catch(() => null)]);
      changedAt = Math.max(changedAt, file?.ctimeMs ?? 0, parent?.ctimeMs ?? 0);
      if (parent) directories.push(directory);
      // One that is not there may come by a name with an extension.
      return [path, file ? versionOf(file) : await readdir(directory).catch(() => null)];
    }),
  );
  return {
    found: {
      files,
      directories: [...new Set(directories)],
      revision: hashOf([...files].map(([path, { version }]) => [path, version])),
      besideRevision: hashOf(versions),
    },
    changedAt,
  };
}

const versionOf = ({ mtimeMs, size }: { mtimeMs: number; size: number }) => `${mtimeMs}-${size}`;

const hashOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
