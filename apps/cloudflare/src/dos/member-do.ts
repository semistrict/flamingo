import { connectionKeys } from "./connections.ts";
import { KEY_TABLES_SQL } from "./database-keyring.ts";
import {
  PERSONAL_CONNECTION_TABLES,
  PersonalConnectionsStore,
  type GrantPersonalConnectionInput,
  type PersonalConnectionLookupInput,
  type PersonalConnectionStatusResult,
  type ResolvedPersonalConnectionCredential,
  type SavePersonalConnectionInput,
  type StoredPersonalConnection,
} from "./personal-connections.ts";
import { probePersonalConnection } from "./shared-api.ts";
import { ACCOUNT_TABLES, ProviderAccounts, type AccountRequest, type ProviderIdentity } from "./provider-accounts.ts";
import {
  MemberWorkspaceStore,
  WORKSPACE_TABLES_SQL,
  type InitialInboxResponse,
} from "./member-workspace.ts";
import {
  MemberPreviewSessionsStore,
  migratePreviewSessionsSchema,
  PREVIEW_SESSIONS_TABLES_SQL,
  type PreviewSessionDeleteOptions,
  type PreviewSessionLeaseOptions,
  type PreviewSessionLeaseRenewResult,
  type PreviewSessionLeaseResult,
  type PreviewSessionSaveOptions,
} from "./member-preview-sessions.ts";
import type { ApiOAuthClient, ApiTokens } from "./page-apis.ts";
import {
  FlamingoError,
  type AppendInboxEventInput,
  type DatabaseSurface,
  type InboxEvent,
  type InboxEventKind,
  type InboxQueryInput,
  type InboxQueryResponse,
  type InboxWatchInput,
  type InboxWatchResponse,
  type MemberContext,
  type MemberDatabaseState,
  type MemberTeamSummary,
  type MemberWorkspaceState,
  type PrincipalType,
} from "@flamingo/protocol";
import type { WorkerBindings } from "../env.ts";
import type { PreviewBrowserDisposableHandle, PreviewBrowserSessionState } from "../sites/browser-session-types.ts";
import { FlamingoDurableObject } from "./durable-object.ts";
import { preserveFlamingoErrors, setUpDurableObject } from "./entry-points.ts";
import { addMissingColumns, renameColumn } from "./sql-schema.ts";

export {
  MAX_PREVIEW_DRAFT_HTML_BYTES,
  MAX_PREVIEW_TAB_ROW_BYTES,
  MAX_TABS_PER_PREVIEW_SESSION,
} from "./member-preview-sessions.ts";

export interface MemberRecord {
  memberId: string;
  orgId: string;
  principalId: string;
  principalType: PrincipalType;
  roles: string[];
  dbGrants: string[];
  opsQuotaLimit: number | null;
  opsUsed: number;
  createdAt: string;
  updatedAt: string;
}

type MemberMetaRow = {
  member_id: string;
  org_id: string;
  principal_id: string;
  principal_type: string;
  roles_json: string;
  db_grants_json: string;
  ops_quota_limit: number | null;
  ops_used: number;
  created_at: string;
  updated_at: string;
};

const ASSERTIONS_PER_WINDOW = 120;
const ASSERTION_WINDOW_MS = 60_000;

/**
 * Per-(Org, Principal) SQLite Durable Object (`mem:<orgId>:<principalId>`).
 * Models org membership for both human Users and first-class Agents, holding
 * org-level roles, database grants, and per-principal op attribution/caps.
 */
