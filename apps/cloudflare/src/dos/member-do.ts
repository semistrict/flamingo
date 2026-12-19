import { connectionKeys } from "./connections.ts";
import { KEY_TABLES_SQL } from "./database-keyring.ts";
import { ACCOUNT_TABLES, ProviderAccounts, type AccountRequest, type ProviderIdentity } from "./provider-accounts.ts";
import { MemberWorkspaceStore, WORKSPACE_TABLES_SQL } from "./member-workspace.ts";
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
  type MemberTeamSummary,
  type MemberDatabaseState,
  type MemberWorkspaceState,
  type PrincipalType,
} from "@flamingo/protocol";
import type { WorkerBindings } from "../env.ts";
import type {
  PreviewBrowserDisposableHandle,
  PreviewBrowserSessionState,
  PreviewBrowserTabState,
} from "../sites/browser-session-types.ts";
import { FlamingoDurableObject } from "./durable-object.ts";
import { preserveFlamingoErrors, setUpDurableObject } from "./entry-points.ts";
import { addMissingColumns, renameColumn } from "./sql-schema.ts";

const MAX_PREVIEW_SESSIONS_PER_MEMBER = 4;
export const MAX_TABS_PER_PREVIEW_SESSION = 8;
export const MAX_PREVIEW_DRAFT_HTML_BYTES = 512 * 1024;
export const MAX_PREVIEW_TAB_ROW_BYTES = 1024 * 1024;
const DEFAULT_PREVIEW_LEASE_MS = 60_000;
const utf8Encoder = new TextEncoder();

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

/**
 * Per-(Org, Principal) SQLite Durable Object (`mem:<orgId>:<principalId>`).
 * Models org membership for both human Users and first-class Agents, holding
 * org-level roles, database grants, and per-principal op attribution/caps.
 */
