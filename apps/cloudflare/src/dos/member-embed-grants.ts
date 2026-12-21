import type { EmbeddingApp } from "@flamingo/protocol";

/**
 * Apps a member has allowed to show Flamingo pages signed in as them (`src/embed/grants.ts`).
 * A grant's credential is sealed and held by the browser; the rows here are what keep it valid.
 */
export const EMBED_GRANT_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _embed_grants (
    id TEXT PRIMARY KEY,
    origin TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _embed_membership (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    active INTEGER NOT NULL,
    checked_at INTEGER NOT NULL
  );
`;

/** One per browser and app; past this, the oldest ends. */
const MAX_GRANTS = 100;

/** Whether the identity provider still lists the member, as last checked for their embeds. */
export interface EmbedMembership {
  active: boolean;
  checkedAt: number;
}

export class MemberEmbedGrantsStore {
  constructor(private readonly storage: Pick<DurableObjectStorage, "sql" | "transactionSync">) {}

  /** Record a grant, just approved by the member (so their membership was just confirmed too). */
  add(grant: { id: string; origin: string; expiresAt: number }): void {
    const now = Date.now();
    this.storage.transactionSync(() => {
      const { sql } = this.storage;
      sql.exec("DELETE FROM _embed_grants WHERE expires_at <= ?", now);
      sql.exec(
        "INSERT INTO _embed_grants (id, origin, created_at, expires_at) VALUES (?, ?, ?, ?)",
        grant.id,
        grant.origin,
        now,
        grant.expiresAt,
      );
      sql.exec(
        "DELETE FROM _embed_grants WHERE id NOT IN (SELECT id FROM _embed_grants ORDER BY created_at DESC, id DESC LIMIT ?)",
        MAX_GRANTS,
      );
      this.recordMembership(true);
    });
  }

  /** The state a grant depends on, or `null` once it was revoked or expired. */
  check(id: string): EmbedMembership | null {
    if (!this.activeIds().includes(id)) return null;
    const row = this.storage.sql
      .exec<{ active: number; checked_at: number }>("SELECT active, checked_at FROM _embed_membership")
      .toArray()[0];
    return { active: row?.active === 1, checkedAt: row?.checked_at ?? 0 };
  }

  activeIds(): string[] {
    return this.storage.sql
      .exec<{ id: string }>("SELECT id FROM _embed_grants WHERE expires_at > ?", Date.now())
      .toArray()
      .map((row) => row.id);
  }

  recordMembership(active: boolean): void {
    this.storage.sql.exec(
      `INSERT INTO _embed_membership (id, active, checked_at) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET active = excluded.active, checked_at = excluded.checked_at`,
      active ? 1 : 0,
      Date.now(),
    );
  }

  listApps(): EmbeddingApp[] {
    return this.storage.sql
      .exec<{ origin: string; allowed_at: number; expires_at: number }>(
        `SELECT origin, MAX(created_at) AS allowed_at, MAX(expires_at) AS expires_at
         FROM _embed_grants WHERE expires_at > ? GROUP BY origin ORDER BY origin`,
        Date.now(),
      )
      .toArray()
      .map((row) => ({
        origin: row.origin,
        allowedAt: new Date(row.allowed_at).toISOString(),
        expiresAt: new Date(row.expires_at).toISOString(),
      }));
  }

  /** End an app's access, in every browser the member allowed it in. */
  revokeApp(origin: string): boolean {
    return this.storage.sql.exec("DELETE FROM _embed_grants WHERE origin = ?", origin).rowsWritten > 0;
  }
}
