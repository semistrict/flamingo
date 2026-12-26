import { existsSync } from "node:fs";
import { join } from "node:path";
import { findSiteAppEntry, isCompiledSiteFile } from "@flamingo/core";
import { FlamingoError, formatSiteError, type SiteBuildSettings, type SiteError, type SiteProjectManifest } from "@flamingo/protocol";
import { buildSiteApp } from "./build.ts";
import { collectSiteFiles, type SiteFile } from "./files.ts";
import { siteDirOf } from "./site-dir.ts";
import { buildTools } from "./tools.ts";

export interface SiteProjectDirectory {
  /** The project's own directory. */
  dir: string;
  /** What `flamingo.jsonc` says of the site. */
  site: SiteProjectManifest["site"];
}

/** What a project's site serves. */
export interface BuiltSite {
  files: SiteFile[];
  settings: SiteBuildSettings;
  /** The file its app starts at; null when it is none, and its files are served as they are. */
  entry: string | null;
}

/**
 * Builds the site in a project's directory, as it is there now. What `site.build` wrote is not built
 * again, whatever its files are called.
 */
export async function buildSite({ dir, site = {} }: SiteProjectDirectory): Promise<BuiltSite> {
  const siteDirName = await siteDirOf(dir, site);
  const siteDir = join(dir, siteDirName);
  // A project may have no site at all, only rules and bindings.
  const files = existsSync(siteDir) ? await collectSiteFiles({ dir, siteDir, ignore: site.ignore }) : [];
  const settings = settingsOf(site);
  const paths = new Set(files.map(({ path }) => path));
  const entry = site.build ? null : findSiteAppEntry(paths);
  if (!entry) return { files, settings, entry: null };

  const built = await buildSiteApp({ projectDir: dir, dir: siteDirName, paths, tools: await buildTools(), spa: site.spa, checksTypes: true });
  if (!built.ok) throw cannotBeBuilt(built.errors);
  // Nobody asks for source by its address.
  const others = files.filter(({ path }) => !isCompiledSiteFile(path) && !built.files.has(path));
  const made = [...built.files].map(([path, bytes]) => ({ path, bytes }));
  return { files: [...made, ...others], settings: { ...settings, app: built.app }, entry };
}

function settingsOf({ spa, hideChrome, comments, presence, theme, cacheControl, redirects }: NonNullable<SiteProjectManifest["site"]>): SiteBuildSettings {
  return { spa, hideChrome, comments, presence, theme, cacheControl, redirects };
}

function cannotBeBuilt(errors: readonly SiteError[]): FlamingoError {
  return new FlamingoError("INVALID_QUERY", `The site's app cannot be built:\n${listSiteErrors(errors)}`, {
    hint: "Fix what is listed and run this again. `npx @semistrict/flamingo dev` shows each error as you save.",
  });
}

/** One line for each error. */
export function listSiteErrors(errors: readonly SiteError[]): string {
  return errors.map((error) => `  ${formatSiteError(error)}`).join("\n");
}