export class MemberDO extends FlamingoDurableObject {
  constructor(ctx: DurableObjectState, bindings: WorkerBindings) {
    super(ctx, bindings);
    this.workspace = new MemberWorkspaceStore(ctx.storage);
    this.previewSessions = new MemberPreviewSessionsStore(ctx.storage);
    setUpDurableObject(ctx, async () => {
      ctx.storage.sql.exec(
        KEY_TABLES_SQL +
          ACCOUNT_TABLES +
          PERSONAL_CONNECTION_TABLES +
          WORKSPACE_TABLES_SQL +
          PREVIEW_SESSIONS_TABLES_SQL,
      );
      ctx.storage.sql.exec("DROP TABLE IF EXISTS _provider_accounts");
      // The member's org was first stored as `tenant_id`.
      renameColumn(this.ctx.storage.sql, "_member_meta", "tenant_id", "org_id");
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS _member_meta (
          member_id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          principal_type TEXT NOT NULL,
          roles_json TEXT NOT NULL,
          db_grants_json TEXT NOT NULL,
          ops_quota_limit INTEGER,
          ops_used INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      addMissingColumns(ctx.storage.sql, [
        ["_member_meta", "teams_json", "TEXT NOT NULL DEFAULT '[]'"],
        ["_member_meta", "teams_revision", "INTEGER NOT NULL DEFAULT 0"],
        // When a trusted issuer last said what the roles are (Unix ms).
        ["_member_meta", "roles_asserted_at", "INTEGER NOT NULL DEFAULT 0"],
      ]);
      migratePreviewSessionsSchema(ctx.storage.sql);
    });
  }

  private accounts?: ProviderAccounts;
  private personalConns?: PersonalConnectionsStore;
  private readonly workspace: MemberWorkspaceStore;
  private readonly previewSessions: MemberPreviewSessionsStore;

  /* ----------------------------- Workspace & Inbox ----------------------------- */

  async getWorkspaceState(): Promise<MemberWorkspaceState> { return this.workspace.getWorkspaceState(); }
  async getDatabaseWorkspaceState(databaseId: string): Promise<MemberDatabaseState | null> {
    return this.workspace.getDatabaseState(databaseId);
  }
  async setDatabaseStarred(databaseId: string, starred: boolean): Promise<MemberDatabaseState> {
    return this.workspace.setDatabaseStarred(databaseId, starred);
  }
  async setDatabaseMuted(databaseId: string, muted: boolean): Promise<MemberDatabaseState> {
    return this.workspace.setDatabaseMuted(databaseId, muted);
  }
  async recordDatabaseOpen(input: { databaseId: string; surface: DatabaseSurface; openedAt?: string }): Promise<MemberDatabaseState> {
    return this.workspace.recordDatabaseOpen(input);
  }
  async recordDatabaseEdit(input: { databaseId: string; summary?: string | null; editedAt?: string }): Promise<MemberDatabaseState> {
    return this.workspace.recordDatabaseEdit(input);
  }
  async removeDatabaseState(databaseId: string): Promise<void> { this.workspace.removeDatabaseState(databaseId); }
  async appendInboxEvent(input: AppendInboxEventInput): Promise<InboxEvent> { return this.workspace.appendInboxEvent(input); }
  async queryInbox(input: InboxQueryInput = {}): Promise<InboxQueryResponse> { return this.workspace.queryInbox(input); }
  async listInitialInbox(limit = 40): Promise<InitialInboxResponse> { return this.workspace.listInitialInbox(limit); }
  async watchInbox(input: InboxWatchInput = {}): Promise<InboxWatchResponse> { return this.workspace.watchInbox(input); }

  async markInboxRead(input: {
    eventId?: string;
    upToSeq?: number;
    all?: boolean;
    unread?: boolean;
    databaseId?: string;
    kinds?: InboxEventKind[];
  }): Promise<{
    updated: number;
    unreadCount: number;
    unreadByKind: Partial<Record<InboxEventKind, number>>;
  }> {
    return this.workspace.markInboxRead(input);
  }

  async archiveInbox(input: {
    eventId?: string;
    archived?: boolean;
    allRead?: boolean;
    databaseId?: string;
    kinds?: InboxEventKind[];
  }): Promise<{
    updated: number;
    unreadCount: number;
    unreadByKind: Partial<Record<InboxEventKind, number>>;
  }> {
    return this.workspace.archiveInbox(input);
  }

  private async providerAccounts() {
    const member = await this.getMember();
    if (!member || member.principalType !== "user") throw new FlamingoError("FORBIDDEN_SCOPE", "A member account is required.");
    return this.accounts ??= new ProviderAccounts(this.ctx.storage,
      connectionKeys(this.ctx.storage, this.env, member.orgId, member.principalId));
  }

  async listAccounts() { return (await this.providerAccounts()).list(); }
  async accountStatus(req: AccountRequest) { return (await this.providerAccounts()).status(req); }
  async cancelApproval(nonce: string) { (await this.providerAccounts()).cancel(nonce); }
  async checkApproval(req: AccountRequest, nonce: string) { (await this.providerAccounts()).check(req, nonce); }
  async beginApproval(req: AccountRequest) { return (await this.providerAccounts()).begin(req); }
  async approveAccount(req: AccountRequest, nonce: string, fresh?: { identity: ProviderIdentity; tokens: ApiTokens }) {
    return (await this.providerAccounts()).approve(req, nonce, fresh);
  }
  async disconnectAccount(app: string, grant?: string) { (await this.providerAccounts()).disconnect(app, grant); }
  async accountAccess(req: AccountRequest, client: ApiOAuthClient) {
    return (await this.providerAccounts()).access(req, client);
  }

  /* ----------------------------- Personal Connections ----------------------------- */

  private async personalConnections(): Promise<PersonalConnectionsStore> {
    const member = await this.getMember();
    if (!member || member.principalType !== "user") {
      throw new FlamingoError("FORBIDDEN_SCOPE", "A user member account is required for personal connections.");
    }
    return (this.personalConns ??= new PersonalConnectionsStore({
      storage: this.ctx.storage,
      keys: connectionKeys(this.ctx.storage, this.env, member.orgId, member.principalId),
    }));
  }

  async listPersonalConnections(): Promise<StoredPersonalConnection[]> {
    return (await this.personalConnections()).list();
  }

  async savePersonalConnection(input: SavePersonalConnectionInput): Promise<StoredPersonalConnection> {
    return (await this.personalConnections()).save(input);
  }

  async grantPersonalConnection(
    input: GrantPersonalConnectionInput,
  ): Promise<{ granted: true; name: string; label: string | null }> {
    return (await this.personalConnections()).grant(input);
  }

  async revokePersonalConnectionGrant(name: string, databaseId: string, apiAlias: string): Promise<boolean> {
    return (await this.personalConnections()).revokeGrant(name, databaseId, apiAlias);
  }

  async deletePersonalConnection(name: string): Promise<boolean> {
    return (await this.personalConnections()).delete(name);
  }

  async getPersonalConnectionStatus(input: PersonalConnectionLookupInput): Promise<PersonalConnectionStatusResult> {
    return (await this.personalConnections()).getStatus(input);
  }

  async getPersonalConnectionStatuses(
    inputs: PersonalConnectionLookupInput[],
  ): Promise<PersonalConnectionStatusResult[]> {
    return (await this.personalConnections()).statuses(inputs);
  }

  async resolvePersonalConnectionCredential(
    input: PersonalConnectionLookupInput,
  ): Promise<ResolvedPersonalConnectionCredential | null> {
    return (await this.personalConnections()).resolveCredential(input);
  }

  async testPersonalConnection(name: string): Promise<{
    ok: boolean;
    status: number;
    latencyMs: number;
    label: string | null;
    error?: string;
  }> {
    const store = await this.personalConnections();
    const cred = await store.testCredential(name);
    const probe = await probePersonalConnection({
      preset: cred.preset,
      hosts: cred.hosts,
      placement: cred.placement,
      secret: cred.secret,
    });
    if (!probe.probed) {
      return {
        ok: false,
        status: 400,
        latencyMs: 0,
        label: cred.label,
        error: "No safe test endpoint is available for this personal connection.",
      };
    }
    if (!probe.ok) {
      return {
        ok: false,
        status: probe.status,
        latencyMs: probe.latencyMs,
        label: cred.label,
        error:
          probe.status === 0
            ? "The provider could not be reached."
            : `The provider rejected the test request (HTTP ${probe.status}).`,
      };
    }
    const label = probe.label ?? cred.label;
    if (probe.label && probe.label !== cred.label) {
      store.updateLabel(cred.name, probe.label);
    }
    return {
      ok: true,
      status: probe.status,
      latencyMs: probe.latencyMs,
      label,
    };
  }

  async upsertMember(input: {
    orgId: string;
    principalId: string;
    principalType: PrincipalType;
    roles?: string[];
    dbGrants?: string[];
    opsQuotaLimit?: number | null;
  }): Promise<MemberRecord> {
    const memberId = `mem_${input.orgId}:${input.principalId}`;
    const now = new Date().toISOString();

    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<MemberMetaRow>("SELECT * FROM _member_meta LIMIT 1")
        .toArray()[0];

      if (!existing) {
        const roles = input.roles ?? ["member"];
        const dbGrants = input.dbGrants ?? ["*"];
        this.ctx.storage.sql.exec(
          `INSERT INTO _member_meta
           (member_id, org_id, principal_id, principal_type, roles_json, db_grants_json, ops_quota_limit, ops_used, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
          memberId,
          input.orgId,
          input.principalId,
          input.principalType,
          JSON.stringify(roles),
          JSON.stringify(dbGrants),
          input.opsQuotaLimit ?? null,
          now,
          now,
        );
        return {
          memberId,
          orgId: input.orgId,
          principalId: input.principalId,
          principalType: input.principalType,
          roles,
          dbGrants,
          opsQuotaLimit: input.opsQuotaLimit ?? null,
          opsUsed: 0,
          createdAt: now,
          updatedAt: now,
        };
      }

      const roles = input.roles ?? (JSON.parse(existing.roles_json) as string[]);
      const dbGrants = input.dbGrants ?? (JSON.parse(existing.db_grants_json) as string[]);
      const opsQuotaLimit =
        input.opsQuotaLimit !== undefined ? input.opsQuotaLimit : existing.ops_quota_limit;

      this.ctx.storage.sql.exec(
        `UPDATE _member_meta SET roles_json = ?, db_grants_json = ?, ops_quota_limit = ?, updated_at = ?
         WHERE member_id = ?`,
        JSON.stringify(roles),
        JSON.stringify(dbGrants),
        opsQuotaLimit,
        now,
        existing.member_id,
      );
      return {
        memberId: existing.member_id,
        orgId: existing.org_id,
        principalId: existing.principal_id,
        principalType: existing.principal_type as PrincipalType,
        roles,
        dbGrants,
        opsQuotaLimit,
        opsUsed: existing.ops_used,
        createdAt: existing.created_at,
        updatedAt: now,
      };
    });
  }

  /**
   * Hold the roles a trusted issuer asserted for this user, unless it has said something newer
   * since: an assertion lives for minutes, and must not bring back a role taken away meanwhile.
   */
  async followIssuer(input: {
    orgId: string;
    principalId: string;
    roles: string[];
    /** When the issuer said so, in Unix milliseconds. */
    assertedAt: number;
  }): Promise<void> {
    this.limitAssertions();
    const { assertedAt, ...member } = input;
    const { sql } = this.ctx.storage;
    const known = sql
      .exec<{ roles_json: string; roles_asserted_at: number }>("SELECT roles_json, roles_asserted_at FROM _member_meta LIMIT 1")
      .toArray()[0];
    if (known && assertedAt <= known.roles_asserted_at) {
      const wouldRaise = input.roles.some((role) => !(JSON.parse(known.roles_json) as string[]).includes(role));
      if (assertedAt < known.roles_asserted_at || wouldRaise) return;
    }
    if (!known || known.roles_json !== JSON.stringify(input.roles)) {
      await this.upsertMember({ ...member, principalType: "user" });
    }
    sql.exec("UPDATE _member_meta SET roles_asserted_at = ?", assertedAt);
  }

  private assertionTimes: number[] = [];

  /** One person's panels and agents ask every few minutes; many more than that is a loop. */
  private limitAssertions(): void {
    const now = Date.now();
    this.assertionTimes = this.assertionTimes.filter((at) => now - at < ASSERTION_WINDOW_MS);
    if (this.assertionTimes.length >= ASSERTIONS_PER_WINDOW) {
      throw new FlamingoError("RATE_LIMITED", "Too many sign-ins with assertions for one person.", {
        hint: "Use the grant or token you have until shortly before it expires.",
      });
    }
    this.assertionTimes.push(now);
  }

  async getMember(): Promise<MemberRecord | null> {
    const row = this.ctx.storage.sql
      .exec<MemberMetaRow>("SELECT * FROM _member_meta LIMIT 1")
      .toArray()[0];
    if (!row) return null;
    return {
      memberId: row.member_id,
      orgId: row.org_id,
      principalId: row.principal_id,
      principalType: row.principal_type as PrincipalType,
      roles: JSON.parse(row.roles_json) as string[],
      dbGrants: JSON.parse(row.db_grants_json) as string[],
      opsQuotaLimit: row.ops_quota_limit,
      opsUsed: row.ops_used,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async syncTeams(teams: MemberTeamSummary[], revision?: number): Promise<void> {
    this.ctx.storage.sql.exec(
      `UPDATE _member_meta SET teams_json = ?, teams_revision = COALESCE(?, teams_revision)
       WHERE ? IS NULL OR teams_revision < ?`,
      JSON.stringify(teams), revision ?? null, revision ?? null, revision ?? null,
    );
  }

  async getMemberContext(): Promise<MemberContext | null> {
    const row = this.ctx.storage.sql.exec<{
      member_id: string; roles_json: string; db_grants_json: string; teams_json: string;
    }>("SELECT member_id, roles_json, db_grants_json, teams_json FROM _member_meta LIMIT 1").toArray()[0];
    if (!row) return null;
    const roles = JSON.parse(row.roles_json) as string[];
    return {
      id: row.member_id, roles, dbGrants: JSON.parse(row.db_grants_json) as string[],
      teams: JSON.parse(row.teams_json) as MemberTeamSummary[],
      isGuest: roles.includes("guest"),
    };
  }

  async grantDatabase(databaseId: string): Promise<string[]> {
    const now = new Date().toISOString();
    return this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql
        .exec<{ member_id: string; db_grants_json: string }>(
          "SELECT member_id, db_grants_json FROM _member_meta LIMIT 1",
        )
        .toArray()[0];
      if (!row) return [];
      const grants = new Set(JSON.parse(row.db_grants_json) as string[]);
      grants.add(databaseId);
      const next = [...grants];
      this.ctx.storage.sql.exec(
        "UPDATE _member_meta SET db_grants_json = ?, updated_at = ? WHERE member_id = ?",
        JSON.stringify(next),
        now,
        row.member_id,
      );
      return next;
    });
  }

  async recordUsage(units: number): Promise<{ allowed: boolean; opsUsed: number; limit: number | null }> {
    return this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql
        .exec<{ member_id: string; ops_quota_limit: number | null; ops_used: number }>(
          "SELECT member_id, ops_quota_limit, ops_used FROM _member_meta LIMIT 1",
        )
        .toArray()[0];
      if (!row) return { allowed: true, opsUsed: 0, limit: null };
      if (row.ops_quota_limit !== null && row.ops_used + units > row.ops_quota_limit) {
        return { allowed: false, opsUsed: row.ops_used, limit: row.ops_quota_limit };
      }
      const next = row.ops_used + units;
      this.ctx.storage.sql.exec(
        "UPDATE _member_meta SET ops_used = ? WHERE member_id = ?",
        next,
        row.member_id,
      );
      return { allowed: true, opsUsed: next, limit: row.ops_quota_limit };
    });
  }

  /* ----------------------------- Preview Browser Sessions ----------------------------- */

  async ackPreviewDisposals(sessionIds: string[]): Promise<void> {
    this.previewSessions.ackPreviewDisposals(sessionIds);
  }
  async enqueuePreviewDisposal(handle: PreviewBrowserDisposableHandle): Promise<void> {
    this.previewSessions.enqueuePreviewDisposal(handle);
  }
  async listPendingPreviewDisposals(): Promise<PreviewBrowserDisposableHandle[]> {
    return this.previewSessions.listPendingPreviewDisposals();
  }
  async getPreviewSession(sessionId?: string): Promise<PreviewBrowserSessionState | null> {
    return this.previewSessions.getPreviewSession(sessionId);
  }
  async acquirePreviewSessionLease(
    sessionId: string | undefined,
    leaseId: string,
    ttlMs?: number,
    opts?: PreviewSessionLeaseOptions,
  ): Promise<PreviewSessionLeaseResult> {
    return this.previewSessions.acquirePreviewSessionLease(sessionId, leaseId, ttlMs, opts);
  }
  async renewPreviewSessionLease(
    sessionId: string,
    leaseId: string,
    ttlMs?: number,
  ): Promise<PreviewSessionLeaseRenewResult> {
    return this.previewSessions.renewPreviewSessionLease(sessionId, leaseId, ttlMs);
  }
  async releasePreviewSessionLease(sessionId: string, leaseId: string): Promise<void> {
    this.previewSessions.releasePreviewSessionLease(sessionId, leaseId);
  }
  async savePreviewSession(
    state: PreviewBrowserSessionState,
    opts?: PreviewSessionSaveOptions,
  ): Promise<{ evicted: PreviewBrowserDisposableHandle[] }> {
    return this.previewSessions.savePreviewSession(state, opts);
  }
  async deletePreviewSession(sessionId: string, opts?: PreviewSessionDeleteOptions): Promise<boolean> {
    return this.previewSessions.deletePreviewSession(sessionId, opts);
  }
  async listPreviewSessions(): Promise<PreviewBrowserSessionState[]> {
    return this.previewSessions.listPreviewSessions();
  }
}

preserveFlamingoErrors(MemberDO);
