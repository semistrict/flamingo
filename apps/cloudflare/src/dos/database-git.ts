import { isDatabaseOwner } from "@flamingo/core";
import {
  handleGitInfoRefs,
  handleGitReceivePack,
  handleGitUploadPack,
  isCommitAncestor,
  isValidOid,
  ZERO_OID,
  type GitObject,
  type GitObjectType,
  type GitRef,
  type GitRefUpdateCommand,
  type GitRefUpdateResult,
  type GitRepoStore,
  type GitService,
} from "@flamingo/core/git";
import { FlamingoError, hasScope, type AuditActor, type AuthContext } from "@flamingo/protocol";
import type { AuditLogStore } from "./audit-log.ts";
import type { DbMeta } from "./database-lifecycle.ts";
import type { DatabaseObjects } from "./database-objects.ts";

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

export interface GitHttpReply {
  contentType: string;
  body: Uint8Array;
}

export interface DatabaseGitDependencies {
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  objects: Pick<DatabaseObjects, "store" | "ref" | "newGitObject">;
  audit: Pick<AuditLogStore, "recordSync">;
  assertOrg(auth: AuthContext): DbMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  actorFromAuth(auth: AuthContext): AuditActor;
}

type GitObjectRow = {
  oid: string;
  type: GitObjectType;
  size: number;
  inline_body: ArrayBuffer | null;
  object_key: string | null;
  object_key_id: string | null;
};

function bytesFromBody(body: ArrayBuffer | ArrayBufferView): Uint8Array {
  return body instanceof ArrayBuffer
    ? new Uint8Array(body)
    : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
}

export class DatabaseGitStore {
  readonly #deps: DatabaseGitDependencies;

  constructor(deps: DatabaseGitDependencies) {
    this.#deps = deps;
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

  #assertReadAccess(auth: AuthContext): { dbMeta: DbMeta; hydrated: AuthContext } {
    const dbMeta = this.#deps.assertOrg(auth);
    if (!hasScope(auth, "data:read")) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "This credential lacks the 'data:read' scope to clone or fetch Git repos.", {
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

  #repoStore(): GitRepoStore {
    const deps = this.#deps;
    const getHeadSync = () => this.#getGitMetaSync("head") ?? DEFAULT_HEAD_REF;
    const setHeadSync = (ref: string) => this.#setGitMetaSync("head", ref);

    return {
      getHead: async () => getHeadSync(),
      listRefs: async () =>
        deps.sql
          .exec<{ name: string; oid: string }>("SELECT name, oid FROM _git_refs ORDER BY name ASC")
          .toArray(),
      hasObject: async (oid) =>
        deps.sql
          .exec<{ oid: string }>("SELECT oid FROM _git_objects WHERE oid = ?", oid)
          .toArray().length > 0,
      readObject: async (oid): Promise<GitObject | null> => {
        const row = deps.sql
          .exec<GitObjectRow>(
            "SELECT oid, type, size, inline_body, object_key, object_key_id FROM _git_objects WHERE oid = ?",
            oid,
          )
          .toArray()[0];
        if (!row) return null;
        if (row.inline_body !== null) {
          return { oid: row.oid, type: row.type, content: bytesFromBody(row.inline_body) };
        }
        if (row.object_key) {
          const ref = await deps.objects.ref({
            object_key: row.object_key,
            object_key_id: row.object_key_id,
          });
          const stored = await deps.objects.store.get(ref);
          if (!stored?.body) return null;
          const buf = new Uint8Array(await new Response(stored.body).arrayBuffer());
          return { oid: row.oid, type: row.type, content: buf };
        }
        return null;
      },
      putObjects: async (objects) => {
        if (objects.length === 0) return;

        // Filter out already-present objects before doing any R2 I/O.
        const missing: GitObject[] = [];
        for (const obj of objects) {
          const exists =
            deps.sql
              .exec<{ oid: string }>("SELECT oid FROM _git_objects WHERE oid = ?", obj.oid)
              .toArray().length > 0;
          if (!exists) missing.push(obj);
        }
        if (missing.length === 0) return;

        // Write large objects (> 64 KiB) to encrypted R2 outside the SQLite transaction.
        const r2Uploaded = new Map<string, { objectKey: string; keyId: string }>();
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
          for (const obj of missing) {
            const r2 = r2Uploaded.get(obj.oid);
            if (r2) {
              deps.sql.exec(
                `INSERT OR IGNORE INTO _git_objects (oid, type, size, inline_body, object_key, object_key_id, created_at)
                 VALUES (?, ?, ?, NULL, ?, ?, ?)`,
                obj.oid,
                obj.type,
                obj.content.byteLength,
                r2.objectKey,
                r2.keyId,
                now,
              );
            } else {
              deps.sql.exec(
                `INSERT OR IGNORE INTO _git_objects (oid, type, size, inline_body, object_key, object_key_id, created_at)
                 VALUES (?, ?, ?, ?, NULL, NULL, ?)`,
                obj.oid,
                obj.type,
                obj.content.byteLength,
                obj.content.buffer.slice(obj.content.byteOffset, obj.content.byteOffset + obj.content.byteLength),
                now,
              );
            }
          }
        });
      },
      applyRefUpdates: async (commands: readonly GitRefUpdateCommand[], options?: { atomic?: boolean }) => {
        const now = new Date().toISOString();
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
            }
            results.push({ refName: cmd.refName, ok: true });
          }

