import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env.ts";
import type { FlamingoSession } from "../bouncer.ts";
import { preserveFlamingoErrors } from "./rpc-errors.ts";

export interface UserProfile {
  userId: string;
  email: string | null;
  displayName: string | null;
  issuer: string | null;
  externalSub: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Global per-user SQLite Durable Object (`usr:<userId>`).
 * Maps delegated external OIDC identity `(issuer, sub)` to a global Flamingo user
 * and tracks which Tenants the user belongs to without any global registry DO.
 * Also holds the user's browser sessions (Bouncer tokens are too large for a cookie).
 */
export class UserDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS _user_meta (
          user_id TEXT PRIMARY KEY,
          email TEXT,
          display_name TEXT,
          issuer TEXT,
          external_sub TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS _tenant_links (
          tenant_id TEXT PRIMARY KEY,
          joined_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS _browser_sessions (
          sid TEXT PRIMARY KEY,
          session_json TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        );
      `);
    });
  }

  /** Create or replace a browser session; it lives `ttlMs` from now. Prunes expired sessions. */
  async putSession(sid: string, session: FlamingoSession, ttlMs: number): Promise<void> {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM _browser_sessions WHERE expires_at <= ?", now);
      this.ctx.storage.sql.exec(
        `INSERT INTO _browser_sessions (sid, session_json, expires_at) VALUES (?, ?, ?)
         ON CONFLICT(sid) DO UPDATE SET session_json = excluded.session_json, expires_at = excluded.expires_at`,
        sid,
        JSON.stringify(session),
        now + ttlMs,
      );
    });
  }

  async getSession(sid: string): Promise<FlamingoSession | null> {
    const row = this.ctx.storage.sql
      .exec<{ session_json: string }>(
        "SELECT session_json FROM _browser_sessions WHERE sid = ? AND expires_at > ?",
        sid,
        Date.now(),
      )
      .toArray()[0];
    return row ? (JSON.parse(row.session_json) as FlamingoSession) : null;
  }

  async deleteSession(sid: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM _browser_sessions WHERE sid = ?", sid);
  }

  async upsertUser(input: {
    userId: string;
    email?: string | null;
    displayName?: string | null;
    issuer?: string | null;
    externalSub?: string | null;
  }): Promise<UserProfile> {
    const now = new Date().toISOString();
    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<{
          user_id: string;
          email: string | null;
          display_name: string | null;
          issuer: string | null;
          external_sub: string | null;
          created_at: string;
        }>("SELECT * FROM _user_meta WHERE user_id = ?", input.userId)
        .toArray()[0];

      if (!existing) {
        this.ctx.storage.sql.exec(
          `INSERT INTO _user_meta (user_id, email, display_name, issuer, external_sub, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          input.userId,
          input.email ?? null,
          input.displayName ?? null,
          input.issuer ?? null,
          input.externalSub ?? null,
          now,
          now,
        );
        return {
          userId: input.userId,
          email: input.email ?? null,
          displayName: input.displayName ?? null,
          issuer: input.issuer ?? null,
          externalSub: input.externalSub ?? null,
          createdAt: now,
          updatedAt: now,
        };
      }

      const email = input.email !== undefined ? input.email : existing.email;
      const displayName =
        input.displayName !== undefined ? input.displayName : existing.display_name;
      const issuer = input.issuer !== undefined ? input.issuer : existing.issuer;
      const externalSub =
        input.externalSub !== undefined ? input.externalSub : existing.external_sub;

      this.ctx.storage.sql.exec(
        `UPDATE _user_meta SET email = ?, display_name = ?, issuer = ?, external_sub = ?, updated_at = ?
         WHERE user_id = ?`,
        email,
        displayName,
        issuer,
        externalSub,
        now,
        input.userId,
      );
      return {
        userId: existing.user_id,
        email,
        displayName,
        issuer,
        externalSub,
        createdAt: existing.created_at,
        updatedAt: now,
      };
    });
  }

  async getUser(): Promise<UserProfile | null> {
    const row = this.ctx.storage.sql
      .exec<{
        user_id: string;
        email: string | null;
        display_name: string | null;
        issuer: string | null;
        external_sub: string | null;
        created_at: string;
        updated_at: string;
      }>("SELECT * FROM _user_meta LIMIT 1")
      .toArray()[0];
    if (!row) return null;
    return {
      userId: row.user_id,
      email: row.email,
      displayName: row.display_name,
      issuer: row.issuer,
      externalSub: row.external_sub,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async linkTenant(tenantId: string): Promise<{ linked: true; tenantId: string }> {
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO _tenant_links (tenant_id, joined_at) VALUES (?, ?)",
      tenantId,
      now,
    );
    return { linked: true, tenantId };
  }

  async unlinkTenant(tenantId: string): Promise<{ unlinked: true; tenantId: string }> {
    this.ctx.storage.sql.exec("DELETE FROM _tenant_links WHERE tenant_id = ?", tenantId);
    return { unlinked: true, tenantId };
  }

  async listTenants(): Promise<Array<{ tenantId: string; joinedAt: string }>> {
    return this.ctx.storage.sql
      .exec<{ tenant_id: string; joined_at: string }>(
        "SELECT tenant_id, joined_at FROM _tenant_links ORDER BY joined_at ASC",
      )
      .toArray()
      .map((r) => ({ tenantId: r.tenant_id, joinedAt: r.joined_at }));
  }
}

preserveFlamingoErrors(UserDO);
