import { DurableObject } from "cloudflare:workers";
import type { MemberContext, PrincipalType } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import type { PreviewBrowserSessionState } from "../sites/browser-session-types.ts";
import { preserveFlamingoErrors, setUpDurableObject } from "./entry-points.ts";
import { renameColumn } from "./sql-schema.ts";

const MAX_PREVIEW_SESSIONS_PER_MEMBER = 4;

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
export class MemberDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    setUpDurableObject(ctx, async () => {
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
          expires_at INTEGER NOT NULL
        );
      `);
    });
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

  async getMemberContext(): Promise<MemberContext | null> {
    const rec = await this.getMember();
    if (!rec) return null;
    return { id: rec.memberId, roles: rec.roles, dbGrants: rec.dbGrants };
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

  private pruneExpiredPreviewSessionsSync(now: number): void {
    this.ctx.storage.sql.exec("DELETE FROM _preview_browser_sessions WHERE expires_at <= ?", now);
  }

  async getPreviewSession(sessionId?: string): Promise<PreviewBrowserSessionState | null> {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      this.pruneExpiredPreviewSessionsSync(now);
      const row = sessionId
        ? this.ctx.storage.sql
            .exec<{ state_json: string }>(
              "SELECT state_json FROM _preview_browser_sessions WHERE session_id = ? LIMIT 1",
              sessionId,
            )
            .toArray()[0]
        : this.ctx.storage.sql
            .exec<{ state_json: string }>(
              "SELECT state_json FROM _preview_browser_sessions ORDER BY updated_at DESC LIMIT 1",
            )
            .toArray()[0];
      return row ? (JSON.parse(row.state_json) as PreviewBrowserSessionState) : null;
    });
  }

  async savePreviewSession(state: PreviewBrowserSessionState): Promise<void> {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.pruneExpiredPreviewSessionsSync(now);
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO _preview_browser_sessions (session_id, state_json, updated_at, expires_at)
         VALUES (?, ?, ?, ?)`,
        state.sessionId,
        JSON.stringify(state),
        state.updatedAt,
        state.expiresAt,
      );
      const rows = this.ctx.storage.sql
        .exec<{ session_id: string }>(
          "SELECT session_id FROM _preview_browser_sessions ORDER BY updated_at DESC",
        )
        .toArray();
      for (const stale of rows.slice(MAX_PREVIEW_SESSIONS_PER_MEMBER)) {
        this.ctx.storage.sql.exec(
          "DELETE FROM _preview_browser_sessions WHERE session_id = ?",
          stale.session_id,
        );
      }
    });
  }

  async deletePreviewSession(sessionId: string): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<{ session_id: string }>(
          "SELECT session_id FROM _preview_browser_sessions WHERE session_id = ? LIMIT 1",
          sessionId,
        )
        .toArray()[0];
      if (!existing) return false;
      this.ctx.storage.sql.exec(
        "DELETE FROM _preview_browser_sessions WHERE session_id = ?",
        sessionId,
      );
      return true;
    });
  }

  async listPreviewSessions(): Promise<PreviewBrowserSessionState[]> {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      this.pruneExpiredPreviewSessionsSync(now);
      return this.ctx.storage.sql
        .exec<{ state_json: string }>(
          "SELECT state_json FROM _preview_browser_sessions ORDER BY updated_at DESC",
        )
        .toArray()
        .map((r) => JSON.parse(r.state_json) as PreviewBrowserSessionState);
    });
  }
}

preserveFlamingoErrors(MemberDO);
