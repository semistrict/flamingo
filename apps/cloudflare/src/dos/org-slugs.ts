import {
  appendSlugSuffix,
  FlamingoError,
  isReservedSubdomain,
  isValidSlug,
  MAX_SLUG_LENGTH,
  SLUG_PATTERN,
  slugifyName,
} from "@flamingo/protocol";

export const SLUG_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _database_slugs (
    database_id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _database_slug_aliases (
    slug TEXT PRIMARY KEY,
    database_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_database_slug_aliases_db ON _database_slug_aliases(database_id);
`;

const RAW_DATABASE_ID_RE = /^db_[A-Za-z0-9]+$/;
const MAX_COLLISION_ATTEMPTS = 1000;

export interface ResolvedDatabaseSlug {
  databaseId: string;
  slug: string;
  /** Set when matched via a prior slug in `_database_slug_aliases` (caller should 308 redirect to `slug`). */
  redirectFrom?: string;
}

/** Validate and normalize a user-supplied database or organization slug. */
export function validateSlugInput(rawSlug: string, kind: "database" | "organization" = "database"): string {
  const slug = rawSlug.trim().toLowerCase();
  if (!SLUG_PATTERN.test(slug)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid ${kind} slug '${rawSlug}': must be 1-${MAX_SLUG_LENGTH} lowercase letters, digits, or hyphens, starting and ending with a letter or digit.`,
      {
        hint: "Use lowercase letters, numbers, and hyphens only (for example, 'issue-tracker' or 'q4-roadmap').",
      },
    );
  }
  if (isReservedSubdomain(slug)) {
    throw new FlamingoError("INVALID_QUERY", `The ${kind} slug '${slug}' is reserved by Flamingo.`, {
      hint: `Choose a different slug (for example, '${appendSlugSuffix(slug, "site")}').`,
    });
  }
  return slug;
}

/**
 * Org-local database URL slug store (`_database_slugs`).
 * Owns unique per-org app slugs with automatic collision disambiguation (`-2`, `-3`, ...),
 * lazy/constructor backfill for pre-existing databases, and raw `db_...` ID resolution.
 */
export class OrgSlugStore {
  constructor(private readonly sql: SqlStorage) {}

  /** Backfill slugs for any pre-existing databases lacking a row in `_database_slugs`. */
  backfillMissingSync(): void {
    const missing = this.sql
      .exec<{ id: string; name: string; created_at: string }>(
        `SELECT d.id, d.name, d.created_at
         FROM _databases d
         LEFT JOIN _database_slugs s ON s.database_id = d.id
         WHERE s.database_id IS NULL
         ORDER BY d.created_at ASC, d.id ASC`,
      )
      .toArray();
    for (const row of missing) {
      this.assignForDatabaseSync(row.id, row.name, undefined, row.created_at);
    }
  }

  /** Validate an explicit slug and verify it is available before performing external I/O. */
  assertRequestedAvailableSync(requestedSlug: string, excludeDatabaseId: string): string {
    const slug = validateSlugInput(requestedSlug, "database");
    this.assertAvailableSync(slug, excludeDatabaseId);
    return slug;
  }

  /**
   * Assign a unique slug for `databaseId` inside an active SQLite transaction.
   * When `requestedSlug` is omitted, derives a clean slug from `name` and disambiguates
   * collisions with `-2`, `-3`, etc. Idempotent when `databaseId` already has a slug
   * and no `requestedSlug` is given.
   */
  assignForDatabaseSync(
    databaseId: string,
    name: string,
    requestedSlug?: string,
    nowIso = new Date().toISOString(),
  ): string {
    const existing = this.getForDatabase(databaseId);
    if (existing && requestedSlug === undefined) {
      return existing;
    }

    if (requestedSlug !== undefined) {
      const slug = validateSlugInput(requestedSlug, "database");
      this.assertAvailableSync(slug, databaseId);
      this.upsertSync(databaseId, slug, nowIso);
      return slug;
    }

    const base = slugifyName(name, "site");
    let candidate = base;
    if (!this.isAvailableSync(candidate, databaseId)) {
      let found: string | null = null;
      for (let i = 2; i <= MAX_COLLISION_ATTEMPTS + 1; i++) {
        const next = appendSlugSuffix(base, i);
        if (this.isAvailableSync(next, databaseId)) {
          found = next;
          break;
        }
      }
      candidate = found ?? appendSlugSuffix(base, databaseId.slice(-8).toLowerCase());
    }

    this.upsertSync(databaseId, candidate, nowIso);
    return candidate;
  }