          // If the repository was empty and the initial push created a branch other than `main`
          // (e.g. `master`), point HEAD at that branch so subsequent clones check it out cleanly.
          if (existingCount === 0 && firstCreatedBranch) {
            const headTargetExists =
              deps.sql
                .exec<{ oid: string }>("SELECT oid FROM _git_refs WHERE name = ?", getHeadSync())
                .toArray().length > 0;
            if (!headTargetExists) {
              setHeadSync(firstCreatedBranch);
            }
          }

          return results;
        });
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
    const { dbMeta, hydrated } = this.#assertWriteAccess(auth, "push to this database's Git repository");
    const result = await handleGitReceivePack(this.#repoStore(), requestBody);
    if (result.updatedRefs.length > 0) {
      this.#deps.transactionSync(() => {
        this.#deps.audit.recordSync({
          action: "git.push",
          resourceType: "git",
          resourceId: dbMeta.databaseId,
          resourceName: dbMeta.name,
          actor: this.#deps.actorFromAuth(hydrated),
          details: {
            refs: result.updatedRefs.map((r) => ({
              ref: r.refName,
              oldOid: r.oldOid,
              newOid: r.newOid,
            })),
          },
        });
      });
    }
    return { contentType: result.contentType, body: result.body };
  }

  async getGitStatus(auth: AuthContext): Promise<GitRepoStatus> {
    this.#assertReadAccess(auth);
    const head = this.#getGitMetaSync("head") ?? DEFAULT_HEAD_REF;
    const refs = this.#deps.sql
      .exec<{ name: string; oid: string }>("SELECT name, oid FROM _git_refs ORDER BY name ASC")
      .toArray();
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

  /**
   * Stamp the deployed Git commit SHA on the database after publishing compiled output.
   * Rejects stale commits (where the previously deployed commit is not an ancestor of `commit`)
   * with `VERSION_CONFLICT` unless `force: true` is specified.
   */
  async recordGitDeploy(
    auth: AuthContext,
    input: { commit: string; ref?: string; force?: boolean },
  ): Promise<GitDeployInfo> {
    const { dbMeta, hydrated } = this.#assertWriteAccess(auth, "record a Git deployment");
    const commit = input.commit.trim().toLowerCase();
    if (!isValidOid(commit)) {
      throw new FlamingoError("INVALID_QUERY", `Invalid Git commit SHA '${input.commit}'. Expected a 40-character hex SHA-1.`);
    }

    const repoStore = this.#repoStore();
    const head = this.#getGitMetaSync("head") ?? DEFAULT_HEAD_REF;
    const ref = input.ref?.trim() || head;

    const objectCount = Number(
      this.#deps.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM _git_objects").one().c ?? 0,
    );
    if (objectCount > 0 && !(await repoStore.hasObject(commit))) {
      throw new FlamingoError(
        "NOT_FOUND",
        `Commit '${commit}' is not present in this database's Git repository.`,
        {
          details: { commit, ref },
          hint: "Push your commit to the database's Git remote first (`git push`), or run `npx @semistrict/flamingo deploy`.",
        },
      );
    }

    const previousCommit = this.#getGitMetaSync("deploy_commit");
    if (previousCommit && previousCommit !== commit && !input.force) {
      const isDescendant = await isCommitAncestor(repoStore, previousCommit, commit);
      if (!isDescendant) {
        throw new FlamingoError(
          "VERSION_CONFLICT",
          `Refusing to deploy commit '${commit.slice(0, 12)}' because currently deployed commit '${previousCommit.slice(0, 12)}' is not an ancestor.`,
          {
            details: { commit, currentDeployCommit: previousCommit, ref },
            hint: "Pull and rebase onto the latest changes (`git pull --rebase`), then re-deploy. Pass --force to override intentionally (e.g. rollback).",
          },
        );
      }
    }

    const deployedAt = new Date().toISOString();
    const deployedBy = hydrated.uid ?? null;

    this.#deps.transactionSync(() => {
      this.#setGitMetaSync("deploy_commit", commit);
      this.#setGitMetaSync("deploy_ref", ref);
      this.#setGitMetaSync("deploy_at", deployedAt);
      if (deployedBy) this.#setGitMetaSync("deploy_by", deployedBy);
      this.#deps.audit.recordSync({
        action: "git.deploy",
        resourceType: "git",
        resourceId: dbMeta.databaseId,
        resourceName: dbMeta.name,
        actor: this.#deps.actorFromAuth(hydrated),
        details: {
          commit,
          ref,
          ...(previousCommit ? { previousCommit } : {}),
          ...(input.force ? { force: true } : {}),
        },
      });
    });

    return { commit, ref, deployedAt, deployedBy };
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
    this.#deps.sql.exec(`
      DELETE FROM _git_refs;
      DELETE FROM _git_objects;
      DELETE FROM _git_meta;
    `);
  }
}
