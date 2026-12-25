import { COMPILER_VERSION } from "@flamingo/code-compiler";
import { compileSiteApp, findSiteAppEntry, sha256Hex, type SiteCompiler } from "@flamingo/core";
import type { GitObjectReader } from "@flamingo/core/git";
import { FlamingoError, formatSiteError, MAX_SITE_BUILD_FILES, type SiteError } from "@flamingo/protocol";
import { readCommitSite, type CommitSite } from "./git-site-serving.ts";
import type { SiteBuilds, StoreSiteBuildInput } from "./site-builds.ts";
import type { SiteDeploys } from "./site-deploys.ts";

/** What a commit's files make of the site. */
type CommitContents =
  /** No files at all. */
  | { kind: "nothing" }
  /** `site.build` makes what the site is to serve, and someone will upload that. */
  | { kind: "source" }
  /** Files to serve as they are. */
  | { kind: "files" };

export type CompiledBranchSite = CommitContents | { kind: "kept"; buildId: string } | { kind: "compiled"; build: StoreSiteBuildInput };

/** A commit's site with all it needs in place, for its branch to move there in one transaction. */
export type PreparedBranchSite = CommitContents | { kind: "app"; buildId: string };

export interface BranchSitesDeps {
  objects: GitObjectReader;
  compiler: SiteCompiler;
  builds: Pick<SiteBuilds, "findCompiledSync" | "store" | "holdSync" | "goLiveSync" | "discardSync">;
  deploys: Pick<SiteDeploys, "liveBuildIdSync" | "followsBranchSync" | "recordSync">;
}

/** An app that does not compile, with everything that is wrong with it. */
export class SiteAppError extends FlamingoError {
  readonly errors: readonly SiteError[];

  constructor(errors: readonly SiteError[]) {
    super("INVALID_QUERY", formatSiteError(errors[0]!), {
      details: { errors },
      hint: "Fix the site's files where details.errors says, and deploy again. `npx @semistrict/flamingo dev` shows the same errors as you save.",
    });
    this.errors = errors;
  }
}

/**
 * The site as its branch has it. Files are served from the Git repository. An app is compiled first:
 * {@link compile} and {@link store} do that before the branch moves, and {@link goLiveSync} belongs
 * in the transaction that moves it.
 */
export class BranchSites {
  readonly #deps: BranchSitesDeps;

  constructor(deps: BranchSitesDeps) {
    this.#deps = deps;
  }

  /** Throws a {@link SiteAppError} for an app that does not compile. Stores nothing. */
  async compile(commitOid: string): Promise<CompiledBranchSite> {
    const site = await readCommitSite(this.#deps.objects, commitOid);
    if (site?.declaresBuild) return { kind: "source" };
    if (!site || site.files.size === 0) return { kind: "nothing" };
    const contentIds = new Map([...site.files].map(([route, { contentId }]) => [route.slice(1), contentId]));
    if (!findSiteAppEntry(contentIds.keys())) return { kind: "files" };
    return this.#compileApp(commitOid, site, contentIds);
  }

  /** Store what {@link compile} made of an app. It is kept until {@link discardSync}. */
  async store(site: CompiledBranchSite, createdBy: string | null): Promise<PreparedBranchSite> {
    if (site.kind === "kept") {
      this.#deps.builds.holdSync(site.buildId);
      return { kind: "app", buildId: site.buildId };
    }
    if (site.kind !== "compiled") return site;
    return { kind: "app", buildId: await this.#deps.builds.store({ ...site.build, createdBy }) };
  }

  /**
   * Serve what `branch` holds now that it is at `commit`. What the site serves of someone's own, such
   * as a build they uploaded, gives way only to a commit that has something to serve instead, and an
   * app compiled from the branch stays while the build that `site.build` now makes is on its way.
   */
  goLiveSync(site: PreparedBranchSite, branch: { ref: string; commit: string }, { by, atIso }: { by: string | null; atIso: string }): void {
    const { builds, deploys } = this.#deps;
    if (site.kind === "app") return builds.goLiveSync(site.buildId, { by, atIso, branch });
    const stays = !deploys.followsBranchSync() || (site.kind === "source" && deploys.liveBuildIdSync() !== null);
    if (site.kind === "files" || !stays) deploys.recordSync({ ...branch, buildId: null, deployedAt: atIso, deployedBy: by });
  }

  /** Let go of what {@link store} gave. A build that has not gone live is deleted. */
  discardSync(site: PreparedBranchSite): void {
    if (site.kind === "app") this.#deps.builds.discardSync(site.buildId);
  }

  async #compileApp(commitOid: string, site: CommitSite, contentIds: ReadonlyMap<string, string>): Promise<CompiledBranchSite> {
    const { dir, settings } = site;
    if (contentIds.size >= MAX_SITE_BUILD_FILES) {
      throw new SiteAppError([{
        path: dir || ".",
        message: `This site has ${MAX_SITE_BUILD_FILES} files or more, which is more than Flamingo compiles.`,
        hint: "Name files that are not the site's in 'site.ignore' of flamingo.jsonc.",
      }]);
    }
    const compiledFrom = await sha256Hex(JSON.stringify([COMPILER_VERSION, dir, settings, [...contentIds]]));
    const kept = this.#deps.builds.findCompiledSync(compiledFrom);
    if (kept) return { kind: "kept", buildId: kept };

    const read = async (path: string) => {
      const blob = await this.#deps.objects.readObject(contentIds.get(path)!);
      if (!blob) throw new FlamingoError("INTERNAL_ERROR", `The content of '${path}' is not in the site's Git repository.`);
      return blob.content;
    };
    const paths = new Set(contentIds.keys());
    const compiled = await compileSiteApp({ paths, read, compiler: this.#deps.compiler, dir, spa: settings.spa });
    if (!compiled.ok) throw new SiteAppError(compiled.errors);
    const { app, modules } = compiled;
    return {
      kind: "compiled",
      build: {
        sourceCommit: commitOid,
        compiledFrom,
        settings: { ...settings, app },
        createdBy: null,
        files: [...paths].map((path) => ({ path, read: async () => modules.get(path) ?? read(path) })),
      },
    };
  }
}
