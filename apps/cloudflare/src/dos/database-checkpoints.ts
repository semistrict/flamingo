import {
  createId,
  FlamingoError,
  RESTORE_WINDOW_DAYS,
  RESTORE_WINDOW_MS,
  type AuditActor,
  type AuthContext,
  type CheckpointRecord,
  type InboxDetailValue,
  type InboxEventKind,
} from "@flamingo/protocol";
import { isDatabaseOwner } from "@flamingo/core";
import type { AuditLogStore } from "./audit-log.ts";
import { CHECKPOINT_PARTS_TABLE_SQL, CheckpointParts } from "./checkpoint-parts.ts";
import type { ColumnCodec, DataCodec } from "./data-codec.ts";
import type { DatabaseAssetsStore } from "./database-assets.ts";
import type { DatabaseIndexes } from "./database-indexes.ts";
import { LEGACY_KEY_ID } from "./database-keyring.ts";
import type { DatabaseLiveQuery } from "./database-live-query.ts";
import { STORAGE_LEASE_V2_META_KEY } from "./database-lifecycle.ts";
import type { DatabasePageSlugsStore } from "./database-page-slugs.ts";
import { INHERITED_ACCESS_GEN_META_KEY } from "./database-roles.ts";
import { bumpAccessResyncSeqSync } from "./live-query/types.ts";
import type { IndexRebuild } from "./index-rebuild.ts";
import type { PlainRecordRow, RecordStore } from "./record-store.ts";

export const CHECKPOINTS_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _checkpoints (
    checkpoint_id TEXT PRIMARY KEY,
    bookmark TEXT NOT NULL,
    label TEXT,
    -- The snapshot, in checkpoints taken before snapshots were stored in parts (_checkpoint_parts).
    snapshot_json TEXT,
    created_at TEXT NOT NULL,
    -- The database's encryption at the checkpoint's bookmark (CheckpointEncryption; NULL: not recorded).
    encryption_state TEXT
  );

  ${CHECKPOINT_PARTS_TABLE_SQL}
