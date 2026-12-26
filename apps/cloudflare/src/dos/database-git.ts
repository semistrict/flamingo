import {
  buildGitTreeFromFiles,
  createGitCommit,
  handleGitInfoRefs,
  handleGitReceivePack,
  handleGitUploadPack,
  isCommitAncestor,
  isFileMode,
  isTreeMode,
  isValidOid,
  parseCommitObject,
  parsePackfile,
  parseTreeObject,
  planRefUpdates,
  ZERO_OID,
  type GitRef,
  type GitRefRefusal,
  type GitRefUpdateCommand,
  type GitRefUpdateResult,
  type GitRepoStore,
  type GitService,
} from "@flamingo/core/git";
import {
  FlamingoError,
  type AuditActor,
  type AuthContext,
  type SiteChangeArea,
} from "@flamingo/protocol";
import type { AuditLogStore } from "./audit-log.ts";
import type { BranchSites } from "./branch-sites.ts";
import type { SiteBuilds, StoreSiteBuildInput } from "./site-builds.ts";
import { refusalOf } from "./commit-refusal.ts";
import type { DatabaseBindingsStore } from "./database-bindings.ts";
import type { DbMeta } from "./database-lifecycle.ts";
import type { DatabaseRulesStore } from "./database-rules.ts";
import type { DatabaseSchedulesStore } from "./database-schedules.ts";
import type { DatabaseTriggersStore } from "./database-triggers.ts";
import { GitRepoBrowser, type GitCommitChanges, type GitLogPage, type GitPathContent, type GitTreeListing } from "./git-browse.ts";
import {
  prepareGitConfigFromCommit,
  readCommitFile,
  type PreparedGitConfig,
} from "./git-config-activation.ts";
import { GIT_OBJECTS_TABLE_SQL, type GitObjects } from "./git-objects.ts";
import { GitPushPlan, headAfter, servedAfter, type PushedBy } from "./git-push-plan.ts";
import { GIT_REFS_TABLES_SQL, MAIN_REF, type GitRefs } from "./git-refs.ts";
import type { LegacyDeployRef } from "./legacy-deploy-ref.ts";
import type { PageApiStore } from "./page-apis.ts";
import type { SiteCodeAccess } from "./site-code-access.ts";
import { isSameSite, type SiteDeploy, type SiteDeploys } from "./site-deploys.ts";

export const GIT_TABLES_SQL = `
  ${GIT_REFS_TABLES_SQL}
  ${GIT_OBJECTS_TABLE_SQL}
`;

export interface GitRepoStatus {
  head: string;
  refs: GitRef[];
  objectCount: number;
  deploy: SiteDeploy | null;
}

/** What moving refs did besides. */
interface PushEffect {
  indexSignatureChanged: boolean;
  configActivated: boolean;
  siteChanged: boolean;
}

/** The build that comes with an imported commit. */
export type ImportedBuild = Pick<StoreSiteBuildInput, "settings" | "files">;

/**
 * What {@link DatabaseGitStore.importCommit} did: `imported` the commit; found it there already
 * (`current`); or left alone a branch that has gone its own way (`diverged`).
 */
export type GitImportOutcome = "imported" | "current" | "diverged";

export interface GitHttpReply {
  contentType: string;
  body: Uint8Array;
}

export interface DatabaseGitDependencies {
  transactionSync<T>(fn: () => T): T;
  refs: GitRefs;
  objects: GitObjects;
  deploys: SiteDeploys;
  builds: Pick<SiteBuilds, "store" | "discardSync">;
  branchSites: Pick<BranchSites, "find" | "holdSync" | "releaseSync" | "goLiveSync">;
  access: SiteCodeAccess;
  legacyDeploys: Pick<LegacyDeployRef, "settle" | "isDeployRef" | "isDeployPush" | "receiveDeploy">;
  audit: Pick<AuditLogStore, "recordSync">;
  rulesStore: Pick<DatabaseRulesStore, "activateFromGitSync" | "invalidateCache">;
  pageApis: Pick<PageApiStore, "syncFromGitSync">;
  bindingsStore: Pick<DatabaseBindingsStore, "validateSource" | "syncFromGitSync">;
  schedulesStore: Pick<DatabaseSchedulesStore, "reconcileFromGitSync">;
  triggersStore: Pick<DatabaseTriggersStore, "syncFromGitSync">;
  startIndexRebuildSync(): void;
  actorFromAuth(auth: AuthContext): AuditActor;
  getMetaOrThrow(): DbMeta;
  flushUsageOutbox(): Promise<{ flushed: number }>;
  /** Run {@link DatabaseGitStore.runScheduledGc} soon. */
  scheduleGcSync(): void;
  syncSiteSummaryToOrg(dbMeta: Pick<DbMeta, "orgId" | "databaseId">): Promise<void>;
  broadcastInvalidation(areas: readonly SiteChangeArea[]): void;
}

