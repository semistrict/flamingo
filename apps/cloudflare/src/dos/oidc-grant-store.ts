export interface OidcGrantSnapshot {
  providerOrgId: string | null;
  orgName: string | null;
  orgSlug: string | null;
  name: string | null;
  username: string | null;
  email: string | null;
  roles: string[];
  expiresAt: number;
}

export interface OidcGrantRecord {
  grantId: string;
  issuer: string;
  sub: string;
  providerOrgId: string | null;
  sealedRefreshToken: string;
  version: number;
  status: "active" | "revoked";
  snapshot: OidcGrantSnapshot;
  updatedAt: number;
}

export type UpstreamOidcGrantRefreshOutcome =
  | {
      status: "ok";
      sealedRefreshToken: string;
      snapshot: OidcGrantSnapshot;
    }
  | { status: "revoked" }
  | {
      status: "unreachable";
      message: string;
      /**
       * When the upstream token endpoint already rotated the refresh token before a subsequent
       * retryable failure (e.g. JWKS timeout), persist the rotated refresh token without
       * advancing version or publishing unverified claims so the next retry never reuses the
       * spent token.
       */
      updatedSealedRefreshToken?: string;
    };

export type OidcGrantRefreshResult =
  | {
      status: "ok";
      version: number;
      snapshot: OidcGrantSnapshot;
    }
  | { status: "revoked" }
  | { status: "unreachable"; message: string };

type OidcGrantRow = {
  grant_id: string;
  issuer: string;
  sub: string;
  provider_org_id: string | null;
  sealed_refresh_token: string;
  version: number;
  status: string;
  snapshot_json: string;
  updated_at: number;
};

export interface OidcGrantStoreDeps {
  sql: SqlStorage;
}

/**
 * Per-user SQLite store for OIDC upstream refresh grants inside `UserDO`.
 *
 * A single rotating upstream refresh token may be referenced by multiple browser tabs
 * and by one or more approved CLI device logins. Keeping the rotating token in `UserDO`
 * and coalescing concurrent refreshes per `grantId` guarantees that:
 * - overlapping browser renewals and device refreshes never reuse a spent refresh token,
 * - a browser tab presenting an older cookie version receives the latest rotated snapshot
 *   without issuing a redundant upstream call,
 * - an unreachable provider leaves the stored grant intact, and
 * - upstream revocation immediately marks the grant revoked for every referencing session
 *   and device login.
 */
export class OidcGrantStore {
  private readonly inFlight = new Map<string, Promise<OidcGrantRefreshResult>>();

  constructor(private readonly deps: OidcGrantStoreDeps) {}

