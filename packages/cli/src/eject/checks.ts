import { basename, join, relative, sep } from "node:path";
import { APP_ENTRY_NAMES, entryConflicts, findSiteAppEntry } from "@flamingo/core";
import { DEFAULT_PAGES_DIR, FlamingoError, isIgnoredSiteFile, PROJECT_MANIFEST_FILENAME, type SiteProjectManifest } from "@flamingo/protocol";
import { listSiteErrors, siteDirOf } from "@flamingo/site-build";
import { uncommittedFiles } from "../deploy/source.ts";
import { runGit } from "../git/run-git.ts";
import { readProjectManifestOnly } from "../project/build.ts";
import { fileExists, filesIn } from "../project/load.ts";

/** A project in built-in React, which can be ejected. */
export interface EjectableProject {
  dir: string;
  /** `flamingo.jsonc`, by its name in the project. */
  manifestFile: string;
  manifest: SiteProjectManifest;
  /** The site directory from the project's, with forward slashes. */
  siteDir: string;
  /** Every file of the site directory, by its path within it. */
  paths: ReadonlySet<string>;
  /** Which of them the app starts at. */
  entry: string;
}

/** The project in `dir`, or an error that says why it cannot be ejected and what to do about it. */
export async function requireEjectable(dir: string, env: Record<string, string | undefined>): Promise<EjectableProject> {
  const found = await readProjectManifestOnly(dir);
  if (!found) {
    throw new FlamingoError("NOT_FOUND", `There is no ${PROJECT_MANIFEST_FILENAME} in '${dir}'.`, {
      hint: "Run this in the project's directory, or name it: npx @semistrict/flamingo eject <dir>.",
    });
  }
  const { manifest, manifestPath } = found;
  const manifestFile = basename(manifestPath);
  if (manifest.site?.build) {
    throw new FlamingoError("INVALID_QUERY", `This project already has a build of its own: 'site.build' in ${manifestFile} is '${manifest.site.build}'.`, {
      details: { build: manifest.site.build },
      hint: "There is nothing to eject from. Install npm packages and use them.",
    });
  }
  if (await fileExists(join(dir, "package.json"))) {
    throw new FlamingoError("INVALID_QUERY", "This project already has a package.json, and eject writes one.", {
      hint: "If nothing needs it, delete it, commit that and run eject again. Otherwise set up the build by hand: https://flamingo.semistrict.com/docs/cli shows what eject writes.",
    });
  }
  const siteDir = await requireSiteDir(dir, manifest, manifestFile);
  const paths = await filesIn(join(dir, siteDir));
  const entry = requireAppEntry(paths, siteDir);
  requireServableBuild(manifest, manifestFile);
  await requireCommitted(dir, env);
  return { dir, manifestFile, manifest, siteDir, paths, entry };
}

async function requireSiteDir(dir: string, manifest: SiteProjectManifest, manifestFile: string): Promise<string> {
  const siteDir = relative(dir, join(dir, await siteDirOf(dir, manifest.site))).split(sep).join("/");
  if (siteDir !== "" && !siteDir.startsWith("..")) return siteDir;
  throw new FlamingoError("INVALID_QUERY", `'site.dir' in ${manifestFile} is '${manifest.site?.dir}', and eject needs the site in a directory of its own.`, {
    details: { siteDir: manifest.site?.dir },
    hint: `Packages and the build's output will be beside the site. Move its files to ${DEFAULT_PAGES_DIR}/, set 'site.dir' to "${DEFAULT_PAGES_DIR}", commit that and run eject again.`,
  });
}

function requireAppEntry(files: ReadonlySet<string>, siteDir: string): string {
  const entry = findSiteAppEntry(files);
  if (!entry) {
    throw new FlamingoError("NOT_FOUND", `This site has no app to eject: there is no ${APP_ENTRY_NAMES} in ${siteDir}/.`, {
      hint: "Eject is for sites written in built-in React. Pages of plain HTML need no build.",
    });
  }
  const conflicts = entryConflicts(files, entry, siteDir);
  if (conflicts.length > 0) {
    throw new FlamingoError("INVALID_QUERY", `It is not clear what the app is:\n${listSiteErrors(conflicts)}`, {
      hint: "Fix what is listed, commit it and run eject again.",
    });
  }
  return entry;
}

/** `site.ignore` will be about the build's files, whose places the project did not choose. */
function requireServableBuild({ site }: SiteProjectManifest, manifestFile: string): void {
  const leftOut = ["index.html", "assets/index.js", "assets/index.css"].find((path) => isIgnoredSiteFile(path, site?.ignore ?? []));
  if (!leftOut) return;
  throw new FlamingoError("INVALID_QUERY", `'site.ignore' in ${manifestFile} would leave out files the build writes, such as ${leftOut}.`, {
    details: { ignore: site?.ignore },
    hint: "Name the files to leave out more exactly there, commit that and run eject again.",
  });
}

/** Git is the way back from a step that has none of its own. */
async function requireCommitted(dir: string, env: Record<string, string | undefined>): Promise<void> {
  const git = { cwd: dir, env };
  if ((await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], git)).code !== 0) {
    throw new FlamingoError("INVALID_QUERY", "This project has no commit yet, so there would be no way back from eject.", {
      hint: "Commit it first: git init -b main && git add -A && git commit -m 'Before eject'.",
    });
  }
  const files = await uncommittedFiles(git);
  if (files.length === 0) return;
  throw new FlamingoError("INVALID_QUERY", "There are uncommitted changes, which would mix with what eject writes.", {
    details: { files },
    hint: "Commit them first: git add -A && git commit. Then 'git diff' shows what eject did, and Git can undo it.",
  });
}
