import { findTreeEntry, isFileMode, isTreeMode, parseTreeObject, readCommit, type GitObjectReader } from "@flamingo/core/git";
import {
  DEFAULT_SITE_DIR,
  isIgnoredSiteFile,
  MAX_SITE_BUILD_FILES,
  parseJsonc,
  PROJECT_MANIFEST_FILENAMES,
} from "@flamingo/protocol";
import { inferSiteContentType, readSiteSettings, type SiteFileEntry, type SiteServingSettings } from "./site-serving.ts";

/** The site a commit holds: the files of its site directory, and the `site` settings of its `flamingo.jsonc`. */
export interface CommitSite {
  /** The commit's root tree: commits with the same one hold the same site. */
  treeOid: string;
  /** Whether `site.build` makes what the site is to serve, so that these files are not all of it. */
  declaresBuild: boolean;
  files: ReadonlyMap<string, SiteFileEntry>;
  settings: SiteServingSettings;
}

/** `null` when there is no such commit. */
export async function readCommitSite(objects: GitObjectReader, commitOid: string): Promise<CommitSite | null> {
  const treeOid = (await readCommit(objects, commitOid))?.tree;
  if (!treeOid) return null;
  const config = await readSiteConfig(objects, treeOid);
  const ignore = Array.isArray(config.ignore) ? config.ignore.filter((pattern) => typeof pattern === "string") : [];
  return {
    treeOid,
    declaresBuild: typeof config.build === "string" && config.build.trim() !== "",
    files: await readSiteDirectory(objects, treeOid, config.dir, ignore),
    settings: readSiteSettings(config),
  };
}

/** `site` in the commit's `flamingo.jsonc`; a push with a malformed one was refused. */
async function readSiteConfig(objects: GitObjectReader, treeOid: string): Promise<Record<string, unknown>> {
  for (const filename of PROJECT_MANIFEST_FILENAMES) {
    const entry = await findTreeEntry(objects, treeOid, filename);
    if (!entry || !isFileMode(entry.mode)) continue;
    const blob = await objects.readObject(entry.oid);
    try {
      const site = parseJsonc<{ site?: unknown } | null>(new TextDecoder().decode(blob?.content), filename)?.site;
      return site && typeof site === "object" ? (site as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return {};
}

async function readSiteDirectory(
  objects: GitObjectReader,
  rootOid: string,
  configuredDir: unknown,
  ignore: readonly string[],
): Promise<Map<string, SiteFileEntry>> {
  const files = new Map<string, SiteFileEntry>();
  const dir =
    typeof configuredDir === "string"
      ? configuredDir.split("/").filter((part) => part !== "" && part !== ".").join("/")
      : await defaultSiteDir(objects, rootOid);
  if (dir === null) return files;
  const isProjectDir = dir === "";
  const entry = isProjectDir ? null : await findTreeEntry(objects, rootOid, dir);
  const treeOid = isProjectDir ? rootOid : entry && isTreeMode(entry.mode) ? entry.oid : null;
  if (treeOid) await addFiles(objects, treeOid, "", (path) => isIgnoredSiteFile(path, ignore, { isProjectDir }), files);
  return files;
}

/** `site`, or else the top of the repository if it has a page. */
async function defaultSiteDir(objects: GitObjectReader, rootOid: string): Promise<string | null> {
  const siteDir = await findTreeEntry(objects, rootOid, DEFAULT_SITE_DIR);
  if (siteDir && isTreeMode(siteDir.mode)) return DEFAULT_SITE_DIR;
  const page = await findTreeEntry(objects, rootOid, "index.html");
  return page && isFileMode(page.mode) ? "" : null;
}

async function addFiles(
  objects: GitObjectReader,
  treeOid: string,
  prefix: string,
  isIgnored: (path: string) => boolean,
  files: Map<string, SiteFileEntry>,
): Promise<void> {
  const tree = await objects.readObject(treeOid);
  if (tree?.type !== "tree") return;
  for (const { name, mode, oid } of parseTreeObject(tree.content)) {
    const path = `${prefix}${name}`;
    if (isIgnored(path)) continue;
    if (isTreeMode(mode)) {
      await addFiles(objects, oid, `${path}/`, isIgnored, files);
    } else if (isFileMode(mode) && files.size < MAX_SITE_BUILD_FILES) {
      files.set(`/${path}`, { contentId: oid, contentType: inferSiteContentType(`/${path}`) });
    }
  }
}
