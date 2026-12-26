import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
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