  /**
   * Resolve a database slug (or raw `db_...` ID) within this organization.
   * Ignores databases with an active `import_token` (copy still in progress).
   */
  resolve(rawSlug: string): ResolvedDatabaseSlug | null {
    const trimmed = rawSlug.trim();
    if (!trimmed) return null;

    if (RAW_DATABASE_ID_RE.test(trimmed)) {
      const row = this.sql
        .exec<{ id: string; slug: string | null }>(
          `SELECT d.id, s.slug
           FROM _databases d
           LEFT JOIN _database_slugs s ON s.database_id = d.id
           WHERE d.id = ? AND d.import_token IS NULL`,
          trimmed,
        )
        .toArray()[0];
      if (!row) return null;
      return { databaseId: row.id, slug: row.slug ?? row.id };
    }

    const slug = trimmed.toLowerCase();
    if (!isValidSlug(slug)) return null;

    const row = this.sql
      .exec<{ database_id: string; slug: string }>(
        `SELECT s.database_id, s.slug
         FROM _database_slugs s
         JOIN _databases d ON d.id = s.database_id
         WHERE s.slug = ? AND d.import_token IS NULL`,
        slug,
      )
      .toArray()[0];
    if (row) return { databaseId: row.database_id, slug: row.slug };

    const aliasRow = this.sql
      .exec<{ database_id: string; slug: string }>(
        `SELECT a.database_id, s.slug
         FROM _database_slug_aliases a
         JOIN _database_slugs s ON s.database_id = a.database_id
         JOIN _databases d ON d.id = a.database_id
         WHERE a.slug = ? AND d.import_token IS NULL`,
        slug,
      )
      .toArray()[0];
    if (!aliasRow) return null;
    return { databaseId: aliasRow.database_id, slug: aliasRow.slug, redirectFrom: slug };
  }

  getForDatabase(databaseId: string): string | null {
    return (
      this.sql
        .exec<{ slug: string }>("SELECT slug FROM _database_slugs WHERE database_id = ?", databaseId)
        .toArray()[0]?.slug ?? null
    );
  }

  listAliasesForDatabase(databaseId: string): string[] {
    return this.sql
      .exec<{ slug: string }>(
        "SELECT slug FROM _database_slug_aliases WHERE database_id = ? ORDER BY created_at ASC, slug ASC",
        databaseId,
      )
      .toArray()
      .map((row) => row.slug);
  }

  deleteDatabaseSync(databaseId: string): void {
    this.sql.exec("DELETE FROM _database_slugs WHERE database_id = ?", databaseId);
    this.sql.exec("DELETE FROM _database_slug_aliases WHERE database_id = ?", databaseId);
  }

  private isAvailableSync(slug: string, excludeDatabaseId: string): boolean {
    if (
      this.sql
        .exec("SELECT 1 FROM _database_slugs WHERE slug = ? AND database_id != ?", slug, excludeDatabaseId)
        .toArray().length > 0
    ) {
      return false;
    }
    return (
      this.sql
        .exec("SELECT 1 FROM _database_slug_aliases WHERE slug = ? AND database_id != ?", slug, excludeDatabaseId)
        .toArray().length === 0
    );
  }

  private assertAvailableSync(slug: string, excludeDatabaseId: string): void {
    if (!this.isAvailableSync(slug, excludeDatabaseId)) {
      throw new FlamingoError("VERSION_CONFLICT", `Database slug '${slug}' is already in use in this organization.`, {
        hint: `Choose a different slug (for example, '${appendSlugSuffix(slug, 2)}').`,
      });
    }
  }

  private upsertSync(databaseId: string, slug: string, nowIso: string): void {
    const existing = this.getForDatabase(databaseId);
    if (existing && existing !== slug) {
      this.sql.exec(
        `INSERT OR REPLACE INTO _database_slug_aliases (slug, database_id, created_at)
         VALUES (?, ?, ?)`,
        existing,
        databaseId,
        nowIso,
      );
    }
    this.sql.exec(
      "DELETE FROM _database_slug_aliases WHERE slug = ? AND database_id = ?",
      slug,
      databaseId,
    );
    this.sql.exec(
      `INSERT INTO _database_slugs (database_id, slug, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(database_id) DO UPDATE SET slug = excluded.slug, updated_at = excluded.updated_at`,
      databaseId,
      slug,
      nowIso,
    );
  }
}