/** Why nothing of a push is done when what it puts live is no longer what was made ready. */
const OVERTAKEN = "someone else pushed to the site at the same time; push again";
const PUSH_ACTION = "push to this database's Git repository";

/** The Git repository a site keeps its source and configuration in. Pushing to it activates them. */
export class DatabaseGitStore {
  readonly #deps: DatabaseGitDependencies;
  readonly #browser: GitRepoBrowser;

  constructor(deps: DatabaseGitDependencies) {
    this.#deps = deps;
    this.#browser = new GitRepoBrowser(deps);
  }

  /* ----------------------------- Git Smart HTTP ----------------------------- */

  async gitInfoRefs(auth: AuthContext, service: GitService, gitProtocol?: string | null): Promise<GitHttpReply> {
    if (service === "git-receive-pack") this.#deps.access.assertWrite(auth, PUSH_ACTION);
    else this.#deps.access.assertRead(auth);
    await this.#deps.legacyDeploys.settle();
    return handleGitInfoRefs(this.#repoStore(), service, { gitProtocol });
  }

  async gitUploadPack(auth: AuthContext, requestBody: Uint8Array, gitProtocol?: string | null): Promise<GitHttpReply> {
    this.#deps.access.assertRead(auth);
    await this.#deps.legacyDeploys.settle();
    return handleGitUploadPack(this.#repoStore(), requestBody, { gitProtocol });
  }

  async gitReceivePack(
    auth: AuthContext,
    requestBody: Uint8Array,
    { buildFollows = false }: { buildFollows?: boolean } = {},
  ): Promise<GitHttpReply> {
    const { access, legacyDeploys } = this.#deps;
    const caller = access.assertWrite(auth, PUSH_ACTION);
    const actor = this.#deps.actorFromAuth(caller);
    const by = caller.uid ?? null;
    await legacyDeploys.settle();
    if (legacyDeploys.isDeployPush(requestBody)) {
      const { contentType, body } = await legacyDeploys.receiveDeploy(requestBody, { by, actor });
      return { contentType, body };
    }

    const isOrgAdmin = Boolean(caller.member?.roles.includes("admin"));
    const plan = this.#newPlan({ actor, deployedBy: by, isOrgAdmin, keepsSite: buildFollows });
    const effect = noEffect();
    const refusals = new Map<string, GitRefRefusal>();
    const validateRefUpdates = async (commands: readonly GitRefUpdateCommand[], options: { atomic: boolean }) => {
      for (const { refName } of commands.filter(({ refName }) => legacyDeploys.isDeployRef(refName))) {
        refusals.set(refName, { reason: `'${refName}' cannot be pushed along with other refs.` });
      }
      const refused = await plan.prepare(commands.filter(({ refName }) => !refusals.has(refName)), options);
      for (const [refName, error] of refused) refusals.set(refName, refusalOf(error));
      return refusals;
    };
    const { contentType, body, updatedRefs } = await this.#carryOut(plan, () =>
      handleGitReceivePack(this.#repoStore({ plan, effect }), requestBody, { validateRefUpdates }),
    );

    const { orphanedCommits } = await this.#finishRefUpdates(actor, updatedRefs, effect);
    if (refusals.size > 0 || orphanedCommits) await this.#collectGarbage();
    return { contentType, body };
  }

  #repoStore(push?: { plan: GitPushPlan; effect: PushEffect }): GitRepoStore {
    const { refs, objects } = this.#deps;
    return {
      getHead: async () => refs.headSync(),
      listRefs: async () => refs.listSync(),
      objectType: async (oid) => objects.typeSync(oid),
      readObject: (oid) => objects.readObject(oid),
      putObjects: (pushed) => objects.put(pushed),
      applyRefUpdates: async (commands, options) => {
        if (!push) throw new FlamingoError("INTERNAL_ERROR", "This request may not move Git refs.");
        return this.#applyRefUpdates(commands, options, push.plan, push.effect);
      },
    };
  }

  /* ----------------------------- Moving refs ----------------------------- */

  #newPlan(pushedBy: PushedBy): GitPushPlan {
    const { refs, deploys, branchSites } = this.#deps;
    return new GitPushPlan({ refs, deploys, branchSites, prepareConfig: (oid) => this.#prepareConfig(oid) }, pushedBy);
  }

  /** Do what `plan` is made for, and keep nothing of it that did not go live. */
  async #carryOut<T>(plan: GitPushPlan, work: () => Promise<T>): Promise<T> {
    try {
      return await this.#deps.objects.whileWriting(work);
    } finally {
      plan.releaseSync();
    }
  }

  /** Get `plan` ready to move one branch, or throw what is wrong with its commit. */
  async #prepareMove(plan: GitPushPlan, move: GitRefUpdateCommand): Promise<void> {
    for (const error of (await plan.prepare([move])).values()) throw error;
  }

