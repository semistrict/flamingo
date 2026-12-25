import { isCommitAncestor, isValidOid, type GitObjectReader } from "@flamingo/core/git";
import { GitMeta, servedBranch, type GitRefs } from "./git-refs.ts";
import type { UnmovedDeploy } from "./legacy-deploy-ref.ts";

/** What the site serves since when: one of its builds, or the files of a commit. */
export interface SiteDeploy {
  /**
   * The commit that is live, or the live build was made from. `null` when nobody said which that was,
   * or nothing is live until the site's first build is.
   */
  commit: string | null;
  /**
   * The branch the site follows: it serves the files there, as they are or compiled. `null` while a
   * build someone uploaded or chose is live, and while the site stays at `commit` because a build of
   * what its branch has moved to is to come.
   */
  ref: string | null;
  buildId: string | null;
  deployedAt: string;
  deployedBy: string | null;
}

/** What visitors get: a build, the files of a commit, or a deploy of before there were builds. */
export interface LiveSite {
  kind: "build" | "commit" | "unmoved-deploy";
  /** Of the build, or of the commit. */
  id: string;
  since: string;
}

export interface SiteDeploysDeps {
  sql: SqlStorage;
  refs: Pick<GitRefs, "getSync" | "listSync" | "headSync">;
  unmoved: Pick<UnmovedDeploy, "currentSync" | "forgetSync">;
}

const KEYS = {
  commit: "deploy_commit",
  ref: "deploy_ref",
  buildId: "deploy_build",
  deployedAt: "deploy_at",
  deployedBy: "deploy_by",
} as const;
/** The commit that was live before someone went back to a kept build. */
const LEFT_COMMIT_KEY = "deploy_left_commit";

export function isSameSite(a: LiveSite | null, b: LiveSite | null): boolean {
  return a?.kind === b?.kind && a?.id === b?.id;
}

/** The site's deploy record: the one place that says what is live, and which commits may replace it. */
export class SiteDeploys {
  readonly #deps: SiteDeploysDeps;
  readonly #meta: GitMeta;

  constructor(deps: SiteDeploysDeps) {
    this.#deps = deps;
    this.#meta = new GitMeta(deps.sql);
  }

  currentSync(): SiteDeploy | null {
    const deployedAt = this.#meta.getSync(KEYS.deployedAt);
    if (deployedAt === null) return null;
    return {
      commit: this.#meta.getSync(KEYS.commit),
      ref: this.#meta.getSync(KEYS.ref),
      buildId: this.#meta.getSync(KEYS.buildId),
      deployedAt,
      deployedBy: this.#meta.getSync(KEYS.deployedBy),
    };
  }

  liveSync(): LiveSite | null {
    const { refs, unmoved } = this.#deps;
    const old = unmoved.currentSync();
    if (old) return { kind: "unmoved-deploy", id: old.oid, since: old.updatedAt };
    const deploy = this.currentSync();
    if (deploy?.buildId) return { kind: "build", id: deploy.buildId, since: deploy.deployedAt };
    if (deploy && deploy.ref === null) {
      return deploy.commit === null ? null : { kind: "commit", id: deploy.commit, since: deploy.deployedAt };
    }
    const tip = refs.getSync(servedBranch(new Set(refs.listSync().map(({ name }) => name)), refs.headSync()));
    return tip && { kind: "commit", id: tip.oid, since: tip.updatedAt };
  }

  liveBuildIdSync(): string | null {
    return this.#meta.getSync(KEYS.buildId);
  }

  /** Whether whatever its branch moves to goes live: there is no build of someone's own, nor one to come. */
  followsBranchSync(): boolean {
    if (this.#deps.unmoved.currentSync()) return false;
    const deploy = this.currentSync();
    return deploy === null || deploy.ref !== null;
  }

  /** Changes with every deploy: for a transaction to see that what was checked before it still holds. */
  revisionSync(): string {
    return JSON.stringify([this.currentSync(), this.#meta.getSync(LEFT_COMMIT_KEY)]);
  }

  recordSync(deploy: SiteDeploy): void {
    this.#writeSync(deploy, null);
  }

  /** Record that someone chose a kept build, whatever was live: the next deploy may still build on what was. */
  recordChoiceSync(deploy: SiteDeploy): void {
    this.#writeSync(deploy, this.#meta.getSync(LEFT_COMMIT_KEY) ?? this.#meta.getSync(KEYS.commit));
  }

  /** Go on serving `live`, which was before the site's branch moved, until a build is published. */
  keepSync(live: LiveSite | null, nowIso: string): void {
    if (isSameSite(this.liveSync(), live)) return;
    this.recordSync({
      commit: live?.id ?? null,
      ref: null,
      buildId: null,
      deployedAt: live?.since ?? nowIso,
      deployedBy: this.#meta.getSync(KEYS.deployedBy),
    });
  }

  clearSync(): void {
    for (const key of [...Object.values(KEYS), LEFT_COMMIT_KEY]) this.#meta.setSync(key, null);
  }

  /** Commits whose history the next deploy is compared with, so it has to be kept. */
  comparedCommitsSync(): string[] {
    return [this.#meta.getSync(KEYS.commit), this.#meta.getSync(LEFT_COMMIT_KEY)].filter(
      (commit) => commit !== null && isValidOid(commit),
    ) as string[];
  }

  /**
   * Why deploying `candidate` would undo someone's work: it does not contain the commit that is
   * live. `null` when it may be deployed.
   */
  async staleReason(objects: GitObjectReader, candidate: string): Promise<string | null> {
    const commits = this.comparedCommitsSync();
    if (commits.length === 0) return null;
    for (const commit of commits) {
      if (commit === candidate || (await isCommitAncestor(objects, commit, candidate))) return null;
    }
    const deployed = commits[0]!.slice(0, 12);
    return (await objects.readObject(candidate))
      ? `currently deployed commit '${deployed}' is not an ancestor`
      : `currently deployed commit '${deployed}' is not an ancestor, as far as the site knows: it does not have commit '${candidate.slice(0, 12)}'`;
  }

  #writeSync(deploy: SiteDeploy, leftCommit: string | null): void {
    this.#deps.unmoved.forgetSync();
    for (const [field, key] of Object.entries(KEYS)) this.#meta.setSync(key, deploy[field as keyof SiteDeploy]);
    this.#meta.setSync(LEFT_COMMIT_KEY, leftCommit);
  }
}
