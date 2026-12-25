import { isDatabaseOwner } from "@flamingo/core";
import {
  buildGitTreeFromFiles,
  collectReachableOids,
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
  ZERO_OID,
  type GitObject,
  type GitRef,
  type GitRefUpdateCommand,
  type GitRefUpdateResult,
  type GitRepoStore,
  type GitService,
} from "@flamingo/core/git";
import {
  FlamingoError,
  hasScope,
  toFlamingoError,
  type AuditActor,
  type AuthContext,
  type SiteChangeArea,
  type UsageMetric,
} from "@flamingo/protocol";
import type { AuditLogStore } from "./audit-log.ts";
import type { DatabaseBindingsStore } from "./database-bindings.ts";
import type { DbMeta, StorageQuotaReservation } from "./database-lifecycle.ts";
import type { DatabaseObjects } from "./database-objects.ts";
import type { DatabaseRulesStore } from "./database-rules.ts";
import type { DatabaseSchedulesStore } from "./database-schedules.ts";
import { GitRepoBrowser, type GitCommitChanges, type GitLogPage, type GitPathContent } from "./git-browse.ts";
import {
  isConfigBranchRef,
  prepareGitConfigFromCommit,
  readCommitFile,
  type PreparedGitConfig,
} from "./git-config-activation.ts";
import { GitObjectRows } from "./git-objects.ts";
import {
  computeGitSiteSummary,
  DEPLOY_REF,
  listGitSitePages,
  loadGitSiteIndex,
  MAIN_REF,
  readDeployManifestFromCommit,
  resolveGitSitePage,
  type DatabaseSiteSummary,
  type GitSiteIndex,
  type ResolvedSitePage,
} from "./git-site-serving.ts";
import type { PageApiStore } from "./page-apis.ts";

export type { DatabaseSiteSummary, ResolvedSitePage } from "./git-site-serving.ts";

/**
 * Per-database Git repository storage inside `DatabaseDO`.
 *
 * - `_git_refs`: refs with atomic compare-and-swap updates inside `transactionSync()`.
 * - `_git_objects`: objects <= 64 KiB stored inline in SQLite for fast commit/tree walks;
 *   larger objects stored in R2 via {@link DatabaseObjects} with per-object SSE-C encryption.
 * - `_git_meta`: symbolic `head` (default `refs/heads/main`) and last deployed commit metadata
 *   used to prevent stale deployments when multiple people or agents edit a site.
 */

