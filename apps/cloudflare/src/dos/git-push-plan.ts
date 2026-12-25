import { ZERO_OID, type GitRefUpdateCommand } from "@flamingo/core/git";
import { FlamingoError, toFlamingoError, type AuditActor } from "@flamingo/protocol";
import type { BranchSites, CompiledBranchSite, PreparedBranchSite } from "./branch-sites.ts";
import { allChecks } from "./commit-refusal.ts";
import { isConfigBranchRef, type PreparedGitConfig } from "./git-config-activation.ts";
import { servedBranch, type GitRefs } from "./git-refs.ts";
import type { SiteDeploys } from "./site-deploys.ts";

export interface PushedBy {
  actor: AuditActor;
  deployedBy: string | null;
  isOrgAdmin: boolean;
  /** Whoever pushes is about to deploy a build of it, so what is live stays until then. */
  buildFollows?: boolean;
}

export interface GitPushPlanDeps {
  refs: Pick<GitRefs, "getSync" | "listSync" | "headSync">;
  deploys: Pick<SiteDeploys, "currentSync" | "followsBranchSync">;
  branchSites: Pick<BranchSites, "compile" | "store" | "discardSync">;
  prepareConfig(commitOid: string): Promise<PreparedGitConfig>;
}

/** A branch the site is served from, and where it is. */
interface BranchTip {
  ref: string;
  commit: string;
}

interface ReadySite extends BranchTip {
  prepared: PreparedBranchSite;
}

/**
 * What a push puts in place, made ready before its refs move, so that moving them can happen in one
 * transaction: the configuration its branches bring, and the site as it is to be served then.
 */
export class GitPushPlan {
  readonly pushedBy: PushedBy;
  readonly #deps: GitPushPlanDeps;
  readonly #configs = new Map<string, PreparedGitConfig>();
  #site: ReadySite | null = null;

  constructor(deps: GitPushPlanDeps, pushedBy: PushedBy) {
    this.#deps = deps;
    this.pushedBy = pushedBy;
  }

  /** Get everything ready for `moves`. Answers why refs may not move, by their names. */
  async prepare(moves: readonly GitRefUpdateCommand[], { atomic = false } = {}): Promise<Map<string, FlamingoError>> {
    const refused = new Map<string, FlamingoError>();
    const served = this.#siteAfterSync(moves);
    for (const { refName, newOid } of moves) {
      try {
        await this.#prepareBranch(refName, newOid, refName === served?.ref);
      } catch (err) {
        refused.set(refName, toFlamingoError(err));
      }
    }

    // Once a branch is refused, or deleted, the site is served from another.
    while (!atomic || refused.size === 0) {
      const left = moves.filter(({ refName }) => !refused.has(refName));
      const next = this.#siteAfterSync(left);
      if (!next || this.#isReady(next)) break;
      try {
        await this.#storeSite(next, await this.#deps.branchSites.compile(next.commit));
      } catch (err) {
        const before = this.#servedNowSync();
        const cause = left.find(({ refName }) => refName === next.ref) ?? left.find(({ refName }) => refName === before);
        if (!cause) throw err;
        refused.set(cause.refName, cause.refName === next.ref ? toFlamingoError(err) : cannotTakeOver(next.ref, before, err));
      }
    }
    return refused;
  }

  /** Whether what `moves` puts live is ready. It is not when someone else pushed since {@link prepare}. */
  isReadyForSync(moves: readonly GitRefUpdateCommand[]): boolean {
    const next = this.#siteAfterSync(moves);
    return next === null || this.#isReady(next);
  }

  /** The site `moves` puts live, or `null` when it stays as it is. Call it before the refs move. */
  siteForSync(moves: readonly GitRefUpdateCommand[]): ReadySite | null {
    return this.#siteAfterSync(moves) && this.#site;
  }

  /** The configuration `moves` activates: that of the branch the site is served from, if it moves. */
  configForSync(moves: readonly GitRefUpdateCommand[]): PreparedGitConfig | null {
    const served = this.#configs.get(servedAfter(this.#deps.refs, moves));
    return served ?? moves.flatMap(({ refName }) => this.#configs.get(refName) ?? []).at(-1) ?? null;
  }

  /** Let go of what did not go live. */
  releaseSync(): void {
    if (this.#site) this.#deps.branchSites.discardSync(this.#site.prepared);
    this.#site = null;
  }

  /** Validate what `commit` brings to a branch. All that is wrong with it is reported together. */
  async #prepareBranch(ref: string, commit: string, isServed: boolean): Promise<void> {
    if (commit === ZERO_OID) return;
    const { refs, branchSites } = this.#deps;
    const activates = isConfigBranchRef(ref, refs.headSync(), refs.listSync().length === 0);
    const [config, site] = await allChecks([
      activates ? this.#deps.prepareConfig(commit) : null,
      isServed ? branchSites.compile(commit) : null,
    ]);
    if (config) this.#configs.set(ref, config);
    if (site) await this.#storeSite({ ref, commit }, site);
  }

  async #storeSite(tip: BranchTip, site: CompiledBranchSite): Promise<void> {
    this.releaseSync();
    this.#site = { ...tip, prepared: await this.#deps.branchSites.store(site, this.pushedBy.deployedBy) };
  }

  #isReady({ ref, commit }: BranchTip): boolean {
    return this.#site?.ref === ref && this.#site.commit === commit;
  }

