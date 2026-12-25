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
import type { BranchSites, PreparedBranchSite } from "./branch-sites.ts";
import { allChecks, refusalOf } from "./commit-refusal.ts";
import type { DatabaseBindingsStore } from "./database-bindings.ts";
import type { DbMeta } from "./database-lifecycle.ts";
import type { DatabaseRulesStore } from "./database-rules.ts";
import type { DatabaseSchedulesStore } from "./database-schedules.ts";
import type { DatabaseTriggersStore } from "./database-triggers.ts";
import { GitRepoBrowser, type GitCommitChanges, type GitLogPage, type GitPathContent } from "./git-browse.ts";
import {
  isConfigBranchRef,
  prepareGitConfigFromCommit,
  readCommitFile,
  type PreparedGitConfig,
} from "./git-config-activation.ts";
import { GIT_OBJECTS_TABLE_SQL, type GitObjects } from "./git-objects.ts";
import { GIT_REFS_TABLES_SQL, MAIN_REF, servedBranch, type GitRefs } from "./git-refs.ts";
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

/** What is known about a push before its refs move, so that moving them can happen in one transaction. */
interface PushPlan {
  /** The valid configuration each ref's new commit brings. */
  configs: Map<string, PreparedGitConfig>;
  /** What each ref's new commit makes of the site: its app is compiled and stored by now. */
  sites: Map<string, PreparedBranchSite>;
  /** Whoever pushes is about to deploy a build of it, so what is live stays until then. */
  buildFollows: boolean;
  actor: AuditActor;
  deployedBy: string | null;
  isOrgAdmin: boolean;
}

type PushedBy = Pick<PushPlan, "actor" | "deployedBy" | "isOrgAdmin"> & Partial<Pick<PushPlan, "buildFollows">>;

