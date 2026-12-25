import { FlamingoError, type SiteBuildSettings, type SiteProjectManifest } from "@flamingo/protocol";
import type { LoadedProject } from "../project/types.ts";
import { compileProjectApp } from "../project/site-app.ts";
import { collectSiteFiles, type SiteFile } from "../project/site-files.ts";
import { whyBuildIsNeeded, type DeployFacts } from "./why-build.ts";

/** A build `flamingo deploy` has to upload. */
export interface PlannedSiteBuild {
  /** Why pushing the commit is not enough. */
  reason: string;
  /** What to serve: an app's modules compiled. */
  files: SiteFile[];
  settings: SiteBuildSettings;
}

/** The build a deploy has to upload once `site.build` has run; null when the push alone puts the site live. */
export async function planSiteBuild(
  project: LoadedProject,
  facts: Pick<DeployFacts, "commit" | "pushRef" | "repo" | "env">,
): Promise<PlannedSiteBuild | null> {
  const { siteDir, manifest } = project;
  if (!siteDir) return null;
  const files = await collectSiteFiles({ dir: project.dir, siteDir, ignore: manifest.site?.ignore });
  if (files.length === 0) {
    if (!manifest.site?.build) return null;
    throw new FlamingoError("INVALID_QUERY", `site.build left no files to serve in '${siteDir}'.`, {
      details: { siteDir, build: manifest.site.build },
      hint: "Make site.build write its output to site.dir (default 'site'), and check that site.ignore does not leave it all out.",
    });
  }
  const reason = await whyBuildIsNeeded({ ...facts, project: { ...project, siteDir }, files });
  if (reason === null) return null;
  const compiled = await compileProjectApp(project, files);
  const settings = buildSettings(manifest);
  if (!compiled) return { reason, files, settings };
  return { reason, files: compiled.files, settings: { ...settings, app: compiled.app } };
}

function buildSettings({ site = {} }: SiteProjectManifest): SiteBuildSettings {
  const { spa, hideChrome, comments, presence, theme, cacheControl, redirects } = site;
  return { spa, hideChrome, comments, presence, theme, cacheControl, redirects };
}