export class MemberDO extends FlamingoDurableObject {
  constructor(ctx: DurableObjectState, bindings: WorkerBindings) {
    super(ctx, bindings);
    this.workspace = new MemberWorkspaceStore(ctx.storage);
    setUpDurableObject(ctx, async () => {
      ctx.storage.sql.exec(KEY_TABLES_SQL + ACCOUNT_TABLES + WORKSPACE_TABLES_SQL);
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
        CREATE TABLE IF NOT EXISTS _preview_browser_sessions (
          session_id TEXT PRIMARY KEY,
          state_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          lease_id TEXT,
          lease_expires_at INTEGER,
          version INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS _preview_browser_tabs (
          session_id TEXT NOT NULL,
          tab_id TEXT NOT NULL,
          tab_index INTEGER NOT NULL,
          state_json TEXT NOT NULL,
          PRIMARY KEY (session_id, tab_id)
        );
        CREATE TABLE IF NOT EXISTS _preview_browser_pending_disposals (
          session_id TEXT PRIMARY KEY,
          handle_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
      `);
      addMissingColumns(ctx.storage.sql, [
        ["_member_meta", "teams_json", "TEXT NOT NULL DEFAULT '[]'"],
        ["_member_meta", "teams_revision", "INTEGER NOT NULL DEFAULT 0"],
      ]);
      const cols = new Set(
        this.ctx.storage.sql
          .exec<{ name: string }>("PRAGMA table_info(_preview_browser_sessions)")
          .toArray()
          .map((c) => c.name),
      );
      if (!cols.has("lease_id")) {
        this.ctx.storage.sql.exec("ALTER TABLE _preview_browser_sessions ADD COLUMN lease_id TEXT");
      }
      if (!cols.has("lease_expires_at")) {
        this.ctx.storage.sql.exec("ALTER TABLE _preview_browser_sessions ADD COLUMN lease_expires_at INTEGER");
      }
      if (!cols.has("version")) {
        this.ctx.storage.sql.exec(
          "ALTER TABLE _preview_browser_sessions ADD COLUMN version INTEGER NOT NULL DEFAULT 0",
        );
      }
    });
  }

  private accounts?: ProviderAccounts;
  private readonly workspace: MemberWorkspaceStore;

  /* ----------------------------- Workspace & Inbox ----------------------------- */

  async getWorkspaceState(): Promise<MemberWorkspaceState> {
    return this.workspace.getWorkspaceState();
  }

  async getDatabaseWorkspaceState(databaseId: string): Promise<MemberDatabaseState | null> {
    return this.workspace.getDatabaseState(databaseId);
  }

  async setDatabaseStarred(databaseId: string, starred: boolean): Promise<MemberDatabaseState> {
    return this.workspace.setDatabaseStarred(databaseId, starred);
  }

  async setDatabaseMuted(databaseId: string, muted: boolean): Promise<MemberDatabaseState> {
    return this.workspace.setDatabaseMuted(databaseId, muted);
  }

  async recordDatabaseOpen(input: {
    databaseId: string;
    surface: DatabaseSurface;
    openedAt?: string;
  }): Promise<MemberDatabaseState> {
    return this.workspace.recordDatabaseOpen(input);
  }

  async recordDatabaseEdit(input: {
    databaseId: string;
    summary?: string | null;
    editedAt?: string;
  }): Promise<MemberDatabaseState> {
    return this.workspace.recordDatabaseEdit(input);
  }

  async removeDatabaseState(databaseId: string): Promise<void> {
    this.workspace.removeDatabaseState(databaseId);
  }

  async appendInboxEvent(input: AppendInboxEventInput): Promise<InboxEvent> {
    return this.workspace.appendInboxEvent(input);
  }

  async queryInbox(input: InboxQueryInput = {}): Promise<InboxQueryResponse> {
    return this.workspace.queryInbox(input);
  }

  async watchInbox(input: InboxWatchInput = {}): Promise<InboxWatchResponse> {
    return this.workspace.watchInbox(input);
  }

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
        .exec<{
          member_id: string;
          org_id: string;
          principal_id: string;
          principal_type: string;
          roles_json: string;
          db_grants_json: string;
          ops_quota_limit: number | null;
          ops_used: number;
          created_at: string;
        }>("SELECT * FROM _member_meta LIMIT 1")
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

  async getMember(): Promise<MemberRecord | null> {
    const row = this.ctx.storage.sql
      .exec<{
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
      }>("SELECT * FROM _member_meta LIMIT 1")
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

  private assemblePreviewSessionSync(row: {
    session_id: string;
    state_json: string;
    version?: number;
  }): PreviewBrowserSessionState {
    const parsed = JSON.parse(row.state_json) as PreviewBrowserSessionState;
    const tabRows = this.ctx.storage.sql
      .exec<{ state_json: string }>(
        "SELECT state_json FROM _preview_browser_tabs WHERE session_id = ? ORDER BY tab_index ASC",
        row.session_id,
      )
      .toArray();
    const tabs =
      tabRows.length > 0
        ? tabRows.map((r) => JSON.parse(r.state_json) as PreviewBrowserTabState)
        : parsed.tabs;
    return {
      ...parsed,
      tabs,
      version: typeof row.version === "number" ? row.version : (parsed.version ?? 0),
    };
  }

  private toDisposableHandle(state: PreviewBrowserSessionState): PreviewBrowserDisposableHandle {
    const contextIds = new Set<string>();
    if (state.browserContextId) contextIds.add(state.browserContextId);
    for (const tab of state.tabs) {
      if (tab.browserContextId) contextIds.add(tab.browserContextId);
    }
    return {
      sessionId: state.sessionId,
      backendKind: state.backendKind,
      ...(state.cdpSessionId ? { cdpSessionId: state.cdpSessionId } : {}),
      browserContextIds: [...contextIds],
    };
  }

  private deletePreviewSessionSync(sessionId: string): void {
    this.ctx.storage.sql.exec("DELETE FROM _preview_browser_tabs WHERE session_id = ?", sessionId);
    this.ctx.storage.sql.exec("DELETE FROM _preview_browser_sessions WHERE session_id = ?", sessionId);
  }

  private enqueuePendingDisposalsSync(handles: readonly PreviewBrowserDisposableHandle[], now: number): void {
    for (const handle of handles) {
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO _preview_browser_pending_disposals (session_id, handle_json, created_at)
         VALUES (?, ?, ?)`,
        handle.sessionId,
        JSON.stringify(handle),
        now,
      );
    }
  }

  private peekPendingDisposalsSync(): PreviewBrowserDisposableHandle[] {
    const rows = this.ctx.storage.sql
      .exec<{ handle_json: string }>(
        "SELECT handle_json FROM _preview_browser_pending_disposals ORDER BY created_at ASC",
      )
      .toArray();
    return rows.map((r) => JSON.parse(r.handle_json) as PreviewBrowserDisposableHandle);
  }

  private pruneExpiredPreviewSessionsSync(now: number): void {
    const expired = this.ctx.storage.sql
      .exec<{ session_id: string; state_json: string; version: number }>(
        "SELECT session_id, state_json, version FROM _preview_browser_sessions WHERE expires_at <= ?",
        now,
      )
      .toArray();
    const evicted: PreviewBrowserDisposableHandle[] = [];
    for (const row of expired) {
      evicted.push(this.toDisposableHandle(this.assemblePreviewSessionSync(row)));
      this.deletePreviewSessionSync(row.session_id);
    }
    this.enqueuePendingDisposalsSync(evicted, now);
  }

  async ackPreviewDisposals(sessionIds: string[]): Promise<void> {
    if (sessionIds.length === 0) return;
    this.ctx.storage.transactionSync(() => {
      for (const id of sessionIds) {
        this.ctx.storage.sql.exec("DELETE FROM _preview_browser_pending_disposals WHERE session_id = ?", id);
      }
    });
  }

  async listPendingPreviewDisposals(): Promise<PreviewBrowserDisposableHandle[]> {
    return this.ctx.storage.transactionSync(() => this.peekPendingDisposalsSync());
  }

  private validatePreviewSessionBounds(state: PreviewBrowserSessionState): string[] {
    if (state.tabs.length > MAX_TABS_PER_PREVIEW_SESSION) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Preview browser sessions are limited to ${MAX_TABS_PER_PREVIEW_SESSION} open tabs.`,
        { hint: "Close an unused tab with browser_tabs({ action: 'close', index }) before opening another." },
      );
    }
    const encodedTabs: string[] = [];
    for (const tab of state.tabs) {
      if (tab.draftHtml !== undefined) {
        const bytes = utf8Encoder.encode(tab.draftHtml).byteLength;
        if (bytes > MAX_PREVIEW_DRAFT_HTML_BYTES) {
          throw new FlamingoError(
            "INVALID_QUERY",
            `Draft preview HTML (${bytes} bytes) exceeds the ${MAX_PREVIEW_DRAFT_HTML_BYTES}-byte limit.`,
            { hint: "Reduce inline HTML size or save large assets to flamingo:pages." },
          );
        }
      }
      if (tab.history) {
        for (const entry of tab.history) {
          if (entry.draftHtml !== undefined && utf8Encoder.encode(entry.draftHtml).byteLength > MAX_PREVIEW_DRAFT_HTML_BYTES) {
            throw new FlamingoError(
              "INVALID_QUERY",
              `History draft HTML exceeds the ${MAX_PREVIEW_DRAFT_HTML_BYTES}-byte limit.`,
            );
          }
        }
      }
      const encoded = JSON.stringify(tab);
      const rowBytes = utf8Encoder.encode(encoded).byteLength;
      if (rowBytes > MAX_PREVIEW_TAB_ROW_BYTES) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Encoded preview tab state (${rowBytes} bytes) exceeds the ${MAX_PREVIEW_TAB_ROW_BYTES}-byte storage limit.`,
          { hint: "Clear console/network logs or reduce inline draft HTML size." },
        );
      }
      encodedTabs.push(encoded);
    }
    return encodedTabs;
  }

  async getPreviewSession(sessionId?: string): Promise<PreviewBrowserSessionState | null> {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      this.pruneExpiredPreviewSessionsSync(now);
      const row = sessionId
        ? this.ctx.storage.sql
            .exec<{ session_id: string; state_json: string; version: number }>(
              "SELECT session_id, state_json, version FROM _preview_browser_sessions WHERE session_id = ? LIMIT 1",
              sessionId,
            )
            .toArray()[0]
        : this.ctx.storage.sql
            .exec<{ session_id: string; state_json: string; version: number }>(
              "SELECT session_id, state_json, version FROM _preview_browser_sessions ORDER BY updated_at DESC LIMIT 1",
            )
            .toArray()[0];
      return row ? this.assemblePreviewSessionSync(row) : null;
    });
  }

  async acquirePreviewSessionLease(
    sessionId: string | undefined,
    leaseId: string,
    ttlMs = DEFAULT_PREVIEW_LEASE_MS,
  ): Promise<
    | { acquired: true; state: PreviewBrowserSessionState | null; evicted: PreviewBrowserDisposableHandle[] }
    | { acquired: false; sessionId: string; retryAfterMs: number; evicted: PreviewBrowserDisposableHandle[] }
  > {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      this.pruneExpiredPreviewSessionsSync(now);
      const evicted = this.peekPendingDisposalsSync();
      const row = sessionId
        ? this.ctx.storage.sql
            .exec<{
              session_id: string;
              state_json: string;
              lease_id: string | null;
              lease_expires_at: number | null;
              version: number;
            }>(
              "SELECT session_id, state_json, lease_id, lease_expires_at, version FROM _preview_browser_sessions WHERE session_id = ? LIMIT 1",
              sessionId,
            )
            .toArray()[0]
        : this.ctx.storage.sql
            .exec<{
              session_id: string;
              state_json: string;
              lease_id: string | null;
              lease_expires_at: number | null;
              version: number;
            }>(
              "SELECT session_id, state_json, lease_id, lease_expires_at, version FROM _preview_browser_sessions ORDER BY updated_at DESC LIMIT 1",
            )
            .toArray()[0];
      if (!row) {
        return { acquired: true as const, state: null, evicted };
      }
      if (row.lease_id && row.lease_id !== leaseId && row.lease_expires_at !== null && row.lease_expires_at > now) {
        return {
          acquired: false as const,
          sessionId: row.session_id,
          retryAfterMs: Math.max(50, row.lease_expires_at - now),
          evicted,
        };
      }
      this.ctx.storage.sql.exec(
        "UPDATE _preview_browser_sessions SET lease_id = ?, lease_expires_at = ? WHERE session_id = ?",
        leaseId,
        now + ttlMs,
        row.session_id,
      );
      return {
        acquired: true as const,
        state: this.assemblePreviewSessionSync(row),
        evicted,
      };
    });
  }

  async releasePreviewSessionLease(sessionId: string, leaseId: string): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "UPDATE _preview_browser_sessions SET lease_id = NULL, lease_expires_at = NULL WHERE session_id = ? AND lease_id = ?",
        sessionId,
        leaseId,
      );
    });
  }

  async savePreviewSession(
    state: PreviewBrowserSessionState,
    opts?: { leaseId?: string; expectedVersion?: number; releaseLease?: boolean },
  ): Promise<{ evicted: PreviewBrowserDisposableHandle[] }> {
    const encodedTabs = this.validatePreviewSessionBounds(state);
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      this.pruneExpiredPreviewSessionsSync(now);
      const existing = this.ctx.storage.sql
        .exec<{ lease_id: string | null; lease_expires_at: number | null; version: number }>(
          "SELECT lease_id, lease_expires_at, version FROM _preview_browser_sessions WHERE session_id = ? LIMIT 1",
          state.sessionId,
        )
        .toArray()[0];

      if (opts?.leaseId) {
        if (!existing) {
          throw new FlamingoError(
            "NOT_FOUND",
            `Preview browser session '${state.sessionId}' was closed or expired before state could be saved.`,
            { hint: "Call browser_navigate to start a fresh preview browser session." },
          );
        }
        const leaseMatches =
          existing.lease_id === opts.leaseId &&
          existing.lease_expires_at !== null &&
          existing.lease_expires_at > now;
        const versionMatches =
          opts.expectedVersion === undefined || existing.version === opts.expectedVersion;
        if (!leaseMatches || !versionMatches) {
          throw new FlamingoError(
            "VERSION_CONFLICT",
            `Preview browser session '${state.sessionId}' lease expired or was superseded by another operation.`,
            { retryable: true, hint: "Retry the browser action against the latest session state." },
          );
        }
      }

      const nextVersion = (existing?.version ?? 0) + 1;
      const headerState: PreviewBrowserSessionState = {
        ...state,
        tabs: [],
        version: nextVersion,
      };
      const keepLease = opts?.leaseId && opts.releaseLease === false;
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO _preview_browser_sessions
         (session_id, state_json, updated_at, expires_at, lease_id, lease_expires_at, version)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        state.sessionId,
        JSON.stringify(headerState),
        state.updatedAt,
        state.expiresAt,
        keepLease ? opts.leaseId! : null,
        keepLease ? now + DEFAULT_PREVIEW_LEASE_MS : null,
        nextVersion,
      );

      this.ctx.storage.sql.exec("DELETE FROM _preview_browser_tabs WHERE session_id = ?", state.sessionId);
      for (let i = 0; i < state.tabs.length; i += 1) {
        const tab = state.tabs[i]!;
        this.ctx.storage.sql.exec(
          `INSERT INTO _preview_browser_tabs (session_id, tab_id, tab_index, state_json)
           VALUES (?, ?, ?, ?)`,
          state.sessionId,
          tab.tabId,
          i,
          encodedTabs[i]!,
        );
      }

      const rows = this.ctx.storage.sql
        .exec<{ session_id: string; state_json: string; version: number }>(
          "SELECT session_id, state_json, version FROM _preview_browser_sessions ORDER BY updated_at DESC",
        )
        .toArray();
      const lruEvicted: PreviewBrowserDisposableHandle[] = [];
      for (const stale of rows.slice(MAX_PREVIEW_SESSIONS_PER_MEMBER)) {
        lruEvicted.push(this.toDisposableHandle(this.assemblePreviewSessionSync(stale)));
        this.deletePreviewSessionSync(stale.session_id);
      }
      this.enqueuePendingDisposalsSync(lruEvicted, now);
      const evicted = this.peekPendingDisposalsSync();
      return { evicted };
    });
  }

  async deletePreviewSession(
    sessionId: string,
    opts?: { leaseId?: string; expectedVersion?: number; queueDisposal?: boolean },
  ): Promise<boolean> {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<{
          session_id: string;
          state_json: string;
          lease_id: string | null;
          lease_expires_at: number | null;
          version: number;
        }>(
          "SELECT session_id, state_json, lease_id, lease_expires_at, version FROM _preview_browser_sessions WHERE session_id = ? LIMIT 1",
          sessionId,
        )
        .toArray()[0];
      if (!existing) return false;
      if (opts?.leaseId) {
        const leaseMatches =
          existing.lease_id === opts.leaseId &&
          existing.lease_expires_at !== null &&
          existing.lease_expires_at > now;
        const versionMatches =
          opts.expectedVersion === undefined || existing.version === opts.expectedVersion;
        if (!leaseMatches || !versionMatches) {
          throw new FlamingoError(
            "VERSION_CONFLICT",
            `Preview browser session '${sessionId}' lease expired or was updated before deletion.`,
            { retryable: true, hint: "Retry closing the preview session against its latest state." },
          );
        }
      }
      if (opts?.queueDisposal) {
        this.enqueuePendingDisposalsSync([this.toDisposableHandle(this.assemblePreviewSessionSync(existing))], now);
      }
      this.deletePreviewSessionSync(sessionId);
      return true;
    });
  }

  async listPreviewSessions(): Promise<PreviewBrowserSessionState[]> {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      this.pruneExpiredPreviewSessionsSync(now);
      return this.ctx.storage.sql
        .exec<{ session_id: string; state_json: string; version: number }>(
          "SELECT session_id, state_json, version FROM _preview_browser_sessions ORDER BY updated_at DESC",
        )
        .toArray()
        .map((r) => this.assemblePreviewSessionSync(r));
    });
  }
}

preserveFlamingoErrors(MemberDO);
