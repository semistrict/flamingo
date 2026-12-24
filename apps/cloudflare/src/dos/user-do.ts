import type { WorkerBindings } from "../env.ts";
import { performOidcGrantRefresh } from "../sign-in/oidc-refresh.ts";
import type { SignInEnvOverrides } from "../sign-in/types.ts";
import {
  DeviceCodeStore,
  type DeviceApproval,
  type DeviceCodeRedemption,
  type OpenDeviceCodeInput,
  type PendingDeviceCode,
} from "./device-code-store.ts";
import {
  OidcGrantStore,
  type OidcGrantRefreshResult,
  type OidcGrantSnapshot,
} from "./oidc-grant-store.ts";
import { OrgSlugLookupStore } from "./org-slug-lookup-store.ts";
import { FlamingoDurableObject } from "./durable-object.ts";
import { preserveFlamingoErrors, setUpDurableObject } from "./entry-points.ts";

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
 * and tracks which Orgs the user belongs to without any global registry DO.
 *
 * A pending device login also gets an instance of its own (`dev:<userCode>`), which holds only that
 * login until it is redeemed or expires: whose login it is stays unknown until someone approves it.
 */
export class UserDO extends FlamingoDurableObject {
  private readonly deviceCode: DeviceCodeStore;
  private readonly orgSlug: OrgSlugLookupStore;
  private readonly oidcGrants: OidcGrantStore;

  constructor(ctx: DurableObjectState, bindings: WorkerBindings) {
    super(ctx, bindings);
    this.deviceCode = new DeviceCodeStore(ctx.storage);
    this.orgSlug = new OrgSlugLookupStore(ctx.storage);
    this.oidcGrants = new OidcGrantStore({ sql: this.ctx.storage.sql });
    setUpDurableObject(ctx, async () => {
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
        CREATE TABLE IF NOT EXISTS _org_links (
          org_id TEXT PRIMARY KEY,
          joined_at TEXT NOT NULL
        );
      `);
      this.oidcGrants.ensureSchema();
    });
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

  async linkOrg(orgId: string): Promise<{ linked: true; orgId: string }> {
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO _org_links (org_id, joined_at) VALUES (?, ?)",
      orgId,
      now,
    );
    return { linked: true, orgId };
  }

  async unlinkOrg(orgId: string): Promise<{ unlinked: true; orgId: string }> {
    this.ctx.storage.sql.exec("DELETE FROM _org_links WHERE org_id = ?", orgId);
    return { unlinked: true, orgId };
  }

  async listOrgs(): Promise<Array<{ orgId: string; joinedAt: string }>> {
    return this.ctx.storage.sql
      .exec<{ org_id: string; joined_at: string }>(
        "SELECT org_id, joined_at FROM _org_links ORDER BY joined_at ASC",
      )
      .toArray()
      .map((r) => ({ orgId: r.org_id, joinedAt: r.joined_at }));
  }

  /* ----------------------------- Pending device login (`dev:<userCode>` instances) ----------------------------- */

  async openDeviceCode(input: OpenDeviceCodeInput): Promise<boolean> {
    return this.deviceCode.open(input);
  }

  async pendingDeviceCode(): Promise<PendingDeviceCode | null> {
    return this.deviceCode.pending();
  }

  async approveDeviceCode(approval: DeviceApproval): Promise<boolean> {
    return this.deviceCode.approve(approval);
  }

  async redeemDeviceCode(secret: string): Promise<DeviceCodeRedemption> {
    return this.deviceCode.redeem(secret);
  }

  /** Only device codes set an alarm: theirs is the code's expiry. */
  async alarm(): Promise<void> {
    await this.deviceCode.expire();
  }

  /* ----------------------------- Organization slug lookup (`slug:<orgSlug>` instances) ----------------------------- */

  async resolveOrgSlug(): Promise<string | null> {
    return this.orgSlug.resolve();
  }

  async followOrgSlug(orgId: string | null): Promise<void> {
    return this.orgSlug.follow(orgId);
  }

  async claimOrgSlug(orgId: string): Promise<boolean> {
    return this.orgSlug.claim(orgId);
  }

  async releaseOrgSlug(orgId: string): Promise<boolean> {
    return this.orgSlug.release(orgId);
  }

  /* ----------------------------- Shared OIDC refresh grants (`usr:<userId>` instances) ----------------------------- */

  async putOidcGrant(input: {
    grantId: string;
    issuer: string;
    sub: string;
    providerOrgId: string | null;
    sealedRefreshToken: string;
    snapshot: OidcGrantSnapshot;
  }): Promise<{ version: number }> {
    return this.oidcGrants.putGrant(input);
  }

  async ensureOidcGrant(input: {
    grantId: string;
    issuer: string;
    sub: string;
    providerOrgId: string | null;
    sealedRefreshToken: string;
    snapshot: OidcGrantSnapshot;
  }): Promise<{ version: number }> {
    return this.oidcGrants.ensureGrant(input);
  }

  async refreshOidcGrant(
    grantId: string,
    opts: {
      expectedVersion?: number;
      force?: boolean;
      refreshWindowMs: number;
      envOverrides?: SignInEnvOverrides;
    },
  ): Promise<OidcGrantRefreshResult> {
    const effectiveEnv = opts.envOverrides ? { ...this.env, ...opts.envOverrides } : this.env;
    return this.oidcGrants.refreshGrant(
      grantId,
      {
        expectedVersion: opts.expectedVersion,
        force: opts.force,
        refreshWindowMs: opts.refreshWindowMs,
      },
      (record) => performOidcGrantRefresh(effectiveEnv, record),
    );
  }
}

preserveFlamingoErrors(UserDO);
