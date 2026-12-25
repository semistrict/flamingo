/** Who has signed in to Flamingo as a member of the organization, as their last sign-in stated it. */
export const ORG_MEMBERS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _org_members (
    user_id TEXT PRIMARY KEY,
    roles_json TEXT NOT NULL,
    first_seen_at TEXT NOT NULL
  );
`;

export interface KnownOrgMember {
  userId: string;
  roles: string[];
}

/**
 * The organization's people (`_org_members`) for `OrgDO`. Not every identity provider lists an
 * organization's members, so this record is what Flamingo itself knows: it never holds someone who
 * has yet to sign in, and may still hold someone who has left.
 */
export class OrgMemberStore {
  constructor(private readonly sql: SqlStorage) {}

  recordSync(member: KnownOrgMember): void {
    this.sql.exec(
      `INSERT INTO _org_members (user_id, roles_json, first_seen_at) VALUES (?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET roles_json = excluded.roles_json`,
      member.userId,
      JSON.stringify(member.roles),
      new Date().toISOString(),
    );
  }

  listSync(): KnownOrgMember[] {
    return this.sql
      .exec<{ user_id: string; roles_json: string }>(
        "SELECT user_id, roles_json FROM _org_members ORDER BY first_seen_at, user_id",
      )
      .toArray()
      .map((row) => ({ userId: row.user_id, roles: JSON.parse(row.roles_json) as string[] }));
  }
}