  ensureSchema(): void {
    this.deps.sql.exec(`
      CREATE TABLE IF NOT EXISTS _oidc_grants (
        grant_id TEXT PRIMARY KEY,
        issuer TEXT NOT NULL,
        sub TEXT NOT NULL,
        provider_org_id TEXT,
        sealed_refresh_token TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        snapshot_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  putGrant(input: {
    grantId: string;
    issuer: string;
    sub: string;
    providerOrgId: string | null;
    sealedRefreshToken: string;
    snapshot: OidcGrantSnapshot;
  }): { version: number } {
    const now = Date.now();
    this.deps.sql.exec(
      `INSERT INTO _oidc_grants (
         grant_id, issuer, sub, provider_org_id, sealed_refresh_token,
         version, status, snapshot_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, 1, 'active', ?, ?)
       ON CONFLICT(grant_id) DO UPDATE SET
         issuer = excluded.issuer,
         sub = excluded.sub,
         provider_org_id = excluded.provider_org_id,
         sealed_refresh_token = excluded.sealed_refresh_token,
         version = _oidc_grants.version + 1,
         status = 'active',
         snapshot_json = excluded.snapshot_json,
         updated_at = excluded.updated_at`,
      input.grantId,
      input.issuer,
      input.sub,
      input.providerOrgId,
      input.sealedRefreshToken,
      JSON.stringify(input.snapshot),
      now,
    );
    const row = this.getGrant(input.grantId);
    return { version: row?.version ?? 1 };
  }

  /**
   * Idempotently register a grant only if `grantId` does not already exist (used to migrate
   * legacy inline-refresh-token cookies onto a single shared `UserDO` grant without overwriting
   * an already-rotated token).
   */
  ensureGrant(input: {
    grantId: string;
    issuer: string;
    sub: string;
    providerOrgId: string | null;
    sealedRefreshToken: string;
    snapshot: OidcGrantSnapshot;
  }): { version: number } {
    const now = Date.now();
    this.deps.sql.exec(
      `INSERT OR IGNORE INTO _oidc_grants (
         grant_id, issuer, sub, provider_org_id, sealed_refresh_token,
         version, status, snapshot_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, 1, 'active', ?, ?)`,
      input.grantId,
      input.issuer,
      input.sub,
      input.providerOrgId,
      input.sealedRefreshToken,
      JSON.stringify(input.snapshot),
      now,
    );
    const row = this.getGrant(input.grantId);
    return { version: row?.version ?? 1 };
  }

  getGrant(grantId: string): OidcGrantRecord | null {
    const row = this.deps.sql
      .exec<OidcGrantRow>("SELECT * FROM _oidc_grants WHERE grant_id = ? LIMIT 1", grantId)
      .toArray()[0];
    if (!row) return null;
    let snapshot: OidcGrantSnapshot;
    try {
      snapshot = JSON.parse(row.snapshot_json) as OidcGrantSnapshot;
    } catch {
      return null;
    }
    return {
      grantId: row.grant_id,
      issuer: row.issuer,
      sub: row.sub,
      providerOrgId: row.provider_org_id,
      sealedRefreshToken: row.sealed_refresh_token,
      version: row.version,
      status: row.status === "revoked" ? "revoked" : "active",
      snapshot,
      updatedAt: row.updated_at,
    };
  }

  async refreshGrant(
    grantId: string,
    opts: {
      expectedVersion?: number;
      force?: boolean;
      refreshWindowMs: number;
    },
    runUpstream: (record: OidcGrantRecord) => Promise<UpstreamOidcGrantRefreshOutcome>,
  ): Promise<OidcGrantRefreshResult> {
    // Coalesce concurrent refresh requests for the same grant into one upstream call.
    const existingFlight = this.inFlight.get(grantId);
    if (existingFlight) {
      return existingFlight;
    }

    const record = this.getGrant(grantId);
    if (!record || record.status === "revoked") {
      return { status: "revoked" };
    }

    const now = Date.now();
    const freshEnough = now < record.snapshot.expiresAt - opts.refreshWindowMs;
    const rotatedPastCaller =
      opts.expectedVersion !== undefined &&
      record.version > opts.expectedVersion &&
      now < record.snapshot.expiresAt;
    if (!opts.force && (freshEnough || rotatedPastCaller)) {
      return {
        status: "ok",
        version: record.version,
        snapshot: record.snapshot,
      };
    }

    const flight = (async (): Promise<OidcGrantRefreshResult> => {
      const outcome = await runUpstream(record);
      if (outcome.status === "unreachable") {
        if (outcome.updatedSealedRefreshToken) {
          // Persist the already-rotated refresh token without advancing version or snapshot so
          // a retry after a transient JWKS outage never replays the consumed token.
          this.deps.sql.exec(
            `UPDATE _oidc_grants SET sealed_refresh_token = ?, updated_at = ? WHERE grant_id = ? AND status = 'active'`,
            outcome.updatedSealedRefreshToken,
            Date.now(),
            grantId,
          );
        }
        return { status: "unreachable", message: outcome.message };
      }
      if (outcome.status === "revoked") {
        this.deps.sql.exec(
          `UPDATE _oidc_grants SET status = 'revoked', updated_at = ? WHERE grant_id = ?`,
          Date.now(),
          grantId,
        );
        return { status: "revoked" };
      }
      const nextVersion = record.version + 1;
      this.deps.sql.exec(
        `UPDATE _oidc_grants
         SET provider_org_id = ?, sealed_refresh_token = ?, version = ?, status = 'active', snapshot_json = ?, updated_at = ?
         WHERE grant_id = ?`,
        outcome.snapshot.providerOrgId,
        outcome.sealedRefreshToken,
        nextVersion,
        JSON.stringify(outcome.snapshot),
        Date.now(),
        grantId,
      );
      return {
        status: "ok",
        version: nextVersion,
        snapshot: outcome.snapshot,
      };
    })().finally(() => {
      if (this.inFlight.get(grantId) === flight) {
        this.inFlight.delete(grantId);
      }
    });

    this.inFlight.set(grantId, flight);
    return flight;
  }
}
