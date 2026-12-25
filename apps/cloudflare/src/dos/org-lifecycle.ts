import {
  FlamingoError,
  isValidSlug,
  OrgDefaultSiteAccessSchema,
  type AuditActor,
  type OrgDefaultSiteAccess,
} from "@flamingo/protocol";
import type { AuditEntryInput } from "./audit-log.ts";
import {
  billingPeriod,
  DEFAULT_OPS_LIMIT,
  DEFAULT_STORAGE_LIMIT_BYTES,
  PROMOTED_TEMPORARY_OPS_LIMIT,
  TEMPORARY_OPS_LIMIT,
  TEMPORARY_STORAGE_LIMIT_BYTES,
} from "./org-quota.ts";

export function parseOrgDefaultDbAccess(raw: unknown): OrgDefaultSiteAccess {
  const parsed = OrgDefaultSiteAccessSchema.safeParse(raw);
  return parsed.success ? parsed.data : "none";
}

const TEMPORARY_CLEANUP_GRACE_MS = 5 * 60 * 1000;
const TEMPORARY_CLEANUP_RETRY_MS = 15 * 60 * 1000;

export const ORG_META_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _org_meta (
    org_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    plan TEXT NOT NULL DEFAULT 'pro',
    ops_limit INTEGER NOT NULL DEFAULT ${DEFAULT_OPS_LIMIT},
    ops_leased INTEGER NOT NULL DEFAULT 0,
    ops_used INTEGER NOT NULL DEFAULT 0,
    storage_limit_bytes INTEGER NOT NULL DEFAULT ${DEFAULT_STORAGE_LIMIT_BYTES},
    storage_leased_bytes INTEGER NOT NULL DEFAULT 0,
    storage_used_bytes INTEGER NOT NULL DEFAULT 0,
    hard_limit INTEGER NOT NULL DEFAULT 1,
    period_start TEXT NOT NULL,
    period_end TEXT NOT NULL,
    billing_webhook_url TEXT,
    temporary INTEGER NOT NULL DEFAULT 0,
    temporary_expires_at INTEGER,
    bouncer_org_id TEXT,
    app_origin TEXT,
    org_slug TEXT,
    default_db_access TEXT NOT NULL DEFAULT 'none',
    inherited_access_gen INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
`;

export const ORG_META_COLUMN_MIGRATIONS: ReadonlyArray<[table: string, column: string, definition: string]> = [
  ["_org_meta", "temporary", "INTEGER NOT NULL DEFAULT 0"],
  ["_org_meta", "temporary_expires_at", "INTEGER"],
  ["_org_meta", "bouncer_org_id", "TEXT"],
  ["_org_meta", "app_origin", "TEXT"],
  ["_org_meta", "org_slug", "TEXT"],
  ["_org_meta", "default_db_access", "TEXT NOT NULL DEFAULT 'none'"],
  ["_org_meta", "inherited_access_gen", "INTEGER NOT NULL DEFAULT 0"],
  ["_org_meta", "storage_leased_bytes", "INTEGER NOT NULL DEFAULT 0"],
];

export type OrgMetaRow = {
  org_id: string;
  name: string;
  plan: string;
  ops_limit: number;
  ops_leased: number;
  ops_used: number;
  storage_limit_bytes: number;
  storage_leased_bytes: number;
  storage_used_bytes: number;
  hard_limit: number;
  period_start: string;
  period_end: string;
  billing_webhook_url: string | null;
  temporary: number;
  temporary_expires_at: number | null;
  bouncer_org_id: string | null;
  app_origin: string | null;
  org_slug: string | null;
  default_db_access: string;
  inherited_access_gen: number;
  created_at: string;
};

export interface InitOrgInput {
  orgId: string;
  name: string;
  slug?: string | null;
  plan?: string;
  opsLimit?: number;
  storageLimitBytes?: number;
  hardLimit?: boolean;
  billingWebhookUrl?: string;
  temporary?: boolean;
  temporaryExpiresAt?: number | null;
  bouncerOrgId?: string | null;
  appOrigin?: string | null;
  /** `name` is what the organization's identity provider calls it now: rename an existing one to it. */
  followName?: boolean;
}

export interface InitOrgResult {
  orgId: string;
  name: string;
  plan: string;
  slug?: string | null;
  temporary?: boolean;
}

export interface SetOrgSlugResult {
  updated: boolean;
  orgSlug: string | null;
}

export interface OrgLifecycleDependencies {
  /** Durable Object SQLite, transaction, and alarm primitives only (never full ctx or OrgDO). */
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
  /** Narrow callbacks into sibling stores and Bouncer org verification. */
  rolloverQuotaIfInitializedSync(): void;
  pruneExpiredOAuthSync(now: number): void;
  flushTeams(): Promise<void>;
  flushInheritedRoles(): Promise<void>;
  /** Bring the templates Flamingo ships up to date; when to run again, if at all. */
  importTemplates(): Promise<number | null>;
  deleteDatabase(input: { databaseId: string; confirmDatabaseId: string }): Promise<{ deleted: true; databaseId: string }>;
  recordAuditSync(entry: AuditEntryInput): void;
  fallbackActor(ownerId: string | null): AuditActor;
  enqueueAllDatabasesInheritedRoleSyncSync(nowMs: number): number;
  dispatchInheritedRoleSync(enqueuedCount: number): Promise<void>;
  hasBouncerOriginSeed(): boolean;
  checkBouncerOrgExists(
    origin: string,
    bouncerOrgId: string,
  ): Promise<{ status: "exists"; name: string } | { status: "not_found" } | { status: "error" }>;
}

/**
 * Organization lifecycle sub-store (`_org_meta` reads/initialization, temporary org claim promotion
 * and expiry cleanup, and alarm scheduling/execution) for `OrgDO`.
 */
export class OrgLifecycleStore {
  constructor(private readonly deps: OrgLifecycleDependencies) {}

  getMetaOrNull(): OrgMetaRow | null {
    return (
      this.deps.sql
        .exec<OrgMetaRow>("SELECT * FROM _org_meta LIMIT 1")
        .toArray()[0] ?? null
    );
  }

  getMetaOrThrow(): OrgMetaRow {
    const row = this.getMetaOrNull();
    if (!row) {
      throw new FlamingoError("NOT_FOUND", "Organization has not been initialized.");
    }
    return row;
  }

  getDefaultDbAccessSync(): OrgDefaultSiteAccess {
    return parseOrgDefaultDbAccess(this.getMetaOrNull()?.default_db_access);
  }

  getInheritedAccessGenSync(): number {
    return this.getMetaOrNull()?.inherited_access_gen ?? 0;
  }

  bumpInheritedAccessGenSync(): number {
    const meta = this.getMetaOrThrow();
    const nextGen = (meta.inherited_access_gen ?? 0) + 1;
    this.deps.sql.exec(
      "UPDATE _org_meta SET inherited_access_gen = ? WHERE org_id = ?",
      nextGen,
      meta.org_id,
    );
    return nextGen;
  }

  async setDefaultDbAccess(
    level: OrgDefaultSiteAccess,
    actor?: AuditActor | null,
  ): Promise<{ defaultSiteAccess: OrgDefaultSiteAccess }> {
    const parsed = OrgDefaultSiteAccessSchema.safeParse(level);
    if (!parsed.success) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "Org default site access must be 'none', 'viewer', or 'editor'.",
      );
    }
    const nextLevel = parsed.data;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const enqueuedCount = this.deps.transactionSync(() => {
      const meta = this.getMetaOrThrow();
      const previous = parseOrgDefaultDbAccess(meta.default_db_access);
      const nextGen = (meta.inherited_access_gen ?? 0) + 1;
      this.deps.sql.exec(
        "UPDATE _org_meta SET default_db_access = ?, inherited_access_gen = ? WHERE org_id = ?",
        nextLevel,
        nextGen,
        meta.org_id,
      );
      this.deps.recordAuditSync({
        action: "org.access.set",
        resourceType: "org",
        resourceId: meta.org_id,
        resourceName: meta.name,
        actor: actor ?? this.deps.fallbackActor(null),
        details: { previousDefaultSiteAccess: previous, defaultSiteAccess: nextLevel },
        nowIso,
      });
      return this.deps.enqueueAllDatabasesInheritedRoleSyncSync(nowMs);
    });

    await this.deps.dispatchInheritedRoleSync(enqueuedCount);
    return { defaultSiteAccess: nextLevel };
  }

  /**
   * Narrowly set or clear `_org_meta.org_slug` without running `initOrg` or promoting
   * temporary organizations. When `onlyIfMissing` is true, preserves any existing slug.
   */
  setOrgSlug(
    slug: string | null,
    opts?: { onlyIfMissing?: boolean },
  ): SetOrgSlugResult {
    return this.deps.transactionSync(() => {
      const existing = this.getMetaOrNull();
      if (!existing) {
        return { updated: false, orgSlug: null };
      }

      if (slug === null) {
        if (opts?.onlyIfMissing || existing.org_slug === null) {
          return { updated: false, orgSlug: existing.org_slug };
        }
        this.deps.sql.exec(
          "UPDATE _org_meta SET org_slug = NULL WHERE org_id = ?",
          existing.org_id,
        );
        return { updated: true, orgSlug: null };
      }

      const normalized = slug.trim().toLowerCase();
      if (!isValidSlug(normalized)) {
        return { updated: false, orgSlug: existing.org_slug };
      }
      if (opts?.onlyIfMissing && existing.org_slug !== null) {
        return { updated: false, orgSlug: existing.org_slug };
      }
      if (existing.org_slug === normalized) {
        return { updated: false, orgSlug: existing.org_slug };
      }

      this.deps.sql.exec(
        "UPDATE _org_meta SET org_slug = ? WHERE org_id = ?",
        normalized,
        existing.org_id,
      );
      return { updated: true, orgSlug: normalized };
    });
  }

  /** Set the alarm for `at` unless it is already set earlier. */
  async scheduleAlarm(at: number): Promise<void> {
    const current = await this.deps.getAlarm();
    if (current === null || at < current) await this.deps.setAlarm(at);
  }

  async initOrg(input: InitOrgInput): Promise<InitOrgResult> {
    const now = new Date();
    const { periodStart, periodEnd } = billingPeriod(now);
    const isTemporary = input.temporary === true;
    const permanentPlan = input.plan ?? "pro";
    const permanentOpsLimit = input.opsLimit ?? DEFAULT_OPS_LIMIT;
    const permanentStorageLimit = input.storageLimitBytes ?? DEFAULT_STORAGE_LIMIT_BYTES;
    const temporaryExpiresAt =
      isTemporary && typeof input.temporaryExpiresAt === "number" && Number.isFinite(input.temporaryExpiresAt)
        ? Math.floor(input.temporaryExpiresAt)
        : null;
    const normalizedExplicitSlug =
      typeof input.slug === "string" && isValidSlug(input.slug.trim().toLowerCase())
        ? input.slug.trim().toLowerCase()
        : null;

    let scheduleCleanupAt: number | null = null;
    this.deps.transactionSync(() => {
      const existing = this.getMetaOrNull();
      if (!existing) {
        this.deps.sql.exec(
          `INSERT INTO _org_meta
           (org_id, name, plan, ops_limit, ops_leased, ops_used, storage_limit_bytes, storage_leased_bytes, storage_used_bytes, hard_limit, period_start, period_end, billing_webhook_url, temporary, temporary_expires_at, bouncer_org_id, app_origin, org_slug, created_at)
           VALUES (?, ?, ?, ?, 0, 0, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          input.orgId,
          input.name,
          isTemporary ? "temporary" : permanentPlan,
          isTemporary ? Math.min(permanentOpsLimit, TEMPORARY_OPS_LIMIT) : permanentOpsLimit,
          isTemporary ? Math.min(permanentStorageLimit, TEMPORARY_STORAGE_LIMIT_BYTES) : permanentStorageLimit,
          input.hardLimit === false ? 0 : 1,
          periodStart,
          periodEnd,
          input.billingWebhookUrl ?? null,
          isTemporary ? 1 : 0,
          temporaryExpiresAt,
          input.bouncerOrgId ?? null,
          input.appOrigin ?? null,
          normalizedExplicitSlug,
          now.toISOString(),
        );
        if (isTemporary && temporaryExpiresAt !== null) {
          scheduleCleanupAt = temporaryExpiresAt + TEMPORARY_CLEANUP_GRACE_MS;
        }
        return;
      }

      // Claim promotion: an unclaimed temporary workspace was claimed on Bouncer and now receives a
      // permanent (non-temporary) identity. Promote atomically in-place and lift temporary bounds.
      if (existing.temporary === 1 && !isTemporary) {
        this.deps.sql.exec(
          `UPDATE _org_meta
           SET temporary = 0,
               temporary_expires_at = NULL,
               plan = ?,
               ops_limit = MAX(ops_limit, ?),
               storage_limit_bytes = MAX(storage_limit_bytes, ?),
               name = ?,
               bouncer_org_id = COALESCE(bouncer_org_id, ?),
               app_origin = COALESCE(app_origin, ?),
               org_slug = COALESCE(?, org_slug)
           WHERE org_id = ?`,
          permanentPlan,
          permanentOpsLimit,
          permanentStorageLimit,
          input.name || existing.name,
          input.bouncerOrgId ?? null,
          input.appOrigin ?? null,
          normalizedExplicitSlug,
          existing.org_id,
        );
        return;
      }

      // Keep temporary metadata / cleanup alarm populated while still unclaimed.
      if (existing.temporary === 1 && isTemporary) {
        const nextExpiresAt = temporaryExpiresAt ?? existing.temporary_expires_at;
        this.deps.sql.exec(
          `UPDATE _org_meta
           SET temporary_expires_at = ?,
               bouncer_org_id = COALESCE(bouncer_org_id, ?),
               app_origin = COALESCE(app_origin, ?),
               org_slug = COALESCE(?, org_slug)
           WHERE org_id = ?`,
          nextExpiresAt,
          input.bouncerOrgId ?? null,
          input.appOrigin ?? null,
          normalizedExplicitSlug,
          existing.org_id,
        );
        if (nextExpiresAt !== null) {
          scheduleCleanupAt = nextExpiresAt + TEMPORARY_CLEANUP_GRACE_MS;
        }
        return;
      }

      if (input.followName && existing.name !== input.name) {
        this.deps.sql.exec("UPDATE _org_meta SET name = ? WHERE org_id = ?", input.name, existing.org_id);
      }

      // Permanent org re-init: mirror Bouncer's organization.slug when explicitly provided.
      if (normalizedExplicitSlug && existing.org_slug !== normalizedExplicitSlug) {
        this.deps.sql.exec(
          "UPDATE _org_meta SET org_slug = ? WHERE org_id = ?",
          normalizedExplicitSlug,
          existing.org_id,
        );
      }
    });

    if (scheduleCleanupAt !== null) {
      await this.scheduleAlarm(scheduleCleanupAt);
    }

    const meta = this.getMetaOrThrow();
    return {
      orgId: meta.org_id,
      name: meta.name,
      plan: meta.plan,
      ...(meta.org_slug ? { slug: meta.org_slug } : {}),
      ...(meta.temporary === 1 ? { temporary: true } : {}),
    };
  }

  /**
   * Check whether an expired temporary organization was claimed on Bouncer; promote it if claimed,
   * purge all of its databases and metadata if Bouncer confirms 404, or return a retry timestamp.
   */
  private async handleTemporaryExpiry(now: number): Promise<number | null> {
    const meta = this.getMetaOrNull();
    if (!meta || meta.temporary !== 1 || meta.temporary_expires_at === null) return null;
    if (now < meta.temporary_expires_at) {
      return meta.temporary_expires_at + TEMPORARY_CLEANUP_GRACE_MS;
    }
    if (!meta.bouncer_org_id || !meta.app_origin || !this.deps.hasBouncerOriginSeed()) {
      // Without a Bouncer org reference + origin key we cannot safely verify claim state.
      return null;
    }

    const status = await this.deps.checkBouncerOrgExists(meta.app_origin, meta.bouncer_org_id);
    if (status.status === "exists") {
      // Claimed on Bouncer before expiry: promote in-place and preserve all data!
      this.deps.sql.exec(
        `UPDATE _org_meta
         SET temporary = 0,
             temporary_expires_at = NULL,
             plan = 'pro',
             ops_limit = MAX(ops_limit, ?),
             storage_limit_bytes = MAX(storage_limit_bytes, ?),
             name = ?
         WHERE org_id = ? AND temporary = 1`,
        PROMOTED_TEMPORARY_OPS_LIMIT,
        DEFAULT_STORAGE_LIMIT_BYTES,
        status.name || meta.name,
        meta.org_id,
      );
      return null;
    }
    if (status.status === "error") {
      // Transient error talking to Bouncer: never delete data, retry later.
      return Date.now() + TEMPORARY_CLEANUP_RETRY_MS;
    }

    // Bouncer confirmed 404 (unclaimed & expired): purge every database and clear org state.
    const dbRows = this.deps.sql.exec<{ id: string }>("SELECT id FROM _databases").toArray();
    for (const row of dbRows) {
      try {
        await this.deps.deleteDatabase({ databaseId: row.id, confirmDatabaseId: row.id });
      } catch (err) {
        if (err instanceof FlamingoError && err.code === "NOT_FOUND") continue;
        return Date.now() + TEMPORARY_CLEANUP_GRACE_MS;
      }
    }

    this.deps.transactionSync(() => {
      // Re-check inside the transaction in case the org was promoted concurrently while purging.
      const current = this.getMetaOrNull();
      if (!current || current.temporary !== 1) return;
      for (const table of [
        "_org_meta",
        "_org_members",
        "_team_sync_outbox",
        "_inherited_role_sync_outbox",
        "_team_members",
        "_database_teams",
        "_database_user_grants",
        "_database_slugs",
        "_database_slug_aliases",
        "_teams",
        "_databases",
        "_templates",
        "_folder_roles",
        "_folders",
        "_agents",
        "_api_keys",
        "_oauth_tokens",
        "_device_logins",
        "_oauth_auth_codes",
        "_oauth_clients",
        "_oidc_providers",
        "_org_theme",
        "_audit_log",
        "_usage_events",
        "_usage_rollups",
      ]) {
        this.deps.sql.exec(`DELETE FROM ${table}`);
      }
    });
    return null;
  }

  async alarm(): Promise<void> {
    // Prune expired OAuth tokens and single-use PKCE authorization codes.
    const now = Date.now();
    this.deps.transactionSync(() => {
      this.deps.rolloverQuotaIfInitializedSync();
      this.deps.pruneExpiredOAuthSync(now);
    });
    await this.deps.flushTeams();
    await this.deps.flushInheritedRoles();
    const nextTemp = await this.handleTemporaryExpiry(now);
    if (nextTemp !== null) await this.scheduleAlarm(Math.max(nextTemp, Date.now()));
    const nextTemplates = await this.deps.importTemplates();
    if (nextTemplates !== null) await this.scheduleAlarm(nextTemplates);
  }
}