  /** Move refs, activate the configuration they bring, and put the site live, all or nothing. */
  #applyRefUpdates(
    commands: readonly GitRefUpdateCommand[],
    options: { atomic?: boolean } | undefined,
    plan: GitPushPlan,
    effect: PushEffect,
  ): GitRefUpdateResult[] {
    const { refs, rulesStore, transactionSync } = this.#deps;
    const now = new Date().toISOString();
    try {
      return transactionSync(() => {
        const results = planRefUpdates(refs.listSync(), commands, options);
        const applied = commands.filter((_, i) => results[i]!.ok);
        if (!plan.isReadyForSync(applied)) return commands.map(({ refName }) => ({ refName, ok: false, error: OVERTAKEN }));
        const config = plan.configForSync(applied);
        effect.siteChanged = this.#moveRefsSync(applied, plan, now);
        if (config) {
          const { actor, isOrgAdmin } = plan.pushedBy;
          const { indexSignatureChanged } = this.#activatePreparedConfigSync(config, actor, isOrgAdmin, now);
          effect.indexSignatureChanged = indexSignatureChanged;
          effect.configActivated = true;
        }

        return results;
      });
    } catch (err) {
      rulesStore.invalidateCache();
      throw err;
    }
  }

  /**
   * Move refs, and record what that puts live: the site the plan has ready, unless a build is to
   * follow. Answers whether the site changed.
   */
  #moveRefsSync(moves: readonly GitRefUpdateCommand[], plan: GitPushPlan, now: string): boolean {
    const { refs, deploys, branchSites } = this.#deps;
    const before = deploys.liveSync();
    const followsBranch = deploys.followsBranchSync();
    const branch = servedAfter(refs, moves);
    const site = plan.siteForSync(moves);
    refs.setHeadSync(headAfter(refs, moves));
    for (const { refName, newOid } of moves) {
      if (newOid === ZERO_OID) refs.deleteSync(refName);
      else refs.setSync(refName, newOid, now);
    }

    const { keepsSite, deployedBy } = plan.pushedBy;
    const isBuildOfOthers = !followsBranch && before !== null && before.kind !== "commit";
    if (keepsSite) {
      deploys.keepSync(before, now);
    } else if (site) {
      branchSites.goLiveSync(site.site, site, { by: deployedBy, atIso: now });
    } else if (!isBuildOfOthers && refs.getSync(deploys.currentSync()?.ref ?? branch) === null) {
      deploys.clearSync();
    }
    return !isSameSite(before, deploys.liveSync());
  }

  /** Move one branch, or throw because someone else did meanwhile. */
  #moveBranch(move: GitRefUpdateCommand, plan: GitPushPlan, effect: PushEffect): void {
    const [result] = this.#applyRefUpdates([move], { atomic: true }, plan, effect);
    if (result?.ok) return;
    throw new FlamingoError("VERSION_CONFLICT", `'${move.refName}' could not be moved to '${move.newOid}': ${result?.error}.`);
  }

  #activatePreparedConfigSync(
    prepared: PreparedGitConfig,
    actor: AuditActor,
    isOrgAdmin: boolean,
    nowIso: string,
  ): {
    rulesChanged: boolean;
    indexSignatureChanged: boolean;
    apisChanged: boolean;
    bindingsChanged: boolean;
    schedulesChanged: boolean;
    triggersChanged: boolean;
  } {
    const rulesRes = this.#deps.rulesStore.activateFromGitSync(prepared.rules, actor, nowIso);
    const apisRes = this.#deps.pageApis.syncFromGitSync(prepared.apis, nowIso);
    const bindingsRes = this.#deps.bindingsStore.syncFromGitSync(prepared.bindings, nowIso);
    const schedulesRes = this.#deps.schedulesStore.reconcileFromGitSync(prepared.schedules, actor, isOrgAdmin, nowIso);
    const triggersRes = this.#deps.triggersStore.syncFromGitSync(prepared.triggers);
    return {
      rulesChanged: rulesRes.changed,
      indexSignatureChanged: rulesRes.indexSignatureChanged,
      apisChanged: apisRes.changed,
      bindingsChanged: bindingsRes.changed,
      schedulesChanged: schedulesRes.changed,
      triggersChanged: triggersRes.changed,
    };
  }

  #prepareConfig(commitOid: string): Promise<PreparedGitConfig> {
    return prepareGitConfigFromCommit(
      {
        readObject: (oid) => this.#deps.objects.readObject(oid),
        validateBindingSource: (name, data) => this.#deps.bindingsStore.validateSource(name, data),
      },
      commitOid,
    );
  }

  /**
   * What follows every push once its refs moved: rebuild changed indexes, audit it, and tell the
   * organization and open pages. `orphanedCommits`: a ref no longer reaches what it did, so there
   * may be objects to collect.
   */
  async #finishRefUpdates(
    actor: AuditActor,
    updatedRefs: readonly GitRefUpdateCommand[],
    { indexSignatureChanged, configActivated, siteChanged }: PushEffect,
  ): Promise<{ orphanedCommits: boolean }> {
    if (indexSignatureChanged) this.#deps.startIndexRebuildSync();
    if (updatedRefs.length === 0) return { orphanedCommits: false };

    const dbMeta = this.#deps.getMetaOrThrow();
    this.#deps.audit.recordSync({
      action: "git.push",
      resourceType: "git",
      resourceId: dbMeta.databaseId,
      resourceName: dbMeta.name,
      actor,
      details: { refs: updatedRefs.map(({ refName, oldOid, newOid }) => ({ ref: refName, oldOid, newOid })) },
    });

    let orphanedCommits = false;
    for (const { oldOid, newOid } of updatedRefs) {
      if (newOid === ZERO_OID || (oldOid !== ZERO_OID && !(await isCommitAncestor(this.#deps.objects, oldOid, newOid)))) {
        orphanedCommits = true;
      }
    }
    if (siteChanged) await this.#deps.syncSiteSummaryToOrg(dbMeta);
    this.#deps.broadcastInvalidation([
      "git",
      "audit",
      ...(siteChanged ? (["site"] as const) : []),
      ...(siteChanged || configActivated ? (["meta"] as const) : []),
      ...(configActivated ? (["rules", "bindings", "schedules"] as const) : []),
    ]);
    return { orphanedCommits };
  }

  /* ----------------------------- Commits Flamingo makes ----------------------------- */

  /**
   * Bring `refs/heads/main` to `commit`, from a pack holding its whole history, as Flamingo itself
   * (no caller to authorize) and with everything a push does. Only a branch nobody else moved is
   * brought along: one at `replaces` (what the last import left there), or one `commit` descends from.
   */
  async importCommit(input: {
    commit: string;
    pack: Uint8Array;
    /** What the commit builds to; null when its files are served as they are. */
    build: ImportedBuild | null;
    replaces: string | null;
    actor: AuditActor;
  }): Promise<GitImportOutcome> {
    const { commit, build, replaces, actor } = input;
    const { refs, objects, builds, deploys, legacyDeploys } = this.#deps;
    await legacyDeploys.settle();
    const main = refs.getSync(MAIN_REF)?.oid ?? null;
    if (main && (await isCommitAncestor(objects, commit, main))) return "current";
    // The site serves a build, or another branch, of someone's own.
    if (!deploys.followsBranchSync() || (!main && refs.listSync().length > 0)) return "diverged";

    const imported = await parsePackfile(input.pack);
    const packed = new Map(imported.map((object) => [object.oid, object]));
    if (main && main !== replaces) {
      const descends = await isCommitAncestor({ readObject: async (oid) => packed.get(oid) ?? null }, main, commit);
      if (!descends) return "diverged";
    }

    const plan = this.#newPlan({ actor, deployedBy: null, isOrgAdmin: false });
    const effect = noEffect();
    const update: GitRefUpdateCommand = { refName: MAIN_REF, oldOid: main ?? ZERO_OID, newOid: commit };
    let orphanedCommits = true;
    let buildId: string | null = null;
    try {
      buildId = build && (await builds.store({ ...build, sourceCommit: commit, createdBy: null }));
      const moved = await this.#carryOut(plan, async () => {
        await objects.put(imported);
        await this.#prepareMove(plan, update);
        // Someone deployed a build meanwhile.
        if (!deploys.followsBranchSync()) return false;
        this.#moveBranch(update, plan, effect);
        return true;
      });
      if (!moved) return "diverged";
      ({ orphanedCommits } = await this.#finishRefUpdates(actor, [update], effect));
    } finally {
      if (buildId) builds.discardSync(buildId);
      if (orphanedCommits) await this.#collectGarbage();
    }
    return "imported";
  }

  /**
   * Commit a flat map of files to `ref` (default `refs/heads/main`), for local projects and tests.
   * What it puts live is what a push of them would.
   */
  async commitSiteFiles(input: {
    ref?: string;
    files: ReadonlyMap<string, Uint8Array | string> | Readonly<Record<string, Uint8Array | string>>;
    message?: string;
    syncOrg?: boolean;
    actor?: AuditActor;
    isOrgAdmin?: boolean;
    /** The files are configuration only: what is live stays. */
    keepsSite?: boolean;
  }): Promise<{ commitOid: string; treeOid: string }> {
    const { refs, objects, legacyDeploys } = this.#deps;
    await legacyDeploys.settle();
    const refName = input.ref ?? MAIN_REF;
    const parent = refs.getSync(refName)?.oid;
    const { rootTreeOid, objects: files } = buildGitTreeFromFiles(input.files);
    const commit = createGitCommit({
      tree: rootTreeOid,
      parents: parent ? [parent] : [],
      message: input.message ?? "Seed hosted site",
    });

    const actor: AuditActor = input.actor ?? { id: null, type: "system", source: "system" };
    const plan = this.#newPlan({ actor, deployedBy: null, isOrgAdmin: Boolean(input.isOrgAdmin), keepsSite: input.keepsSite });
    const move: GitRefUpdateCommand = { refName, oldOid: parent ?? ZERO_OID, newOid: commit.oid };
    const effect = noEffect();
    try {
      await this.#carryOut(plan, async () => {
        await objects.put([...files, commit]);
        await this.#prepareMove(plan, move);
        this.#moveBranch(move, plan, effect);
      });
    } catch (err) {
      await this.#collectGarbage();
      throw err;
    }
    if (effect.indexSignatureChanged) this.#deps.startIndexRebuildSync();
    if (input.syncOrg !== false) await this.#deps.syncSiteSummaryToOrg(this.#deps.getMetaOrThrow());
    return { commitOid: commit.oid, treeOid: rootTreeOid };
  }

  /* ----------------------------- Reading ----------------------------- */

  /** A file of the commit `refs/heads/main` is at, as text (`null` when there is none). */
  async readMainFile(path: string): Promise<string | null> {
    const { refs, objects } = this.#deps;
    const main = refs.getSync(MAIN_REF);
    return main ? readCommitFile((oid) => objects.readObject(oid), main.oid, path) : null;
  }

  async getGitStatus(auth: AuthContext): Promise<GitRepoStatus> {
    const { access, legacyDeploys, refs, objects, deploys } = this.#deps;
    access.assertRead(auth);
    await legacyDeploys.settle();
    return {
      head: refs.headSync(),
      refs: refs.listSync(),
      objectCount: objects.countSync(),
      deploy: deploys.currentSync(),
    };
  }

  /** Whoever may clone may browse. */
  async readGitPath(auth: AuthContext, input: { revision?: string; path: string }): Promise<GitPathContent> {
    this.#deps.access.assertRead(auth);
    await this.#deps.legacyDeploys.settle();
    return this.#browser.readPath(input);
  }

  async readGitTree(auth: AuthContext, input: { revision?: string }): Promise<GitTreeListing> {
    this.#deps.access.assertRead(auth);
    await this.#deps.legacyDeploys.settle();
    return this.#browser.listFiles(input);
  }

  async readGitLog(auth: AuthContext, input: { revision?: string; cursor?: string; limit?: number }): Promise<GitLogPage> {
    this.#deps.access.assertRead(auth);
    await this.#deps.legacyDeploys.settle();
    return this.#browser.log(input);
  }

  async readGitChanges(auth: AuthContext, revision: string): Promise<GitCommitChanges> {
    this.#deps.access.assertRead(auth);
    await this.#deps.legacyDeploys.settle();
    return this.#browser.readChanges(revision);
  }

  async #exportRefTree(
    refName: string,
    commitOid: string,
  ): Promise<{ ref: string; files: Array<{ path: string; body: Uint8Array }> } | null> {
    const { objects } = this.#deps;
    const commitObj = await objects.readObject(commitOid);
    if (!commitObj || commitObj.type !== "commit") return null;
    const { tree } = parseCommitObject(commitObj.content);
    if (!tree) return null;

    const files: Array<{ path: string; body: Uint8Array }> = [];
    const stack: Array<{ treeOid: string; prefix: string }> = [{ treeOid: tree, prefix: "" }];
    let totalBytes = 0;
    const MAX_COPY_FILES = 1_000;
    const MAX_COPY_BYTES = 32 * 1024 * 1024;

    while (stack.length > 0 && files.length < MAX_COPY_FILES) {
      const next = stack.pop()!;
      const treeObj = await objects.readObject(next.treeOid);
      if (!treeObj || treeObj.type !== "tree") continue;
      for (const entry of parseTreeObject(treeObj.content)) {
        const entryPath = next.prefix ? `${next.prefix}/${entry.name}` : entry.name;
        if (isTreeMode(entry.mode)) {
          stack.push({ treeOid: entry.oid, prefix: entryPath });
        } else if (isFileMode(entry.mode)) {
          const blob = await objects.readObject(entry.oid);
          if (!blob || blob.type !== "blob") continue;
          totalBytes += blob.content.byteLength;
          if (totalBytes > MAX_COPY_BYTES) break;
          files.push({ path: entryPath, body: blob.content });
          if (files.length >= MAX_COPY_FILES) break;
        }
      }
    }
    if (files.length === 0) return null;
    return { ref: refName, files };
  }

  /** The files on `refs/heads/main` and `HEAD`'s branch, `main` first, to copy them to another site. */
  async exportSiteSnapshots(): Promise<Array<{ ref: string; files: Array<{ path: string; body: Uint8Array }> }>> {
    const { refs, legacyDeploys } = this.#deps;
    await legacyDeploys.settle();
    const snapshots: Array<{ ref: string; files: Array<{ path: string; body: Uint8Array }> }> = [];
    for (const ref of new Set([MAIN_REF, refs.headSync()])) {
      const tip = refs.getSync(ref);
      const snapshot = tip && isValidOid(tip.oid) ? await this.#exportRefTree(ref, tip.oid) : null;
      if (snapshot) snapshots.push(snapshot);
    }
    return snapshots;
  }

  /* ----------------------------- Clean-up ----------------------------- */

  /** Delete what no ref, nor the history the next deploy is compared with, leads to. */
  async collectGarbage(): Promise<{ deletedObjects: number; freedBytes: number } | null> {
    const { objects, refs, deploys } = this.#deps;
    const collected = await objects.collectGarbage(() => [
      ...new Set([...refs.listSync().map(({ oid }) => oid), ...deploys.comparedCommitsSync()]),
    ]);
    if (collected && collected.freedBytes > 0) await this.#deps.flushUsageOutbox().catch(() => {});
    return collected;
  }

  /** The scheduled clean-up. Gives way to a push, and comes back. */
  async runScheduledGc(): Promise<void> {
    if (!(await this.collectGarbage())) this.#deps.scheduleGcSync();
  }

  /** Collect now rather than later, as there is something to collect; a push goes on whatever comes of it. */
  async #collectGarbage(): Promise<void> {
    try {
      await this.runScheduledGc();
    } catch (err) {
      console.error("Collecting unused Git objects failed; it is tried again.", err);
      this.#deps.scheduleGcSync();
    }
  }
}

function noEffect(): PushEffect {
  return { indexSignatureChanged: false, configActivated: false, siteChanged: false };
}
