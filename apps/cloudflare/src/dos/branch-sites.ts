import { findSiteAppEntry } from "@flamingo/core";
import type { GitObjectReader } from "@flamingo/core/git";
import { FlamingoError } from "@flamingo/protocol";
import { readCommitSite } from "./git-site-serving.ts";
import type { SiteBuilds } from "./site-builds.ts";
import type { SiteDeploys } from "./site-deploys.ts";

/** What a commit makes of the site once its branch moves there. */
export type BranchSite =
  /** No files at all. */
  | { kind: "nothing" }
  /** Files to serve as they are. */
  | { kind: "files" }
  /** What someone built from the commit, and uploaded before pushing it. */
  | { kind: "build"; buildId: string };

export interface BranchSitesDeps {
  objects: GitObjectReader;
  builds: Pick<SiteBuilds, "ofCommitSync" | "holdSync" | "releaseSync" | "goLiveSync">;
  deploys: Pick<SiteDeploys, "followsBranchSync" | "recordSync">;
}

/**
 * The site as its branch has it. Files are served from the Git repository. What has to be built is
 * built where the commit is pushed from, never here: that build is uploaded first, and the push puts
 * it live with the commit, or is refused when there is none.
 */
export class BranchSites {
  readonly #deps: BranchSitesDeps;

  constructor(deps: BranchSitesDeps) {
    this.#deps = deps;
  }

  /**
   * The site `commitOid` makes: a build of it, if someone uploaded one. Throws when there is none, and
   * its files are not what there is to serve.
   */
  async find(commitOid: string): Promise<BranchSite> {
    const buildId = this.#deps.builds.ofCommitSync(commitOid);
    if (buildId) return { kind: "build", buildId };
    const site = await readCommitSite(this.#deps.objects, commitOid);
    if (!site) return { kind: "nothing" };
    const isApp = findSiteAppEntry([...site.files.keys()].map((route) => route.slice(1))) !== null;
    if (site.declaresBuild || isApp) throw notBuilt(commitOid);
    return { kind: site.files.size > 0 ? "files" : "nothing" };
  }

  /** Keep what {@link find} found, whatever else is deployed, until {@link releaseSync}. */
  holdSync(site: BranchSite): void {
    if (site.kind === "build") this.#deps.builds.holdSync(site.buildId);
  }

  releaseSync(site: BranchSite): void {
    if (site.kind === "build") this.#deps.builds.releaseSync(site.buildId);
  }

  /**
   * Serve what `branch` holds now that it is at `commit`. It belongs in the transaction that moves the
   * branch. A build someone chose or uploaded by itself gives way only to a commit that has something
   * to serve instead.
   */
  goLiveSync(site: BranchSite, branch: { ref: string; commit: string }, { by, atIso }: { by: string | null; atIso: string }): void {
    const { builds, deploys } = this.#deps;
    if (site.kind === "build") return builds.goLiveSync(site.buildId, { by, atIso, branch });
    if (site.kind === "files" || deploys.followsBranchSync()) {
      deploys.recordSync({ ...branch, buildId: null, deployedAt: atIso, deployedBy: by });
    }
  }
}

function notBuilt(commitOid: string): FlamingoError {
  return new FlamingoError("INVALID_QUERY", `There is no build of commit '${commitOid.slice(0, 12)}', and this site is served from one.`, {
    details: { reason: "not_built", commit: commitOid },
    hint: "Run 'npx @semistrict/flamingo@latest deploy': it builds the commit, uploads the build and pushes. For 'git push' to do that by itself, run 'npx @semistrict/flamingo@latest git install-hook' once in this clone.",
  });
}