export const GIT_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _git_refs (
    name TEXT PRIMARY KEY,
    oid TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS _git_objects (
    oid TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    size INTEGER NOT NULL,
    inline_body BLOB,
    object_key TEXT,
    object_key_id TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS _git_meta (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
  );
`;

const INLINE_GIT_OBJECT_MAX_BYTES = 64 * 1024;
const DEFAULT_HEAD_REF = "refs/heads/main";

export interface GitDeployInfo {
  commit: string;
  ref: string;
  deployedAt: string;
  deployedBy: string | null;
}

export interface GitRepoStatus {
  head: string;
  refs: GitRef[];
  objectCount: number;
  deploy: GitDeployInfo | null;
}

/** What moving refs did besides, filled in by the transaction that moved them. */
interface GitActivationEffect {
  indexSignatureChanged: boolean;
  configActivated: boolean;
  deployRecorded: GitDeployInfo | null;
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
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  objects: Pick<DatabaseObjects, "store" | "ref" | "newGitObject">;
  audit: Pick<AuditLogStore, "recordSync">;
  rulesStore: Pick<DatabaseRulesStore, "activateFromGitSync" | "invalidateCache">;
  pageApis: Pick<PageApiStore, "syncFromGitSync">;
  bindingsStore: Pick<DatabaseBindingsStore, "validateSource" | "syncFromGitSync">;
  schedulesStore: Pick<DatabaseSchedulesStore, "reconcileFromGitSync">;
  startIndexRebuildSync(): void;
  assertOrg(auth: AuthContext): DbMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  actorFromAuth(auth: AuthContext): AuditActor;
  getMetaValue(key: string): string | null;
  getMetaOrThrow(): DbMeta;
  ensureQuota(dbMeta: Pick<DbMeta, "orgId" | "databaseId">, neededOps: number): Promise<void>;
  chargeUsageSync(auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean): number;
  reserveStorageQuota(
    dbMeta: Pick<DbMeta, "orgId" | "databaseId">,
    neededBytes: number,
  ): Promise<StorageQuotaReservation>;
  creditStorageQuotaSync(bytes: number): void;
  recordStorageAddedSync(bytes: number): void;
  recordStorageFreedSync(bytes: number, eventId?: string): void;
  flushUsageOutbox(): Promise<{ flushed: number }>;
  setOrgDatabaseSiteInfo(
    dbMeta: Pick<DbMeta, "orgId" | "databaseId">,
    summary: DatabaseSiteSummary,
  ): Promise<void>;
  broadcastInvalidation?(areas: readonly SiteChangeArea[]): void;
}

export class DatabaseGitStore {
  readonly #deps: DatabaseGitDependencies;
  readonly #objects: GitObjectRows;
  readonly #browser: GitRepoBrowser;
  #activePuts = 0;
  #writeGeneration = 0;
  #siteIndexCache: GitSiteIndex | null = null;

  constructor(deps: DatabaseGitDependencies) {
    this.#deps = deps;
    this.#objects = new GitObjectRows(deps);
    this.#browser = new GitRepoBrowser({
      objects: this.#objects,
      headRefSync: () => this.#headRefSync(),
      listRefsSync: () => this.#listRefsSync(),
    });
  }

  /** The branch `HEAD` names, whether or not it exists. */
  #headRefSync(): string {
    return this.#getGitMetaSync("head") ?? DEFAULT_HEAD_REF;
  }

  #listRefsSync(): GitRef[] {
    return this.#deps.sql
      .exec<{ name: string; oid: string }>("SELECT name, oid FROM _git_refs ORDER BY name ASC")
      .toArray();
  }

  #getGitMetaSync(key: string): string | null {
    const row = this.#deps.sql
      .exec<{ v: string }>("SELECT v FROM _git_meta WHERE k = ?", key)
      .toArray()[0];
    return row?.v ?? null;
  }

  #setGitMetaSync(key: string, value: string): void {
    this.#deps.sql.exec("INSERT OR REPLACE INTO _git_meta (k, v) VALUES (?, ?)", key, value);
  }

  #deleteGitMetaSync(key: string): void {
    this.#deps.sql.exec("DELETE FROM _git_meta WHERE k = ?", key);
  }

  #assertReadAccess(auth: AuthContext): { dbMeta: DbMeta; hydrated: AuthContext } {
    const dbMeta = this.#deps.assertOrg(auth);
    if (!hasScope(auth, "data:read")) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "This credential lacks the 'data:read' scope to read Git repositories.", {
        details: { requiredScope: "data:read" },
      });
    }
    const hydrated = this.#deps.hydrateAuth(auth);
    return { dbMeta, hydrated };
  }

  #assertWriteAccess(auth: AuthContext, action: string): { dbMeta: DbMeta; hydrated: AuthContext } {
    const dbMeta = this.#deps.assertOrg(auth);
    if (!hasScope(auth, "data:write")) {
      throw new FlamingoError("FORBIDDEN_SCOPE", `This credential lacks the 'data:write' scope to ${action}.`, {
        details: { requiredScope: "data:write" },
      });
    }
    const hydrated = this.#deps.hydrateAuth(auth);
    if (!isDatabaseOwner(hydrated)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", `Only a database owner (or org admin) can ${action}.`, {
        hint: "Org members can clone and fetch; ask a database owner to push or grant you the 'owner' role.",
      });
    }
    return { dbMeta, hydrated };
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
  } {
    const rulesRes = this.#deps.rulesStore.activateFromGitSync(prepared.rules, actor, nowIso);
    const apisRes = this.#deps.pageApis.syncFromGitSync(prepared.apis, nowIso);
    const bindingsRes = this.#deps.bindingsStore.syncFromGitSync(prepared.bindings, nowIso);
    const schedulesRes =
      prepared.schedules !== null
        ? this.#deps.schedulesStore.reconcileFromGitSync(prepared.schedules, actor, isOrgAdmin, nowIso)
        : { changed: false };
    return {
      rulesChanged: rulesRes.changed,
      indexSignatureChanged: rulesRes.indexSignatureChanged,
      apisChanged: apisRes.changed,
      bindingsChanged: bindingsRes.changed,
      schedulesChanged: schedulesRes.changed,
    };
  }

  #repoStore(activation?: {
    preparedByRef: ReadonlyMap<string, PreparedGitConfig>;
    deployByRef: ReadonlyMap<string, { commit: string; ref: string }>;
    actor: AuditActor;
    deployedBy: string | null;
    isOrgAdmin: boolean;
    effect: GitActivationEffect;
  }): GitRepoStore {
    const deps = this.#deps;
    const setHeadSync = (ref: string) => this.#setGitMetaSync("head", ref);

    return {
      getHead: async () => this.#headRefSync(),
      listRefs: async () => this.#listRefsSync(),
      hasObject: async (oid) => this.#objects.hasSync(oid),
      readObject: (oid) => this.#objects.readObject(oid),
      putObjects: async (objects) => {
        if (objects.length === 0) return;

        // Deduplicate incoming objects and filter out already-present OIDs before reserving quota or doing R2 I/O.
        const seen = new Set<string>();
        const missing: GitObject[] = [];
        let totalNewBytes = 0;
        for (const obj of objects) {
          if (seen.has(obj.oid)) continue;
          seen.add(obj.oid);
          if (!this.#objects.hasSync(obj.oid)) {
            missing.push(obj);
            totalNewBytes += obj.content.byteLength;
          }
        }
        if (missing.length === 0) return;

        const dbMeta = deps.getMetaOrThrow();
        const reservation = await deps.reserveStorageQuota(dbMeta, totalNewBytes);
        this.#activePuts += 1;
        this.#writeGeneration += 1;
        const r2Uploaded = new Map<string, { objectKey: string; keyId: string }>();
        const duplicateR2Keys: string[] = [];

        try {
          // Write large objects (> 64 KiB) to encrypted R2 outside the SQLite transaction.
          for (const obj of missing) {
            if (obj.content.byteLength > INLINE_GIT_OBJECT_MAX_BYTES) {
              const target = await deps.objects.newGitObject(obj.oid);
              await deps.objects.store.put(target.ref, obj.content, {
                contentType: "application/octet-stream",
                sizeBytes: obj.content.byteLength,
              });
              r2Uploaded.set(obj.oid, { objectKey: target.ref.objectKey, keyId: target.keyId });
            }
          }

          const now = new Date().toISOString();
          deps.transactionSync(() => {
            reservation.assertActiveSync();
            let insertedBytes = 0;
            for (const obj of missing) {
              const r2 = r2Uploaded.get(obj.oid);
              const res = r2
                ? deps.sql.exec(
                    `INSERT OR IGNORE INTO _git_objects (oid, type, size, inline_body, object_key, object_key_id, created_at)
                     VALUES (?, ?, ?, NULL, ?, ?, ?)`,
                    obj.oid,
                    obj.type,
                    obj.content.byteLength,
                    r2.objectKey,
                    r2.keyId,
                    now,
                  )
                : deps.sql.exec(
                    `INSERT OR IGNORE INTO _git_objects (oid, type, size, inline_body, object_key, object_key_id, created_at)
                     VALUES (?, ?, ?, ?, NULL, NULL, ?)`,
                    obj.oid,
                    obj.type,
                    obj.content.byteLength,
                    obj.content.buffer.slice(obj.content.byteOffset, obj.content.byteOffset + obj.content.byteLength),
                    now,
                  );
              if (res.rowsWritten > 0) {
                insertedBytes += obj.content.byteLength;
              } else if (r2) {
                duplicateR2Keys.push(r2.objectKey);
              }
            }
            if (insertedBytes < reservation.bytes) {
              deps.creditStorageQuotaSync(reservation.bytes - insertedBytes);
            }
            if (insertedBytes > 0) {
              deps.recordStorageAddedSync(insertedBytes);
            }
          });
          reservation.commit();
        } catch (err) {
          reservation.release();
          const uploadedKeys = [...r2Uploaded.values()].map((r) => r.objectKey);
          for (let i = 0; i < uploadedKeys.length; i += 100) {
            await deps.objects.store.delete(uploadedKeys.slice(i, i + 100)).catch(() => {});
          }
          throw err;
        } finally {
          this.#activePuts -= 1;
        }

        if (duplicateR2Keys.length > 0) {
          for (let i = 0; i < duplicateR2Keys.length; i += 100) {
            await deps.objects.store.delete(duplicateR2Keys.slice(i, i + 100)).catch(() => {});
          }
        }
      },
      applyRefUpdates: async (commands: readonly GitRefUpdateCommand[], options?: { atomic?: boolean }) => {
        const now = new Date().toISOString();
        try {
          return deps.transactionSync(() => {
            const existingCount = Number(
              deps.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM _git_refs").one().c ?? 0,
            );

            if (options?.atomic) {
              for (const cmd of commands) {
                const current =
                  deps.sql
                    .exec<{ oid: string }>("SELECT oid FROM _git_refs WHERE name = ?", cmd.refName)
                    .toArray()[0]?.oid ?? ZERO_OID;
                if (current !== cmd.oldOid) {
                  return commands.map((c) => ({
                    refName: c.refName,
                    ok: false,
                    error: "atomic push failed (stale ref; run git pull --rebase)",
                  }));
                }
              }
            }

            const results: GitRefUpdateResult[] = [];
            let firstCreatedBranch: string | null = null;
            let configToActivate: PreparedGitConfig | null = null;
            let deployToRecord: { commit: string; ref: string } | null = null;

            for (const cmd of commands) {
              const current =
                deps.sql
                  .exec<{ oid: string }>("SELECT oid FROM _git_refs WHERE name = ?", cmd.refName)
                  .toArray()[0]?.oid ?? ZERO_OID;
              if (current !== cmd.oldOid) {
                results.push({
                  refName: cmd.refName,
                  ok: false,
                  error: "stale ref (non-fast-forward; run git pull --rebase)",
                });
                continue;
              }
              if (cmd.newOid === ZERO_OID) {
                deps.sql.exec("DELETE FROM _git_refs WHERE name = ?", cmd.refName);
                if (this.#getGitMetaSync("deploy_ref") === cmd.refName) {
                  this.#deleteGitMetaSync("deploy_commit");
                  this.#deleteGitMetaSync("deploy_ref");
                  this.#deleteGitMetaSync("deploy_at");
                  this.#deleteGitMetaSync("deploy_by");
                }
              } else {
                deps.sql.exec(
                  "INSERT OR REPLACE INTO _git_refs (name, oid, updated_at) VALUES (?, ?, ?)",
                  cmd.refName,
                  cmd.newOid,
                  now,
                );
                if (cmd.refName.startsWith("refs/heads/") && !firstCreatedBranch) {
                  firstCreatedBranch = cmd.refName;
                }
                const prepared = activation?.preparedByRef.get(cmd.refName);
                if (prepared && prepared.commitOid === cmd.newOid) {
                  configToActivate = prepared;
                }
                const deployEntry = activation?.deployByRef.get(cmd.refName);
                if (deployEntry && (!deployToRecord || cmd.refName === DEPLOY_REF)) {
                  deployToRecord = deployEntry;
                }
              }
              results.push({ refName: cmd.refName, ok: true });
            }

            // If the repository was empty and the initial push created a branch other than `main`
            // (e.g. `master`), point HEAD at that branch so subsequent clones check it out cleanly.
            if (existingCount === 0 && firstCreatedBranch) {
              const headTargetExists =
                deps.sql
                  .exec<{ oid: string }>("SELECT oid FROM _git_refs WHERE name = ?", this.#headRefSync())
                  .toArray().length > 0;
              if (!headTargetExists) {
                setHeadSync(firstCreatedBranch);
              }
            }

            if (activation && configToActivate) {
              const outcome = this.#activatePreparedConfigSync(
                configToActivate,
                activation.actor,
                activation.isOrgAdmin,
                now,
              );
              if (outcome.indexSignatureChanged) {
                activation.effect.indexSignatureChanged = true;
              }
              activation.effect.configActivated = true;
            }

            if (activation && deployToRecord) {
              this.#setGitMetaSync("deploy_commit", deployToRecord.commit);
              this.#setGitMetaSync("deploy_ref", deployToRecord.ref);
              this.#setGitMetaSync("deploy_at", now);
              if (activation.deployedBy) {
                this.#setGitMetaSync("deploy_by", activation.deployedBy);
              } else {
                this.#deleteGitMetaSync("deploy_by");
              }
              activation.effect.deployRecorded = {
                commit: deployToRecord.commit,
                ref: deployToRecord.ref,
                deployedAt: now,
                deployedBy: activation.deployedBy,
              };
            }

            return results;
          });
        } catch (err) {
          deps.rulesStore.invalidateCache();
          throw err;
        }
      },
    };
  }

  async gitInfoRefs(auth: AuthContext, service: GitService, gitProtocol?: string | null): Promise<GitHttpReply> {
    if (service === "git-receive-pack") {
      this.#assertWriteAccess(auth, "push to this database's Git repository");
    } else {
      this.#assertReadAccess(auth);
    }
    return handleGitInfoRefs(this.#repoStore(), service, { gitProtocol });
  }

  async gitUploadPack(auth: AuthContext, requestBody: Uint8Array, gitProtocol?: string | null): Promise<GitHttpReply> {
    this.#assertReadAccess(auth);
    return handleGitUploadPack(this.#repoStore(), requestBody, { gitProtocol });
  }

  async gitReceivePack(auth: AuthContext, requestBody: Uint8Array): Promise<GitHttpReply> {
    const { hydrated } = this.#assertWriteAccess(auth, "push to this database's Git repository");
    const actor = this.#deps.actorFromAuth(hydrated);
    const isOrgAdmin = Boolean(hydrated.member?.roles.includes("admin"));
    const existingRefCount = Number(
      this.#deps.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM _git_refs").one().c ?? 0,
    );
    const repoWasEmpty = existingRefCount === 0;
    const headRefBefore = this.#headRefSync();
    const previousDeployCommit = this.#getGitMetaSync("deploy_commit");
    const previousDeployRef = this.#getGitMetaSync("deploy_ref");
    const currentDeployRefOid =
      this.#deps.sql.exec<{ oid: string }>("SELECT oid FROM _git_refs WHERE name = ?", DEPLOY_REF).toArray()[0]?.oid ??
      null;
    const preparedByRef = new Map<string, PreparedGitConfig>();
    const deployByRef = new Map<string, { commit: string; ref: string }>();
    const activationEffect: GitActivationEffect = { indexSignatureChanged: false, configActivated: false, deployRecorded: null };
    let rejectedAny = false;

    const repoStore = this.#repoStore({
      preparedByRef,
      deployByRef,
      actor,
      deployedBy: hydrated.uid ?? null,
      isOrgAdmin,
      effect: activationEffect,
    });

    const result = await handleGitReceivePack(repoStore, requestBody, {
      validateRefUpdates: async (commands) => {
        const errors = new Map<string, string>();
        for (const cmd of commands) {
          if (cmd.newOid === ZERO_OID) continue;

          const isDeployBranch =
            cmd.refName === DEPLOY_REF ||
            cmd.refName === MAIN_REF ||
            cmd.refName === headRefBefore ||
            (repoWasEmpty && cmd.refName.startsWith("refs/heads/"));

          if (isDeployBranch) {
            const targetObj = await repoStore.readObject(cmd.newOid);
            if (!targetObj || targetObj.type !== "commit") {
              errors.set(cmd.refName, `Ref '${cmd.refName}' must point to a commit object.`);
              rejectedAny = true;
              continue;
            }
            const refIsForce =
              cmd.oldOid !== ZERO_OID && !(await isCommitAncestor(repoStore, cmd.oldOid, cmd.newOid));
            if (cmd.refName === DEPLOY_REF) {
              const manifest = await readDeployManifestFromCommit((oid) => repoStore.readObject(oid), cmd.newOid);
              const candidateCommit = manifest.sourceCommit ?? cmd.newOid;
              const isForce = manifest.force === true || refIsForce;
              if (previousDeployCommit && previousDeployCommit !== candidateCommit && !isForce) {
                if (manifest.sourceCommit) {
                  const prevWasOrphanDeploy =
                    previousDeployRef === DEPLOY_REF && previousDeployCommit === cmd.oldOid;
                  if (!prevWasOrphanDeploy && !(await isCommitAncestor(repoStore, previousDeployCommit, candidateCommit))) {
                    errors.set(
                      cmd.refName,
                      `Refusing to deploy commit '${candidateCommit.slice(0, 12)}' because currently deployed commit '${previousDeployCommit.slice(0, 12)}' is not an ancestor (run git pull --rebase or force-push).`,
                    );
                    rejectedAny = true;
                    continue;
                  }
                } else if (
                  previousDeployRef === DEPLOY_REF &&
                  !(await isCommitAncestor(repoStore, previousDeployCommit, candidateCommit))
                ) {
                  errors.set(
                    cmd.refName,
                    `Refusing to deploy commit '${candidateCommit.slice(0, 12)}' because currently deployed commit '${previousDeployCommit.slice(0, 12)}' is not an ancestor (force-push to override).`,
                  );
                  rejectedAny = true;
                  continue;
                }
              }
              deployByRef.set(cmd.refName, { commit: candidateCommit, ref: cmd.refName });
            } else {
              const candidateCommit = cmd.newOid;
              if (previousDeployCommit && previousDeployCommit !== candidateCommit && !refIsForce) {
                const prevWasOrphanDeploy =
                  previousDeployRef === DEPLOY_REF && previousDeployCommit === currentDeployRefOid;
                if (!prevWasOrphanDeploy && !(await isCommitAncestor(repoStore, previousDeployCommit, candidateCommit))) {
                  errors.set(
                    cmd.refName,
                    `Refusing to push commit '${candidateCommit.slice(0, 12)}' because currently deployed commit '${previousDeployCommit.slice(0, 12)}' is not an ancestor (run git pull --rebase or force-push).`,
                  );
                  rejectedAny = true;
                  continue;
                }
              }
              deployByRef.set(cmd.refName, { commit: candidateCommit, ref: cmd.refName });
            }
          }

          if (!isConfigBranchRef(cmd.refName, headRefBefore, repoWasEmpty)) continue;
          try {
            const prepared = await this.#prepareConfig(repoStore, cmd.newOid);
            preparedByRef.set(cmd.refName, prepared);
          } catch (err) {
            const flg = toFlamingoError(err);
            errors.set(cmd.refName, flg.message);
            rejectedAny = true;
          }
        }
        return errors;
      },
    });

    const { orphanedCommits } = await this.#finishRefUpdates(repoStore, actor, result.updatedRefs, activationEffect);
    const shouldGc = rejectedAny || orphanedCommits;
    if (shouldGc) await this.#collectGarbage();
    return { contentType: result.contentType, body: result.body };
  }

  /**
   * What follows every push once its refs moved: rebuild changed indexes, audit it, and tell the
   * organization and open pages. `orphanedCommits`: a ref no longer reaches what it did, so there
   * may be objects to collect.
   */
  async #finishRefUpdates(
    repoStore: GitRepoStore,
    actor: AuditActor,
    updatedRefs: readonly GitRefUpdateCommand[],
    effect: GitActivationEffect,
  ): Promise<{ orphanedCommits: boolean }> {
    if (effect.indexSignatureChanged) this.#deps.startIndexRebuildSync();
    if (updatedRefs.length === 0) return { orphanedCommits: false };

    const dbMeta = this.#deps.getMetaOrThrow();
    this.#deps.transactionSync(() => {
      this.#deps.audit.recordSync({
        action: "git.push",
        resourceType: "git",
        resourceId: dbMeta.databaseId,
        resourceName: dbMeta.name,
        actor,
        details: {
          refs: updatedRefs.map((r) => ({ ref: r.refName, oldOid: r.oldOid, newOid: r.newOid })),
        },
      });
    });

    let siteRefTouched = false;
    let orphanedCommits = false;
    const headRef = this.#headRefSync();
    for (const r of updatedRefs) {
      if (r.refName === DEPLOY_REF || r.refName === MAIN_REF || r.refName === headRef) siteRefTouched = true;
      if (
        r.newOid === ZERO_OID ||
        (r.oldOid !== ZERO_OID && !(await isCommitAncestor(repoStore, r.oldOid, r.newOid)))
      ) {
        orphanedCommits = true;
      }
    }
    if (siteRefTouched) {
      this.#siteIndexCache = null;
      await this.syncSiteSummaryToOrg(dbMeta);
    }
    this.#deps.broadcastInvalidation?.([
      "git",
      "audit",
      ...(siteRefTouched ? (["site"] as const) : []),
      ...(siteRefTouched || effect.configActivated ? (["meta"] as const) : []),
      ...(effect.configActivated ? (["rules", "bindings", "schedules"] as const) : []),
    ]);
    return { orphanedCommits };
  }

  #prepareConfig(repoStore: GitRepoStore, commitOid: string): Promise<PreparedGitConfig> {
    return prepareGitConfigFromCommit(
      {
        readObject: (oid) => repoStore.readObject(oid),
        validateBindingSource: (name, data) => this.#deps.bindingsStore.validateSource(name, data),
      },
      commitOid,
    );
  }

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
    const store = this.#repoStore();
    const refs = new Map((await store.listRefs()).map((ref) => [ref.name, ref.oid]));
    const main = refs.get(MAIN_REF) ?? null;
    if (main && (await isCommitAncestor(store, commit, main))) return "current";
    // The site serves a deployment, or another branch, of someone's own.
    if (refs.has(DEPLOY_REF) || (!main && refs.size > 0)) return "diverged";

    const objects = await parsePackfile(input.pack);
    const packed = new Map(objects.map((object) => [object.oid, object]));
    if (main && main !== replaces) {
      const descends = await isCommitAncestor({ readObject: async (oid) => packed.get(oid) ?? null }, main, commit);
      if (!descends) return "diverged";
    }

    await store.putObjects(objects);
    const effect: GitActivationEffect = { indexSignatureChanged: false, configActivated: false, deployRecorded: null };
    const update: GitRefUpdateCommand = { refName: MAIN_REF, oldOid: main ?? ZERO_OID, newOid: commit };
    let orphanedCommits = true;
    try {
      const activating = this.#repoStore({
        preparedByRef: new Map([[MAIN_REF, await this.#prepareConfig(store, commit)]]),
        deployByRef: new Map([[MAIN_REF, { commit, ref: MAIN_REF }]]),
        actor,
        deployedBy: null,
        isOrgAdmin: false,
        effect,
      });
      const [result] = await activating.applyRefUpdates([update], { atomic: true });
      if (!result?.ok) {
        throw new FlamingoError("VERSION_CONFLICT", `'${MAIN_REF}' moved while '${commit}' was being imported.`);
      }
      ({ orphanedCommits } = await this.#finishRefUpdates(store, actor, [update], effect));
    } finally {
      if (orphanedCommits) await this.#collectGarbage();
    }
    return "imported";
  }

  /** A file of the commit `refs/heads/main` is at, as text (`null` when there is none). */
  async readMainFile(path: string): Promise<string | null> {
    const store = this.#repoStore();
    const main = (await store.listRefs()).find((ref) => ref.name === MAIN_REF);
    return main ? readCommitFile((oid) => store.readObject(oid), main.oid, path) : null;
  }

  async #collectGarbage(): Promise<void> {
    await this.gcUnreferencedObjects().catch((err: unknown) => {
      console.error("Opportunistic Git object GC failed:", err);
    });
  }

  #collectRootOidsSync(): string[] {
    const roots = new Set<string>();
    const refRows = this.#deps.sql
      .exec<{ oid: string }>("SELECT oid FROM _git_refs")
      .toArray();
    for (const row of refRows) {
      if (isValidOid(row.oid)) roots.add(row.oid);
    }
    const deployCommit = this.#getGitMetaSync("deploy_commit");
    if (deployCommit && isValidOid(deployCommit)) {
      roots.add(deployCommit);
    }
    return [...roots].sort();
  }

  /**
   * Walk reachable Git objects from all current `_git_refs` (plus `deploy_commit` if set),
   * delete unreferenced `_git_objects` rows and their R2 objects, and release their storage quota bytes.
   */
  async gcUnreferencedObjects(): Promise<{ deletedObjects: number; freedBytes: number }> {
    if (this.#activePuts > 0) return { deletedObjects: 0, freedBytes: 0 };

    const startGeneration = this.#writeGeneration;
    const startRoots = this.#collectRootOidsSync();
    const startRootsKey = startRoots.join(",");

    const graphReader = { readObject: (oid: string) => this.#objects.readGraphObject(oid) };
    const reachable =
      startRoots.length > 0
        ? await collectReachableOids(graphReader, startRoots, { maxObjects: 200_000 })
        : new Set<string>();

    const { deletedObjects, freedBytes, r2Keys } = this.#deps.transactionSync(() => {
      // Bail if a concurrent push wrote objects or updated refs while we walked the graph.
      if (this.#activePuts > 0 || this.#writeGeneration !== startGeneration) {
        return { deletedObjects: 0, freedBytes: 0, r2Keys: [] as string[] };
      }
      const currentRootsKey = this.#collectRootOidsSync().join(",");
      if (currentRootsKey !== startRootsKey) {
        return { deletedObjects: 0, freedBytes: 0, r2Keys: [] as string[] };
      }

      const allObjects = this.#deps.sql
        .exec<{ oid: string; size: number; object_key: string | null }>(
          "SELECT oid, size, object_key FROM _git_objects",
        )
        .toArray();

      const deadOids: string[] = [];
      const deadR2Keys: string[] = [];
      let totalFreedBytes = 0;

      for (const row of allObjects) {
        if (!reachable.has(row.oid)) {
          deadOids.push(row.oid);
          totalFreedBytes += Math.max(0, Number(row.size));
          if (row.object_key) deadR2Keys.push(row.object_key);
        }
      }

      if (deadOids.length === 0) {
        return { deletedObjects: 0, freedBytes: 0, r2Keys: [] as string[] };
      }

      for (let i = 0; i < deadOids.length; i += 500) {
        this.#deps.sql.exec(
          "DELETE FROM _git_objects WHERE oid IN (SELECT value FROM json_each(?))",
          JSON.stringify(deadOids.slice(i, i + 500)),
        );
      }

      if (totalFreedBytes > 0) {
        this.#deps.recordStorageFreedSync(totalFreedBytes);
      }

      return { deletedObjects: deadOids.length, freedBytes: totalFreedBytes, r2Keys: deadR2Keys };
    });

    for (let i = 0; i < r2Keys.length; i += 100) {
      await this.#deps.objects.store.delete(r2Keys.slice(i, i + 100));
    }
    if (freedBytes > 0) {
      await this.#deps.flushUsageOutbox().catch(() => {});
    }

    return { deletedObjects, freedBytes };
  }

  async getGitStatus(auth: AuthContext): Promise<GitRepoStatus> {
    this.#assertReadAccess(auth);
    const head = this.#headRefSync();
    const refs = this.#listRefsSync();
    const objectCount = Number(
      this.#deps.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM _git_objects").one().c ?? 0,
    );
    const deployCommit = this.#getGitMetaSync("deploy_commit");
    const deploy: GitDeployInfo | null = deployCommit
      ? {
          commit: deployCommit,
          ref: this.#getGitMetaSync("deploy_ref") ?? head,
          deployedAt: this.#getGitMetaSync("deploy_at") ?? "",
          deployedBy: this.#getGitMetaSync("deploy_by"),
        }
      : null;
    return { head, refs, objectCount, deploy };
  }

  /* ----------------------------- Browsing (whoever may clone may browse) ----------------------------- */

  async readGitPath(auth: AuthContext, input: { revision?: string; path: string }): Promise<GitPathContent> {
    this.#assertReadAccess(auth);
    return this.#browser.readPath(input);
  }

  async readGitLog(auth: AuthContext, input: { revision?: string; cursor?: string; limit?: number }): Promise<GitLogPage> {
    this.#assertReadAccess(auth);
    return this.#browser.log(input);
  }

  async readGitChanges(auth: AuthContext, revision: string): Promise<GitCommitChanges> {
    this.#assertReadAccess(auth);
    return this.#browser.readChanges(revision);
  }

  /* ----------------------------- Git-Backed Site Serving ----------------------------- */

  async #getSiteIndex(): Promise<GitSiteIndex | null> {
    const repoStore = this.#repoStore();
    const index = await loadGitSiteIndex(
      {
        sql: this.#deps.sql,
        getHeadRefSync: () => this.#headRefSync(),
        readObject: (oid) => repoStore.readObject(oid),
      },
      this.#siteIndexCache,
    );
    this.#siteIndexCache = index;
    return index;
  }

  async resolveSitePage(auth: AuthContext, rawRoute: string): Promise<ResolvedSitePage | null> {
    const repoStore = this.#repoStore();
    const index = await this.#getSiteIndex();
    return resolveGitSitePage(
      {
        sql: this.#deps.sql,
        objects: this.#deps.objects,
        getHeadRefSync: () => this.#headRefSync(),
        readObject: (oid) => repoStore.readObject(oid),
        assertOrg: this.#deps.assertOrg,
        hydrateAuth: this.#deps.hydrateAuth,
        ensureQuota: this.#deps.ensureQuota,
        chargeUsageSync: this.#deps.chargeUsageSync,
      },
      index,
      auth,
      rawRoute,
    );
  }

  async computeSiteSummary(): Promise<DatabaseSiteSummary> {
    if (!this.#deps.getMetaValue("database_id")) {
      return { hasSite: false, siteRoute: null, siteUpdatedAt: null, siteRevision: null };
    }
    const index = await this.#getSiteIndex();
    return computeGitSiteSummary(index);
  }

  async getSiteSummary(): Promise<DatabaseSiteSummary> {
    const summary = await this.computeSiteSummary();
    return summary.siteRoute === "/" ? summary : { ...summary, siteRoute: null };
  }

  async siteEntryRoute(): Promise<string | null> {
    const summary = await this.computeSiteSummary();
    return summary.siteRoute;
  }

  async listSitePages(): Promise<Array<{ route: string; contentType: string }>> {
    const index = await this.#getSiteIndex();
    return listGitSitePages(index);
  }

  async syncSiteSummaryToOrg(meta: Pick<DbMeta, "orgId" | "databaseId">): Promise<void> {
    const summary = await this.getSiteSummary();
    try {
      await this.#deps.setOrgDatabaseSiteInfo(meta, summary);
    } catch (err) {
      if (toFlamingoError(err).code !== "NOT_FOUND") {
        throw err;
      }
    }
  }

  /**
   * Commit a flat map of files directly into this database's Git repository (used for
   * internal site seeding and database copies). Stores blobs/trees/commit via the normal quota-checked
   * Git object store, advances `ref` (default `refs/heads/main`), and refreshes the OrgDO summary.
   */
  async commitSiteFiles(input: {
    ref?: string;
    files: ReadonlyMap<string, Uint8Array | string> | Readonly<Record<string, Uint8Array | string>>;
    message?: string;
    syncOrg?: boolean;
    actor?: AuditActor;
    isOrgAdmin?: boolean;
  }): Promise<{ commitOid: string; treeOid: string }> {
    const refName = input.ref ?? MAIN_REF;
    const { rootTreeOid, objects } = buildGitTreeFromFiles(input.files);
    const existingRefCount = Number(
      this.#deps.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM _git_refs").one().c ?? 0,
    );
    const headRef = this.#headRefSync();
    const existingRef = this.#deps.sql
      .exec<{ oid: string }>("SELECT oid FROM _git_refs WHERE name = ?", refName)
      .toArray()[0]?.oid;
    const commit = createGitCommit({
      tree: rootTreeOid,
      parents: existingRef && isValidOid(existingRef) ? [existingRef] : [],
      message: input.message ?? "Seed hosted site",
    });

    const repoStore = this.#repoStore();
    await repoStore.putObjects([...objects, commit]);

    const shouldActivate = isConfigBranchRef(refName, headRef, existingRefCount === 0);
    let prepared: PreparedGitConfig | null = null;
    if (shouldActivate) {
      try {
        prepared = await this.#prepareConfig(repoStore, commit.oid);
      } catch (err) {
        await this.gcUnreferencedObjects().catch(() => {});
        throw err;
      }
    }

    const now = new Date().toISOString();
    const actor: AuditActor = input.actor ?? { id: null, type: "system", source: "system" };
    let indexSignatureChanged = false;
    try {
      this.#deps.transactionSync(() => {
        this.#deps.sql.exec(
          "INSERT OR REPLACE INTO _git_refs (name, oid, updated_at) VALUES (?, ?, ?)",
          refName,
          commit.oid,
          now,
        );
        if (prepared) {
          const outcome = this.#activatePreparedConfigSync(
            prepared,
            actor,
            Boolean(input.isOrgAdmin),
            now,
          );
          indexSignatureChanged = outcome.indexSignatureChanged;
        }
      });
    } catch (err) {
      this.#deps.rulesStore.invalidateCache();
      throw err;
    }
    this.#siteIndexCache = null;

    if (indexSignatureChanged) {
      this.#deps.startIndexRebuildSync();
    }

    if (input.syncOrg !== false) {
      const dbMeta = this.#deps.getMetaOrThrow();
      await this.syncSiteSummaryToOrg(dbMeta);
    }
    return { commitOid: commit.oid, treeOid: rootTreeOid };
  }

  async #exportRefTree(
    refName: string,
    commitOid: string,
  ): Promise<{ ref: string; files: Array<{ path: string; body: Uint8Array }> } | null> {
    const repoStore = this.#repoStore();
    const commitObj = await repoStore.readObject(commitOid);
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
      const treeObj = await repoStore.readObject(next.treeOid);
      if (!treeObj || treeObj.type !== "tree") continue;
      for (const entry of parseTreeObject(treeObj.content)) {
        const entryPath = next.prefix ? `${next.prefix}/${entry.name}` : entry.name;
        if (isTreeMode(entry.mode)) {
          stack.push({ treeOid: entry.oid, prefix: entryPath });
        } else if (isFileMode(entry.mode)) {
          const blob = await repoStore.readObject(entry.oid);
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

  /**
   * Export the active Git repository trees (`refs/heads/main` / `HEAD` first for config activation,
   * then `refs/flamingo/deploy` if present for compiled static assets) for database copying.
   */
  async exportSiteSnapshots(): Promise<Array<{ ref: string; files: Array<{ path: string; body: Uint8Array }> }>> {
    const headRef = this.#headRefSync();
    const orderedRefs = [...new Set([MAIN_REF, ...(headRef !== MAIN_REF ? [headRef] : []), DEPLOY_REF])];
    const snapshots: Array<{ ref: string; files: Array<{ path: string; body: Uint8Array }> }> = [];
    for (const ref of orderedRefs) {
      const row = this.#deps.sql
        .exec<{ oid: string }>("SELECT oid FROM _git_refs WHERE name = ?", ref)
        .toArray()[0];
      if (!row || !isValidOid(row.oid)) continue;
      const snap = await this.#exportRefTree(ref, row.oid);
      if (snap) snapshots.push(snap);
    }
    return snapshots;
  }

  /** Delete any R2-backed Git objects before purging the database's SQLite rows. */
  async purgeAllGitObjects(): Promise<void> {
    const keys = this.#deps.sql
      .exec<{ object_key: string }>("SELECT object_key FROM _git_objects WHERE object_key IS NOT NULL")
      .toArray()
      .map((r) => r.object_key);
    for (let i = 0; i < keys.length; i += 100) {
      await this.#deps.objects.store.delete(keys.slice(i, i + 100));
    }
  }

  /** Clear all Git SQLite tables inside `purgeAllData`'s transaction. */
  purgeSync(): void {
    this.#siteIndexCache = null;
    this.#deps.sql.exec(`
      DELETE FROM _git_refs;
      DELETE FROM _git_objects;
      DELETE FROM _git_meta;
    `);
  }
}
