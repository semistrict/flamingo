import { defaultSiteDir } from "@flamingo/core";
import { findTreeEntry, isFileMode, isTreeMode, parseTreeObject, readCommit, type GitObjectReader } from "@flamingo/core/git";
import {
  DEFAULT_SITE_DIR,
  isIgnoredSiteFile,
  MAX_SITE_BUILD_FILES,
  parseJsonc,
  PROJECT_MANIFEST_FILENAMES,
} from "@flamingo/protocol";
import type { ServedFiles } from "../site-files/answer.ts";
import { readSiteSettings, siteFileEntries } from "./site-serving.ts";

/** The site a commit holds: the files of its site directory, and the `site` settings of its `flamingo.jsonc`. */
export interface CommitSite extends ServedFiles {
  /** The commit's root tree: commits with the same one hold the same site. */
  treeOid: string;
  /** Whether `site.build` makes what the site is to serve, so that these files are not all of it. */
  declaresBuild: boolean;
  /** The site's directory, from the project's root: empty when it is all of the project. */
  dir: string;
}

/** `null` when there is no such commit. */
export async function readCommitSite(objects: GitObjectReader, commitOid: string): Promise<CommitSite | null> {
  const treeOid = (await readCommit(objects, commitOid))?.tree;
  if (!treeOid) return null;
  const config = await readSiteConfig(objects, treeOid);
  const { ignore, app: _, ...settings } = config;
  const patterns = Array.isArray(ignore) ? ignore.filter((pattern) => typeof pattern === "string") : [];
  const dir = await siteDirectory(objects, treeOid, config.dir);
  return {
    treeOid,
    declaresBuild: typeof config.build === "string" && config.build.trim() !== "",
    dir: dir ?? DEFAULT_SITE_DIR,
    files: dir === null ? new Map() : siteFileEntries(await listSiteFiles(objects, treeOid, dir, patterns), { app: false }),
    // Whether a commit's site is an app shows in its files, never in what someone wrote there.
    settings: readSiteSettings(settings),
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

/** `site.dir`, or else what a project has by default, or else the top of the repository if it has a page. */
async function siteDirectory(objects: GitObjectReader, rootOid: string, configured: unknown): Promise<string | null> {
  if (typeof configured === "string") {
    return configured.split("/").filter((part) => part !== "" && part !== ".").join("/");
  }
  const dir = await defaultSiteDir(async (name) => {
    const entry = await findTreeEntry(objects, rootOid, name);
    if (!entry || !isTreeMode(entry.mode)) return null;
    const tree = await objects.readObject(entry.oid);
    return tree ? parseTreeObject(tree.content).map((file) => file.name) : null;
  });
  if (dir !== null) return dir;
  const page = await findTreeEntry(objects, rootOid, "index.html");
  return page && isFileMode(page.mode) ? "" : null;
}

async function listSiteFiles(
  objects: GitObjectReader,
  rootOid: string,
  dir: string,
  ignore: readonly string[],
): Promise<CommitFile[]> {
  const isProjectDir = dir === "";
  const entry = isProjectDir ? null : await findTreeEntry(objects, rootOid, dir);
  const treeOid = isProjectDir ? rootOid : entry && isTreeMode(entry.mode) ? entry.oid : null;
  const files: CommitFile[] = [];
  if (treeOid) await addFiles(objects, treeOid, "", (path) => isIgnoredSiteFile(path, ignore, { isProjectDir }), files);
  return files;
}

interface CommitFile {
  path: string;
  /** The blob's ID. */
  contentId: string;
}

async function addFiles(
  objects: GitObjectReader,
  treeOid: string,
  prefix: string,
  isIgnored: (path: string) => boolean,
  files: CommitFile[],
): Promise<void> {
  const tree = await objects.readObject(treeOid);
  if (tree?.type !== "tree") return;
  for (const { name, mode, oid } of parseTreeObject(tree.content)) {
    const path = `${prefix}${name}`;
    if (isIgnored(path)) continue;
    if (isTreeMode(mode)) {
      await addFiles(objects, oid, `${path}/`, isIgnored, files);
    } else if (isFileMode(mode) && files.length < MAX_SITE_BUILD_FILES) {
      files.push({ path, contentId: oid });
    }
  }
}