  #servedNowSync(): string {
    return this.#deps.deploys.currentSync()?.ref ?? servedAfter(this.#deps.refs, []);
  }

  /** What the site is to serve once `moves` are made; `null` when they change nothing about it. */
  #siteAfterSync(moves: readonly GitRefUpdateCommand[]): BranchTip | null {
    // Nothing of this push goes live, and its commit may well not compile without what is to follow.
    if (this.pushedBy.buildFollows) return null;
    const { refs, deploys } = this.#deps;
    const ref = servedAfter(refs, moves);
    const move = moves.find(({ refName }) => refName === ref);
    if (move) return move.newOid === ZERO_OID ? null : { ref, commit: move.newOid };
    // The branch it was served from is gone, and another takes over.
    if (!deploys.followsBranchSync() || ref === this.#servedNowSync()) return null;
    const tip = refs.getSync(ref);
    return tip && { ref, commit: tip.oid };
  }
}

function cannotTakeOver(ref: string, deleted: string, err: unknown): FlamingoError {
  const { code, message, details } = toFlamingoError(err);
  return new FlamingoError(code, `Without '${deleted}' the site would be served from '${ref}', which does not work: ${message}`, {
    details,
    hint: `Fix '${ref}' first, or delete it too.`,
  });
}

/**
 * Where `HEAD` points once `commands` are applied: at the branch that starts the repository, so
 * that clones of one that has `master` and no `main` check it out.
 */
export function headAfter(refs: Pick<GitRefs, "headSync" | "listSync">, commands: readonly GitRefUpdateCommand[]): string {
  const head = refs.headSync();
  if (refs.listSync().length > 0) return head;
  const branches = commands
    .filter(({ refName, newOid }) => newOid !== ZERO_OID && refName.startsWith("refs/heads/"))
    .map(({ refName }) => refName);
  return branches.length === 0 || branches.includes(head) ? head : branches[0]!;
}

/** The branch the site is served from, without a live build, once `commands` are applied. */
export function servedAfter(refs: Pick<GitRefs, "headSync" | "listSync">, commands: readonly GitRefUpdateCommand[]): string {
  const names = new Set(refs.listSync().map(({ name }) => name));
  for (const { refName, newOid } of commands) {
    if (newOid === ZERO_OID) names.delete(refName);
    else names.add(refName);
  }
  return servedBranch(names, headAfter(refs, commands));
}