`;

/** Columns added to `_checkpoints` after its first version: `[table, column, type]`. */
export const CHECKPOINT_COLUMN_MIGRATIONS: ReadonlyArray<readonly [string, string, string]> = [
  ["_checkpoints", "encryption_state", "TEXT"],
];

/** What a checkpoint stores (plain-text parts; legacy sealed values remain readable). */
export interface CheckpointSnapshot {
  /** Plaintext bodies, whatever form they were stored in. */
  records: PlainRecordRow[];
  refs: Array<Record<string, SqlStorageValue>>;
  rules: Array<Record<string, SqlStorageValue>>;
  dbRoles: Array<Record<string, SqlStorageValue>>;
  /** Absent in checkpoints taken before `$secret` fields existed. */
  secrets?: Array<Record<string, SqlStorageValue>>;
  apiConnections?: Array<Record<string, SqlStorageValue>>;
  /** Absent in checkpoints taken before `_page_slug_aliases` existed. */
  pageSlugAliases?: Array<Record<string, SqlStorageValue>>;
}

/** What a rollback did; `restart`: a restore is armed, and happens when the object restarts. */
export interface RollbackResult {
  restored: true;
  checkpointId: string;
  bookmark: string;
  label: string | null;
  restart: boolean;
}

export interface DatabaseCheckpointsMeta {
  orgId: string;
  databaseId: string;
  name: string;
}

export interface RecentCheckpointSummary {
  checkpointId: string;
  bookmark: string;
  label: string | null;
  createdAt: string;
}

export interface DatabaseCheckpointsDependencies {
  /** Durable Object SQLite, transaction, and PITR bookmark primitives only (never full ctx or DatabaseDO). */
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  getCurrentBookmark(): Promise<string>;
  onNextSessionRestoreBookmark(bookmark: string): Promise<string>;
  /** Data codec for `_checkpoints` and `_checkpoint_parts` (reads plain text and legacy sealed BLOBs). */
  codec: Pick<DataCodec, "column">;
  /** Existing DO sub-stores touched by snapshot capture, restore, and rollback notification. */
  records: Pick<RecordStore, "plainRowsSync" | "deleteAllSync" | "restoreSync">;
  indexes: Pick<DatabaseIndexes, "snapshotRefsSync" | "clearRefsSync" | "restoreRefsSync">;
  pageSlugs: Pick<DatabasePageSlugsStore, "snapshotAliasesSync" | "purgeSync" | "restoreAliasesSync">;
  indexRebuild: Pick<IndexRebuild, "resetSync">;
  assetsStore: Pick<DatabaseAssetsStore, "recountAssetReferencesSync">;
  liveQuery: Pick<DatabaseLiveQuery, "closeAllSocketsForRollback" | "broadcastInvalidation">;
  audit: Pick<AuditLogStore, "recordSync">;
  /** Narrow DatabaseDO auth, rules, scheduling, activity, and OrgDO sync callbacks. */
  assertOrg(auth: AuthContext): DatabaseCheckpointsMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  actorFromAuth(auth: AuthContext): AuditActor;
  invalidateRulesCache(): void;
  retireDeveloperRoleSync(): void;
  startIndexRebuildSync(): void;
  scheduleRoleSync(runAt: number): void;
  beginRestoreRollback(): Promise<number>;
  endRestoreRollback(): void;
  discardStorageLeaseSync(): number;
  discardOpsLeaseSync(): number;
  flushUsageOutbox(): Promise<{ flushed: number }>;
  clearConnectionGrants(meta: DatabaseCheckpointsMeta): Promise<void>;
  syncSiteSummaryToOrg(meta: DatabaseCheckpointsMeta): Promise<void>;
  resetDatabaseSiteInfo(meta: DatabaseCheckpointsMeta): Promise<void>;
  emitActivity(
    meta: DatabaseCheckpointsMeta,
    auth: AuthContext,
    input: {
      kind: InboxEventKind;
      title: string;
      href?: string | null;
      details?: Record<string, InboxDetailValue>;
      nowIso?: string;
    },
  ): Promise<void>;
}

/**
 * Refuse a checkpoint older than the restore window: the platform no longer holds its bookmark, and
 * what must outlive a restorable checkpoint (an orphaned file's object, for one) is kept only that
 * long, so restoring it (as the local snapshot fallback could) would name objects deleted since.
 */
function assertWithinRestoreWindow(checkpointId: string, createdAt: string, now: number): void {
  if (now - Date.parse(createdAt) <= RESTORE_WINDOW_MS) return;
  throw new FlamingoError(
    "INVALID_QUERY",
    `Checkpoint '${checkpointId}' was taken on ${createdAt}, more than ${RESTORE_WINDOW_DAYS} days ago; databases can be rolled back ${RESTORE_WINDOW_DAYS} days at most.`,
    {
      details: { checkpointId, createdAt, restoreWindowDays: RESTORE_WINDOW_DAYS, reason: "checkpoint_expired" },
      hint: `Roll back to a checkpoint taken within the last ${RESTORE_WINDOW_DAYS} days, or write the documents you need back by hand.`,
    },
  );
}

/**
 * PITR checkpoints and rollback sub-store for `DatabaseDO`.
 * Owns `_checkpoints`, `_checkpoint_parts`, the armed-restore flag, snapshot capture/restore,
 * and rollback audit/activity recording behind narrow explicit dependencies.
 */
export class DatabaseCheckpointsStore {
  private readonly checkpointParts: CheckpointParts;
  private readonly checkpointLabel: ColumnCodec;
  private readonly checkpointSnapshot: ColumnCodec;
  /**
   * A point-in-time restore is armed for this object's next session: this session's storage is
   * about to be replaced, so its next entry restarts the object (`ctx.abort()`) instead of serving
   * anything (a write would be discarded by the restore).
   */
  private restoreArmed = false;

  constructor(private readonly deps: DatabaseCheckpointsDependencies) {
    this.checkpointLabel = deps.codec.column("_checkpoints", "label");
    this.checkpointSnapshot = deps.codec.column("_checkpoints", "snapshot_json");
    this.checkpointParts = new CheckpointParts(deps.sql, deps.codec.column("_checkpoint_parts", "data"));
  }

  /** True once a platform PITR bookmark restore is armed for the object's next session. */
  isRestoreArmed(): boolean {
    return this.restoreArmed;
  }

  /** Delete all checkpoint rows and parts when purging the database. */
  purgeSync(): void {
    this.deps.sql.exec(`
      DELETE FROM _checkpoints;
      DELETE FROM _checkpoint_parts;
    `);
  }

  /** Recent checkpoints for the owner inspector overview. */
  listRecentCheckpointsSync(limit = 25): RecentCheckpointSummary[] {
    return this.deps.sql
      .exec<{
        checkpoint_id: string;
        bookmark: string;
        label: SqlStorageValue;
        created_at: string;
      }>(
        "SELECT checkpoint_id, bookmark, label, created_at FROM _checkpoints ORDER BY created_at DESC LIMIT ?",
        limit,
      )
      .toArray()
      .map((c) => ({
        checkpointId: c.checkpoint_id,
        bookmark: c.bookmark,
        label: this.checkpointLabel.decodeText(c.checkpoint_id, c.label),
        createdAt: c.created_at,
      }));
  }

  /**
   * Superadmin plaintext migration helper: decrypt up to `maxCheckpoints` legacy sealed
   * `_checkpoint_parts` snapshots back to plain text inside the caller's transaction.
   */
  rewritePlaintextPartsSync(maxCheckpoints = 10): { rewrittenCheckpoints: number; hasMore: boolean } {
    const blobCheckpoints = this.deps.sql
      .exec<{ checkpoint_id: string }>(
        "SELECT DISTINCT checkpoint_id FROM _checkpoint_parts WHERE typeof(data) = 'blob' LIMIT ?",
        maxCheckpoints + 1,
      )
      .toArray();
    const hasMore = blobCheckpoints.length > maxCheckpoints;
    if (hasMore) {
      blobCheckpoints.pop();
    }
    let rewrittenCheckpoints = 0;
    for (const { checkpoint_id } of blobCheckpoints) {
      const snapshot = this.checkpointParts.readSync<CheckpointSnapshot>(checkpoint_id);
      if (snapshot !== null) {
        this.deps.sql.exec("DELETE FROM _checkpoint_parts WHERE checkpoint_id = ?", checkpoint_id);
        this.checkpointParts.writeSync(checkpoint_id, snapshot);
        rewrittenCheckpoints++;
      }
    }
    return { rewrittenCheckpoints, hasMore };
  }

  async createCheckpoint(auth: AuthContext, label?: string): Promise<CheckpointRecord> {
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    if (!isDatabaseOwner(hydrated)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        "Only a database owner can create checkpoints.",
      );
    }
    let bookmark: string;
    try {
      bookmark = await this.deps.getCurrentBookmark();
    } catch {
      bookmark = `local_${Date.now()}`;
    }
    const checkpointId = createId("checkpoint");
    const createdAt = new Date().toISOString();
    const snapshot = this.captureSnapshotSync();
    this.deps.transactionSync(() => {
      this.deps.sql.exec(
        "INSERT INTO _checkpoints (checkpoint_id, bookmark, label, created_at) VALUES (?, ?, ?, ?)",
        checkpointId,
        bookmark,
        this.checkpointLabel.encodeText(checkpointId, label ?? null),
        createdAt,
      );
      this.checkpointParts.writeSync(checkpointId, snapshot);
      this.deps.audit.recordSync({
        action: "checkpoint.create",
        resourceType: "checkpoint",
        resourceId: checkpointId,
        resourceName: label ?? checkpointId,
        actor: this.deps.actorFromAuth(hydrated),
        details: { bookmark, ...(label ? { label } : {}) },
        nowIso: createdAt,
      });
    });
    this.deps.liveQuery.broadcastInvalidation(["checkpoints", "records", "meta", "audit"]);
    await this.deps.emitActivity(meta, hydrated, {
      kind: "checkpoint.create",
      title: label ? `Saved checkpoint "${label}"` : "Saved database checkpoint",
      href: `/databases/${encodeURIComponent(meta.databaseId)}/checkpoints`,
      details: { checkpointId, ...(label ? { label } : {}) },
      nowIso: createdAt,
    });
    return { checkpointId, bookmark, label, createdAt };
  }

  /**
   * Roll the database back to a checkpoint. Where the platform keeps point-in-time history, this
   * arms the restore and returns `restart: true`: the restore happens when the object restarts,
   * which the next entry into this session does; the caller then records the rollback in the
   * restored session ({@link recordRestoredRollback}: an entry written here would be restored away).
   * Use `rollbackDatabase` (`rollback.ts`), which does both.
   * Otherwise (a runtime without point-in-time history: local development, self-hosted workerd
   * in production) the checkpoint's snapshot is restored here, and recorded. Either way every
   * LiveQuery socket is closed (code 1012) and long-poll waiters are resolved, so clients
   * subscribe again to the restored state.
   */
  async rollbackToCheckpoint(auth: AuthContext, checkpointId: string): Promise<RollbackResult> {
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.rollbackCallerSync(auth);
    const stored = this.deps.sql
      .exec<{
        bookmark: string;
        label: SqlStorageValue;
        snapshot_json: SqlStorageValue;
        created_at: string;
      }>(
        "SELECT bookmark, label, snapshot_json, created_at FROM _checkpoints WHERE checkpoint_id = ?",
        checkpointId,
      )
      .toArray()[0];
    if (!stored) {
      throw new FlamingoError("NOT_FOUND", `Checkpoint '${checkpointId}' not found.`);
    }
    assertWithinRestoreWindow(checkpointId, stored.created_at, Date.now());
    const row = {
      bookmark: stored.bookmark,
      label: this.checkpointLabel.decodeText(checkpointId, stored.label),
      snapshot:
        this.checkpointParts.readSync<CheckpointSnapshot>(checkpointId) ??
        this.checkpointSnapshot.decodeJson<CheckpointSnapshot>(checkpointId, stored.snapshot_json),
    };
    const result = { restored: true as const, checkpointId, bookmark: row.bookmark, label: row.label ?? null };
    // Restored declarations must never revive a detached grant, even on a bookmark restore.
    await this.deps.clearConnectionGrants(meta);
    // Fence concurrent reserves/leases/writes, return unused + pending storage leases, and drain
    // the entire usage outbox to OrgDO before PITR rewinds or snapshot replaces SQLite state.
    try {
      await this.deps.beginRestoreRollback();
      try {
        await this.deps.onNextSessionRestoreBookmark(row.bookmark);
        this.restoreArmed = true;
        this.deps.liveQuery.broadcastInvalidation(["checkpoints", "records", "meta", "audit"]);
        this.deps.liveQuery.closeAllSocketsForRollback();
        return { ...result, restart: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("point-in-time recovery") || !row.snapshot) {
          throw err;
        }
        // Runtimes without SQLite point-in-time bookmarks (local development, self-hosted workerd):
        // atomically restore records, indexes, refs, rules, and DB roles from the checkpoint snapshot.
        // Restored documents are encoded as the database encodes data now, whatever form they were
        // in when the checkpoint was taken, and indexes are rebuilt to match.
        const { discardedBytes, discardedOps } = this.restoreSnapshotSync(row.snapshot);
        if (discardedBytes > 0 || discardedOps > 0) {
          await this.deps.flushUsageOutbox().catch(() => {});
        }
        this.deps.invalidateRulesCache();
        this.deps.startIndexRebuildSync();
        this.recordRollbackSync(hydrated, result);
        this.deps.scheduleRoleSync(Date.now());
        await this.deps.syncSiteSummaryToOrg(meta);
        await this.emitRollbackActivity(meta, hydrated, result);
        this.deps.liveQuery.broadcastInvalidation(["checkpoints", "records", "meta", "audit"]);
        this.deps.liveQuery.closeAllSocketsForRollback();
        return { ...result, restart: false };
      }
    } finally {
      if (!this.restoreArmed) {
        this.deps.endRestoreRollback();
      }
    }
  }

  /**
   * In the session a restore started (after {@link rollbackToCheckpoint} returned `restart: true`):
   * record the rollback, and have the organization refresh the database's site information.
   */
  async recordRestoredRollback(auth: AuthContext, rollback: Omit<RollbackResult, "restart">): Promise<void> {
    const meta = this.deps.assertOrg(auth);
    // Only someone who may roll the database back may record a rollback in its audit log.
    const hydrated = this.rollbackCallerSync(auth);
    this.deps.transactionSync(() => {
      // Never allow a PITR bookmark rollback to resurrect revoked folder or org-default grants.
      this.deps.sql.exec("DELETE FROM _db_inherited_roles");
      this.deps.sql.exec("DELETE FROM _meta WHERE k = ?", INHERITED_ACCESS_GEN_META_KEY);
      // Discard any stale pre-checkpoint local storage and ops leases so subsequent ops re-check OrgDO.
      this.deps.sql.exec("INSERT OR REPLACE INTO _meta (k, v) VALUES ('quota_storage_remaining', '0')");
      this.deps.sql.exec("INSERT OR REPLACE INTO _meta (k, v) VALUES (?, '1')", STORAGE_LEASE_V2_META_KEY);
      this.deps.sql.exec("INSERT OR REPLACE INTO _meta (k, v) VALUES ('quota_ops_remaining', '0')");
      bumpAccessResyncSeqSync(this.deps.sql);
      this.recordRollbackSync(hydrated, rollback);
      this.deps.scheduleRoleSync(Date.now());
    });
    this.deps.liveQuery.broadcastInvalidation(["checkpoints", "records", "roles", "meta", "audit"]);
    await this.deps.resetDatabaseSiteInfo(meta);
    await this.emitRollbackActivity(meta, hydrated, rollback);
  }

  private captureSnapshotSync(): CheckpointSnapshot {
    return {
      records: this.deps.records.plainRowsSync(),
      refs: this.deps.indexes.snapshotRefsSync(),
      rules: this.deps.sql.exec("SELECT * FROM _rules").toArray(),
      dbRoles: this.deps.sql.exec("SELECT * FROM _db_roles").toArray(),
      secrets: this.deps.sql.exec("SELECT * FROM _secrets").toArray(),
      apiConnections: this.deps.sql.exec("SELECT * FROM _api_connections").toArray(),
      pageSlugAliases: this.deps.pageSlugs.snapshotAliasesSync(),
    };
  }

  private restoreSnapshotSync(snap: CheckpointSnapshot): { discardedBytes: number; discardedOps: number } {
    return this.deps.transactionSync(() => {
      this.deps.records.deleteAllSync();
      this.deps.indexes.clearRefsSync();
      this.deps.sql.exec("DELETE FROM _rules");
      this.deps.sql.exec("DELETE FROM _db_roles");
      this.deps.sql.exec("DELETE FROM _db_inherited_roles");
      this.deps.sql.exec("DELETE FROM _meta WHERE k = ?", INHERITED_ACCESS_GEN_META_KEY);
      // Discard any local storage and ops leases on restore (safely returning any balances leased in the brief window).
      const discardedBytes = this.deps.discardStorageLeaseSync();
      const discardedOps = this.deps.discardOpsLeaseSync();
      this.deps.sql.exec("INSERT OR REPLACE INTO _meta (k, v) VALUES ('quota_ops_remaining', '0')");

      this.deps.records.restoreSync(snap.records);
      // Files are not in the snapshot (a bookmark restore brings their rows back with the documents).
      this.deps.assetsStore.recountAssetReferencesSync(snap.records);
      this.deps.indexes.restoreRefsSync(snap.refs);
      for (const ru of snap.rules) {
        this.deps.sql.exec(
          `INSERT INTO _rules (id, bundle_json, version, updated_at) VALUES (?, ?, ?, ?)`,
          ru.id,
          ru.bundle_json,
          ru.version,
          ru.updated_at,
        );
      }
      // Indexes are rebuilt for the restored documents under the restored field settings.
      this.deps.invalidateRulesCache();
      this.deps.indexRebuild.resetSync();
      for (const rl of snap.dbRoles) {
        this.deps.sql.exec(
          `INSERT INTO _db_roles (principal_id, roles_json, updated_at) VALUES (?, ?, ?)`,
          rl.principal_id,
          rl.roles_json,
          rl.updated_at,
        );
      }
      this.deps.retireDeveloperRoleSync();
      bumpAccessResyncSeqSync(this.deps.sql);
      // Checkpoints from before `$secret` fields have no credentials: restore none.
      this.deps.sql.exec("DELETE FROM _secrets");
      this.deps.sql.exec("DELETE FROM _api_connections");
      for (const sec of snap.secrets ?? []) {
        this.deps.sql.exec(
          `INSERT INTO _secrets (record_path, field_path, key_id, iv, ct, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
          sec.record_path,
          sec.field_path,
          sec.key_id ?? LEGACY_KEY_ID,
          sec.iv,
          sec.ct,
          sec.updated_at,
        );
      }
      for (const c of snap.apiConnections ?? []) {
        this.deps.sql.exec(
          `INSERT INTO _api_connections (api_id, principal, key_id, iv, ct, expires_at, scopes_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          c.api_id,
          c.principal,
          c.key_id ?? LEGACY_KEY_ID,
          c.iv,
          c.ct,
          c.expires_at ?? null,
          c.scopes_json,
          c.created_at,
          c.updated_at,
        );
      }
      this.deps.pageSlugs.purgeSync();
      this.deps.pageSlugs.restoreAliasesSync(snap.pageSlugAliases ?? []);
      return { discardedBytes, discardedOps };
    });
  }

  /** `auth` as this database sees it, if it may roll the database back (an owner). */
  private rollbackCallerSync(auth: AuthContext): AuthContext {
    const hydrated = this.deps.hydrateAuth(auth);
    if (!isDatabaseOwner(hydrated)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Only a database owner can rollback a database.");
    }
    return hydrated;
  }

  private recordRollbackSync(auth: AuthContext, rollback: Omit<RollbackResult, "restart">): void {
    this.deps.audit.recordSync({
      action: "checkpoint.rollback",
      resourceType: "checkpoint",
      resourceId: rollback.checkpointId,
      resourceName: rollback.label ?? rollback.checkpointId,
      actor: this.deps.actorFromAuth(auth),
      details: { bookmark: rollback.bookmark, ...(rollback.label ? { label: rollback.label } : {}) },
    });
  }

  private emitRollbackActivity(
    meta: DatabaseCheckpointsMeta,
    hydrated: AuthContext,
    rollback: Omit<RollbackResult, "restart">,
  ): Promise<void> {
    return this.deps.emitActivity(meta, hydrated, {
      kind: "checkpoint.rollback",
      title: rollback.label
        ? `Rolled back to "${rollback.label}"`
        : `Rolled back to checkpoint ${rollback.checkpointId}`,
      href: `/databases/${encodeURIComponent(meta.databaseId)}/checkpoints`,
      details: { checkpointId: rollback.checkpointId, ...(rollback.label ? { label: rollback.label } : {}) },
    });
  }
}
