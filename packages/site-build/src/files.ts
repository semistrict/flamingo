import { constants } from "node:fs";
import { copyFile, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { projectPath } from "@flamingo/core";
import {
  FlamingoError,
  isIgnoredSiteFile,
  MAX_SITE_BUILD_FILE_BYTES,
} from "@flamingo/protocol";

/** A file of a site directory. */
export interface SiteFile {
  /** Path within the site directory, with forward slashes. */
  path: string;
  bytes: Uint8Array<ArrayBuffer>;
}

/**
 * Every file of a project that its site's app can import: those of the site (`paths`, within it), and
 * whatever is beside it, without the project's settings and its bindings, which are not for browsers.
 */
export async function importableFiles(projectDir: string, site: { dir: string; paths: ReadonlySet<string> }): Promise<Set<string>> {
  const files = new Set([...site.paths].map((path) => projectPath(site.dir, path)));
  if (site.dir === "") return files;

  const walk = async (parent: string): Promise<void> => {
    for (const entry of await readdir(join(projectDir, parent), { withFileTypes: true })) {
      const path = projectPath(parent, entry.name);
      if (path === site.dir || isIgnoredSiteFile(path, [], { isProjectDir: true })) continue;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.add(path);
    }
  };
  await walk("");
  return files;
}

/** The project's stored bindings, whose types its pages can import. */
export async function bindingFiles(projectDir: string): Promise<string[]> {
  const files = await readdir(join(projectDir, "bindings"), { recursive: true, withFileTypes: true }).catch(() => []);
  return files.filter((file) => file.isFile()).map((file) => relative(projectDir, join(file.parentPath, file.name)));
}

/** Copies `files` of a project, by their paths in it, to another directory. */
export async function copyProject({ from, to, files }: { from: string; to: string; files: Iterable<string> }): Promise<void> {
  const paths = [...files];
  await Promise.all([...new Set(paths.map(dirname))].map((dir) => mkdir(join(to, dir), { recursive: true })));
  await Promise.all(
    paths.map(async (path) => {
      try {
        // What is too large for a site, such as recordings kept beside it, no page can load.
        if ((await stat(join(from, path))).size > MAX_SITE_BUILD_FILE_BYTES) return;
        // Where the file system can, both share the bytes until one is changed.
        await copyFile(join(from, path), join(to, path), constants.COPYFILE_FICLONE);
      } catch (err) {
        // It has gone away since they were listed.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }),
  );
}

/** Read the files a project's site directory serves: all but those `isIgnoredSiteFile` leaves out. */
export async function collectSiteFiles({ dir, siteDir, ignore = [] }: {
  /** The project's own directory. */
  dir: string;
  siteDir: string;
  /** `site.ignore` in `flamingo.jsonc`. */
  ignore?: readonly string[];
}): Promise<SiteFile[]> {
  const files: SiteFile[] = [];
  const isProjectDir = relative(dir, siteDir) === "";

  const walk = async (parent: string): Promise<void> => {
    const entries = await readdir(join(siteDir, parent), { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = parent ? `${parent}/${entry.name}` : entry.name;
      if (isIgnoredSiteFile(path, ignore, { isProjectDir })) continue;
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.isFile()) {
        const absPath = join(siteDir, path);
        const { size } = await stat(absPath);
        if (size > MAX_SITE_BUILD_FILE_BYTES) throw siteFileTooLarge(path, size);
        files.push({ path, bytes: new Uint8Array(await readFile(absPath)) });
      }
    }
  };

  await walk("");
  return files;
}

function siteFileTooLarge(path: string, sizeBytes: number): FlamingoError {
  const mib = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return new FlamingoError(
    "INVALID_QUERY",
    `Site file '${path}' is ${mib(sizeBytes)}, and a file of a site may have ${mib(MAX_SITE_BUILD_FILE_BYTES)} at most.`,
    {
      details: { path, sizeBytes, maxFileBytes: MAX_SITE_BUILD_FILE_BYTES },
      hint: "Upload large media and binaries with `npx @semistrict/flamingo assets put` (or `assets_write` / `Asset.fromFile()`), attach `{ \"$asset\": \"ast_...\" }` to a record, and render the expanded `url` in `<video>`, `<audio>`, or `<img>`.",
    },
  );
}
