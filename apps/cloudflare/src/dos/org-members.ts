import type { Person } from "@flamingo/protocol";

/** Who has signed in to Flamingo as a member of the organization, as their last sign-in stated it. */
export const ORG_MEMBERS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _org_members (
    user_id TEXT PRIMARY KEY,
    roles_json TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    name TEXT
  );
`;

export const ORG_MEMBERS_COLUMN_MIGRATIONS: ReadonlyArray<[table: string, column: string, definition: string]> = [
  ["_org_members", "name", "TEXT"],
];

export interface KnownOrgMember {
  userId: string;
  roles: string[];
  /** What their sign-in calls them. Left out when it does not say. */
  name?: string | null;
}

interface MemberProfile {
  displayName: string | null;
  email: string | null;
}

export interface OrgMemberDependencies {
  sql: SqlStorage;
  /** Someone's own record, for the name of a member who was listed without one. */
  readProfile(userId: string): Promise<MemberProfile | null>;
}

/**
 * The organization's people (`_org_members`) for `OrgDO`. Not every identity provider lists an
 * organization's members, so this record is what Flamingo itself knows: it never holds someone who
 * has yet to sign in, and may still hold someone who has left.
 */
export class OrgMemberStore {
  constructor(private readonly deps: OrgMemberDependencies) {}

  recordSync(member: KnownOrgMember): void {
    this.deps.sql.exec(
      `INSERT INTO _org_members (user_id, roles_json, first_seen_at, name) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET roles_json = excluded.roles_json, name = COALESCE(excluded.name, name)`,
      member.userId,
      JSON.stringify(member.roles),
      new Date().toISOString(),
      member.name?.trim() || null,
    );
  }

  listSync(): KnownOrgMember[] {
    return this.deps.sql
      .exec<{ user_id: string; roles_json: string }>(
        "SELECT user_id, roles_json FROM _org_members ORDER BY first_seen_at, user_id",
      )
      .toArray()
      .map((row) => ({ userId: row.user_id, roles: JSON.parse(row.roles_json) as string[] }));
  }

  /** The members by name, or those of them that `ids` lists. */
  async people(ids?: readonly string[]): Promise<Person[]> {
    const wanted = ids && new Set(ids);
    const rows = this.deps.sql
      .exec<{ user_id: string; name: string | null }>("SELECT user_id, name FROM _org_members")
      .toArray()
      .filter((row) => !wanted || wanted.has(row.user_id));
    const people = await Promise.all(
      rows.map(async (row) => ({ id: row.user_id, name: row.name ?? (await this.#findName(row.user_id)) })),
    );
    return people.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }

  /** The name of a member who was listed before their name was, or whose sign-in gave none. Kept for the next time. */
  async #findName(userId: string): Promise<string> {
    const profile = await this.deps.readProfile(userId).catch(() => null);
    // Pages show this name to everyone in the organization: of an email address, only who, not where.
    const name = profile?.displayName?.trim() || profile?.email?.split("@")[0]?.trim();
    if (!name) return "Someone";
    this.deps.sql.exec("UPDATE _org_members SET name = ? WHERE user_id = ? AND name IS NULL", name, userId);
    return name;
  }
}
