import {
  FlamingoError,
  OrgThemeInputSchema,
  type AuditActor,
  type OrgThemeInput,
  type OrgThemeRecord,
} from "@flamingo/protocol";
import type { AuditLogStore } from "./audit-log.ts";

export const ORG_THEME_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _org_theme (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    theme_json TEXT,
    version INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    updated_by TEXT
  );
`;

export interface OrgThemeMetaRow {
  org_id: string;
  name: string;
}

export interface OrgThemeDependencies {
  /** Durable Object SQLite & transaction primitives only (never full ctx or OrgDO). */
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  /** Audit log sub-store. */
  audit: Pick<AuditLogStore, "recordSync">;
  /** Narrow OrgDO metadata and actor callbacks. */
  getMetaOrThrow(): OrgThemeMetaRow;
  fallbackActor(ownerId: string | null): AuditActor;
}

/**
 * Organization theme (`_org_theme`) sub-store for `OrgDO`.
 * Stores the org's versioned theme JSON and records theme changes in the org audit log.
 */
export class OrgThemeStore {
  constructor(private readonly deps: OrgThemeDependencies) {}

  getOrgThemeVersionSync(): number {
    const row = this.deps.sql
      .exec<{ version: number }>("SELECT version FROM _org_theme WHERE id = 1")
      .toArray()[0];
    return row?.version ?? 0;
  }

  async getOrgThemeState(): Promise<{ record: OrgThemeRecord | null; version: number }> {
    const row = this.deps.sql
      .exec<{ theme_json: string | null; version: number; updated_at: string; updated_by: string | null }>(
        "SELECT theme_json, version, updated_at, updated_by FROM _org_theme WHERE id = 1",
      )
      .toArray()[0];
    if (!row) return { record: null, version: 0 };
    if (!row.theme_json) return { record: null, version: row.version };
    return {
      record: {
        theme: JSON.parse(row.theme_json) as OrgThemeInput,
        version: row.version,
        updatedAt: row.updated_at,
        updatedBy: row.updated_by,
      },
      version: row.version,
    };
  }

  async getOrgTheme(): Promise<OrgThemeRecord | null> {
    return (await this.getOrgThemeState()).record;
  }

  async setOrgTheme(
    input: OrgThemeInput | null,
    updatedBy: string | null,
    actor?: AuditActor | null,
  ): Promise<{ record: OrgThemeRecord | null; version: number }> {
    const meta = this.deps.getMetaOrThrow();
    let parsed: OrgThemeInput | null = null;
    if (input !== null) {
      const result = OrgThemeInputSchema.safeParse(input);
      if (!result.success) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Invalid organization theme: ${result.error.issues.map((i) => `${i.path.join(".") || "theme"}: ${i.message}`).join("; ")}`,
        );
      }
      parsed = result.data;
    }
    const now = new Date().toISOString();
    return this.deps.transactionSync(() => {
      const existing = this.deps.sql
        .exec<{ version: number }>("SELECT version FROM _org_theme WHERE id = 1")
        .toArray()[0];
      const nextVersion = (existing?.version ?? 0) + 1;
      this.deps.sql.exec(
        `INSERT INTO _org_theme (id, theme_json, version, updated_at, updated_by)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           theme_json = excluded.theme_json,
           version = excluded.version,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
        parsed ? JSON.stringify(parsed) : null,
        nextVersion,
        now,
        updatedBy,
      );
      this.deps.audit.recordSync({
        action: parsed ? "org.theme.set" : "org.theme.reset",
        resourceType: "org",
        resourceId: meta.org_id,
        resourceName: meta.name,
        actor: actor ?? this.deps.fallbackActor(updatedBy),
        details: { version: nextVersion },
        nowIso: now,
      });
      return {
        record: parsed
          ? { theme: parsed, version: nextVersion, updatedAt: now, updatedBy }
          : null,
        version: nextVersion,
      };
    });
  }
}
