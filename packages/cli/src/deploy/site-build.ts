import { buildSite, type BuiltSite } from "@flamingo/site-build";
import { FlamingoError } from "@flamingo/protocol";
import type { LoadedProject } from "../project/types.ts";
import { goesLiveWithPush, whyBuildIsNeeded, type DeployFacts } from "./why-build.ts";

/** A build `flamingo deploy` has to upload. */
export interface PlannedSiteBuild extends BuiltSite {
  /** Why pushing the commit is not enough. */
  reason: string;
  /** Whether the push that follows puts it live. Otherwise it has to be published. */
  forPush: boolean;
}

/** The build a deploy has to upload once `site.build` has run; null when the push alone puts the site live. */
export async function planSiteBuild(
  project: LoadedProject,
  facts: Pick<DeployFacts, "commit" | "pushRef" | "repo" | "env">,
): Promise<PlannedSiteBuild | null> {
  const { siteDir, manifest } = project;
  if (!siteDir) return null;
  const built = await buildSite({ dir: project.dir, site: manifest.site });
  if (built.files.length === 0) {
    if (!manifest.site?.build) return null;
    throw new FlamingoError("INVALID_QUERY", `site.build left no files to serve in '${siteDir}'.`, {
      details: { siteDir, build: manifest.site.build },
      hint: "Make site.build write its output to site.dir (default 'site'), and check that site.ignore does not leave it all out.",
    });
  }
  const reason = await whyBuildIsNeeded({ ...facts, project: { ...project, siteDir }, built });
  return reason === null ? null : { ...built, reason, forPush: goesLiveWithPush(facts) };
}