/** What moving refs did besides. */
interface PushEffect {
  indexSignatureChanged: boolean;
  configActivated: boolean;
  siteChanged: boolean;
}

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
  branchSites: Pick<BranchSites, "compile" | "store" | "goLiveSync" | "discardSync">;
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
    const { access, legacyDeploys, objects, refs } = this.#deps;
    const caller = access.assertWrite(auth, PUSH_ACTION);
    const actor = this.#deps.actorFromAuth(caller);
    const by = caller.uid ?? null;
    await legacyDeploys.settle();
    if (legacyDeploys.isDeployPush(requestBody)) {
      const { contentType, body } = await legacyDeploys.receiveDeploy(requestBody, { by, actor });
      return { contentType, body };
    }

    const head = refs.headSync();
    const repoWasEmpty = refs.listSync().length === 0;
    const isOrgAdmin = Boolean(caller.member?.roles.includes("admin"));
    const plan = this.#newPlan({ actor, deployedBy: by, isOrgAdmin, buildFollows });
    const effect = noEffect();
    const refusals = new Map<string, GitRefRefusal>();
    const validateRefUpdates = async (commands: readonly GitRefUpdateCommand[]) => {
      for (const { refName, newOid } of commands) {
        try {
          if (legacyDeploys.isDeployRef(refName)) {
            throw new FlamingoError("INVALID_QUERY", `'${refName}' cannot be pushed along with other refs.`);
          }
          if (newOid !== ZERO_OID && isConfigBranchRef(refName, head, repoWasEmpty)) {
            await this.#addToPlan(plan, refName, newOid);
          }
        } catch (err) {
          refusals.set(refName, refusalOf(err));
        }
      }
      return refusals;
    };
    const { contentType, body, updatedRefs } = await this.#carryOut(plan, () =>
      handleGitReceivePack(this.#repoStore({ plan, effect }), requestBody, { validateRefUpdates }),
    );

    const { orphanedCommits } = await this.#finishRefUpdates(actor, updatedRefs, effect);
    if (refusals.size > 0 || orphanedCommits) await this.#collectGarbage();
    return { contentType, body };
  }

  #repoStore(push?: { plan: PushPlan; effect: PushEffect }): GitRepoStore {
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

  #newPlan(pushedBy: PushedBy): PushPlan {
    return { buildFollows: false, ...pushedBy, configs: new Map(), sites: new Map() };
  }

  /** Validate the configuration `commitOid` would bring to a branch that activates it, and compile and store its app. */
  async #addToPlan(plan: PushPlan, refName: string, commitOid: string): Promise<void> {
    const { branchSites } = this.#deps;
    if (plan.buildFollows) {
      // The build may well be coming because the commit alone would not compile.
      plan.configs.set(refName, await this.#prepareConfig(commitOid));
      return;
    }
    const [config, site] = await allChecks([this.#prepareConfig(commitOid), branchSites.compile(commitOid)]);
    plan.configs.set(refName, config);
    plan.sites.set(refName, await branchSites.store(site, plan.deployedBy));
  }

  /** Do what `plan` is made for, and keep nothing of it that did not go live. */
  async #carryOut<T>({ sites }: PushPlan, work: () => Promise<T>): Promise<T> {
    try {
      return await this.#deps.objects.whileWriting(work);
    } finally {
      this.#deps.branchSites.discardSync(sites.values());
    }
  }

  /** Move refs, activate the configuration they bring, and put the site live, all or nothing. */
  #applyRefUpdates(
    commands: readonly GitRefUpdateCommand[],
    options: { atomic?: boolean } | undefined,
    plan: PushPlan,
    effect: PushEffect,
  ): GitRefUpdateResult[] {
    const { refs, rulesStore, transactionSync } = this.#deps;
    const now = new Date().toISOString();
    try {
      return transactionSync(() => {
        const results = planRefUpdates(refs.listSync(), commands, options);
        const applied = commands.filter((_, i) => results[i]!.ok);
        effect.siteChanged = this.#moveRefsSync(applied, plan, now);

        const config = applied.flatMap(({ refName }) => plan.configs.get(refName) ?? []).at(-1);
        if (config) {
          const { indexSignatureChanged } = this.#activatePreparedConfigSync(config, plan.actor, plan.isOrgAdmin, now);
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
   * Move refs, and record what that puts live: what the plan has for the commit the site's branch is
   * at now, unless a build is to follow. Answers whether the site changed.
   */
  #moveRefsSync(moves: readonly GitRefUpdateCommand[], plan: PushPlan, now: string): boolean {
    const { refs, deploys, branchSites } = this.#deps;
    const before = deploys.liveSync();
    const followsBranch = deploys.followsBranchSync();
    const branch = servedAfter(refs, moves);
    refs.setHeadSync(headAfter(refs, moves));
    for (const { refName, newOid } of moves) {
      if (newOid === ZERO_OID) refs.deleteSync(refName);
      else refs.setSync(refName, newOid, now);
    }

    const commit = moves.find(({ refName, newOid }) => refName === branch && newOid !== ZERO_OID)?.newOid;
    const site = plan.sites.get(branch);
    const isBuildOfOthers = !followsBranch && before !== null && before.kind !== "commit";
    if (plan.buildFollows) {
      deploys.keepSync(before, now);
    } else if (commit && site) {
      branchSites.goLiveSync(site, { ref: branch, commit }, { by: plan.deployedBy, atIso: now });
    } else if (!isBuildOfOthers && refs.getSync(deploys.currentSync()?.ref ?? branch) === null) {
      deploys.clearSync();
    }
    return !isSameSite(before, deploys.liveSync());
  }

  /** Move one branch, or throw because someone else did meanwhile. */
  #moveBranch(move: GitRefUpdateCommand, plan: PushPlan, effect: PushEffect): void {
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
    replaces: string | null;
    actor: AuditActor;
  }): Promise<GitImportOutcome> {
    const { commit, replaces, actor } = input;
    const { refs, objects, deploys, legacyDeploys } = this.#deps;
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
    try {
      const moved = await this.#carryOut(plan, async () => {
        await objects.put(imported);
        await this.#addToPlan(plan, MAIN_REF, commit);
        // Someone deployed a build meanwhile.
        if (!deploys.followsBranchSync()) return false;
        this.#moveBranch(update, plan, effect);
        return true;
      });
      if (!moved) return "diverged";
      ({ orphanedCommits } = await this.#finishRefUpdates(actor, [update], effect));
    } finally {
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
    const plan = this.#newPlan({ actor, deployedBy: null, isOrgAdmin: Boolean(input.isOrgAdmin) });
    const activates = isConfigBranchRef(refName, refs.headSync(), refs.listSync().length === 0);
    const effect = noEffect();
    try {
      await this.#carryOut(plan, async () => {
        await objects.put([...files, commit]);
        if (activates) await this.#addToPlan(plan, refName, commit.oid);
        this.#moveBranch({ refName, oldOid: parent ?? ZERO_OID, newOid: commit.oid }, plan, effect);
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

/**
 * Where `HEAD` points once `commands` are applied: at the branch that starts the repository, so
 * that clones of one that has `master` and no `main` check it out.
 */
function headAfter(refs: Pick<GitRefs, "headSync" | "listSync">, commands: readonly GitRefUpdateCommand[]): string {
  const head = refs.headSync();
  if (refs.listSync().length > 0) return head;
  const branches = commands
    .filter(({ refName, newOid }) => newOid !== ZERO_OID && refName.startsWith("refs/heads/"))
    .map(({ refName }) => refName);
  return branches.length === 0 || branches.includes(head) ? head : branches[0]!;
}

/** The branch the site is served from, without a live build, once `commands` are applied. */
function servedAfter(refs: Pick<GitRefs, "headSync" | "listSync">, commands: readonly GitRefUpdateCommand[]): string {
  const names = new Set(refs.listSync().map(({ name }) => name));
  for (const { refName, newOid } of commands) {
    if (newOid === ZERO_OID) names.delete(refName);
    else names.add(refName);
  }
  return servedBranch(names, headAfter(refs, commands));
}
