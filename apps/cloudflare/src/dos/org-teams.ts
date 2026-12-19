import {
  createId, FlamingoError, parseInput, TeamInputSchema, TeamMemberSchema, TeamSlugSchema,
  type MemberTeamSummary, type Team, type TeamDetails, type TeamInput, type TeamMember, type TeamRole,
} from "@flamingo/protocol";

export const TEAM_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _teams (
    id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    description TEXT, color TEXT, external INTEGER NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _team_members (
    team_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, added_at TEXT NOT NULL,
    PRIMARY KEY (team_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS _teams_by_member ON _team_members(user_id, team_id);
  CREATE TABLE IF NOT EXISTS _database_teams (
    database_id TEXT NOT NULL, team_id TEXT NOT NULL, roles_json TEXT NOT NULL,
    PRIMARY KEY (database_id, team_id)
  );
  CREATE INDEX IF NOT EXISTS _databases_by_team ON _database_teams(team_id, database_id);
  CREATE TABLE IF NOT EXISTS _database_user_grants (
    user_id TEXT NOT NULL, database_id TEXT NOT NULL, PRIMARY KEY (user_id, database_id)
  );
  CREATE TABLE IF NOT EXISTS _team_sync_outbox (
    revision INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT UNIQUE,
    database_id TEXT, deleted_team_id TEXT
  );
`;

type Delivery = { revision: number; user_id: string | null; database_id: string | null; deleted_team_id: string | null };
type TeamRow = Omit<Team, "external"> & { external: number };
const SELECT_TEAM = `
  SELECT id, slug, name, description, color, external, created_at AS createdAt, updated_at AS updatedAt,
    (SELECT COUNT(*) FROM _team_members WHERE team_id = _teams.id) AS memberCount FROM _teams`;

function teamOf(row: TeamRow): Team {
  return { ...row, external: Boolean(row.external) };
}

export interface TeamMemberInput {
  teamId: string;
  userId: string;
  role: TeamRole;
}

/** Org-local source of truth. Only delivery crosses object boundaries, after the transaction. */
export class OrgTeamStore {
  constructor(
    private readonly sql: SqlStorage,
    private readonly callbacks: {
      transaction<T>(fn: () => T): T;
      scheduleRetry(): Promise<void>;
      syncMember(userId: string, teams: MemberTeamSummary[], revision: number): Promise<void>;
      revoke(databaseId: string, teamId: string): Promise<void>;
      onTeamDeletedSync?(teamId: string): void;
    },
  ) {}

  list(): Team[] {
    return this.sql.exec<TeamRow>(SELECT_TEAM + " ORDER BY slug").toArray().map(teamOf);
  }

  private team(id: string): Team {
    const row = this.sql.exec<TeamRow>(SELECT_TEAM + " WHERE id = ?", id).toArray()[0];
    if (!row) throw new FlamingoError("NOT_FOUND", "Team not found.", { details: { teamId: id } });
    return teamOf(row);
  }

  get(id: string): TeamDetails {
    const team = this.team(id);
    const members = this.sql.exec<TeamMember>(
      "SELECT user_id AS userId, role, added_at AS addedAt FROM _team_members WHERE team_id = ? ORDER BY user_id", id,
    ).toArray();
    const databases = this.sql.exec<{ database_id: string; roles_json: string }>(
      "SELECT database_id, roles_json FROM _database_teams WHERE team_id = ? ORDER BY database_id", id,
    ).toArray().map((row) => ({ databaseId: row.database_id, roles: JSON.parse(row.roles_json) as string[] }));
    return { ...team, members, databases };
  }

  resolve(slug: string): string {
    const row = this.sql.exec<{ id: string }>(
      "SELECT id FROM _teams WHERE slug = ?", parseInput(TeamSlugSchema, slug, "resolveTeamSlug"),
    ).toArray()[0];
    if (!row) throw new FlamingoError("NOT_FOUND", `No team has the slug '${slug}'.`);
    return row.id;
  }

  private assertAvailable(slug: string): void {
    if (this.sql.exec("SELECT 1 FROM _teams WHERE slug = ?", slug).toArray().length) {
      throw new FlamingoError("VERSION_CONFLICT", `Team slug '${slug}' is already in use.`);
    }
  }

  create(input: TeamInput): Team {
    const team = parseInput(TeamInputSchema, input, "createTeam");
    this.assertAvailable(team.slug);
    const id = createId("team");
    const now = new Date().toISOString();
    this.sql.exec("INSERT INTO _teams (id, slug, name, description, color, external, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id, team.slug, team.name, team.description, team.color, Number(team.external), now, now);
    return this.team(id);
  }

  async update({ teamId, ...patch }: Partial<TeamInput> & { teamId: string }): Promise<Team> {
    const result = this.callbacks.transaction(() => {
      const current = this.team(teamId);
      const next = parseInput(TeamInputSchema, { ...current, ...patch }, "updateTeam");
      if (current.slug !== next.slug) {
        this.assertAvailable(next.slug);
        this.enqueueMembers(teamId);
      }
      this.sql.exec("UPDATE _teams SET slug = ?, name = ?, description = ?, color = ?, external = ?, updated_at = ? WHERE id = ?",
        next.slug, next.name, next.description, next.color, Number(next.external), new Date().toISOString(), teamId);
      return this.team(teamId);
    });
    await this.flush();
    return result;
  }

  async delete(teamId: string) {
    this.callbacks.transaction(() => {
      this.team(teamId);
      this.enqueueMembers(teamId);
      this.sql.exec(`INSERT INTO _team_sync_outbox (database_id, deleted_team_id)
        SELECT database_id, team_id FROM _database_teams WHERE team_id = ?`, teamId);
      this.sql.exec("DELETE FROM _database_teams WHERE team_id = ?", teamId);
      this.sql.exec("DELETE FROM _team_members WHERE team_id = ?", teamId);
      this.sql.exec("DELETE FROM _teams WHERE id = ?", teamId);
      this.callbacks.onTeamDeletedSync?.(teamId);
    });
    await this.flush(true);
    return { deleted: true as const, teamId };
  }

  async changeMember(input: Omit<TeamMemberInput, "role"> & { role?: TeamRole }, action: "add" | "set_role" | "remove") {
    const { teamId, userId, role } = input;
    const result = this.callbacks.transaction(() => {
      this.team(teamId);
      const previous = this.sql.exec<{ added_at: string; role: TeamRole }>(
        "SELECT added_at, role FROM _team_members WHERE team_id = ? AND user_id = ?", teamId, userId,
      ).toArray()[0];
      if (action === "add" && previous) throw new FlamingoError("VERSION_CONFLICT", "User already belongs to this team.");
      if (action !== "add" && !previous) throw new FlamingoError("NOT_FOUND", "Team member not found.");
      const now = new Date().toISOString();
      const member = parseInput(TeamMemberSchema, {
        userId, role: action === "remove" ? previous?.role : role, addedAt: previous?.added_at ?? now,
      }, "team member");
      if (action === "remove") {
        this.sql.exec("DELETE FROM _team_members WHERE team_id = ? AND user_id = ?", teamId, userId);
      } else {
        this.sql.exec("INSERT OR REPLACE INTO _team_members (team_id, user_id, role, added_at) VALUES (?, ?, ?, ?)",
          teamId, userId, role, member.addedAt);
      }
      this.sql.exec("UPDATE _teams SET updated_at = ? WHERE id = ?", now, teamId);
      this.sql.exec("INSERT OR REPLACE INTO _team_sync_outbox (user_id) VALUES (?)", userId);
      return member;
    });
    await this.flush(action === "add" ? undefined : userId);
    return result;
  }

  // Catalog visibility only. DatabaseDO checks its own grants before every guest operation.
  guestDatabases(userId: string, grants: string[]): Set<string> {
    const visible = new Set(grants.filter((id) => id !== "*"));
    if (!grants.includes("*") || !userId || userId === "*") return visible;
    const rows = this.sql.exec<{ database_id: string }>(`
      SELECT database_id FROM _database_user_grants WHERE user_id = ?
      UNION SELECT d.database_id FROM _database_teams d
        JOIN _team_members m ON d.team_id = m.team_id WHERE m.user_id = ?
      UNION SELECT db.id AS database_id FROM _databases db
        JOIN _folder_roles fr ON fr.folder_id = db.folder_id
        WHERE fr.principal_id = ? AND fr.principal_id != '*' AND json_array_length(fr.roles_json) > 0
      UNION SELECT db.id AS database_id FROM _databases db
        JOIN _folder_roles fr ON fr.folder_id = db.folder_id
        JOIN _team_members m ON fr.principal_id = m.team_id
        WHERE m.user_id = ? AND fr.principal_id != '*' AND json_array_length(fr.roles_json) > 0`,
      userId,
      userId,
      userId,
      userId,
    ).toArray();
    for (const row of rows) visible.add(row.database_id);
    return visible;
  }

  syncUserGrant(databaseId: string, userId: string, granted: boolean): void {
    if (granted) {
      this.sql.exec("INSERT OR IGNORE INTO _database_user_grants (user_id, database_id) VALUES (?, ?)", userId, databaseId);
    } else {
      this.sql.exec("DELETE FROM _database_user_grants WHERE user_id = ? AND database_id = ?", userId, databaseId);
    }
  }

  /** Replace the catalog projection after a restore. A checkpoint cannot resurrect a deleted team. */
  replaceDatabaseGrants(databaseId: string, grants: Array<{ principalId: string; roles: string[] }>): string[] {
    return this.callbacks.transaction(() => {
      this.clearDatabase(databaseId);
      const deleted: string[] = [];
      for (const { principalId, roles } of grants) {
        if (!roles.length) continue;
        if (principalId.startsWith("usr_")) {
          this.syncUserGrant(databaseId, principalId, true);
        } else if (principalId.startsWith("tm_")) {
          if (this.sql.exec("SELECT 1 FROM _teams WHERE id = ?", principalId).toArray().length) {
            this.syncDatabaseRoles(databaseId, principalId, roles);
          } else {
            deleted.push(principalId);
          }
        }
      }
      return deleted;
    });
  }

  clearDatabase(databaseId: string) {
    this.sql.exec("DELETE FROM _database_teams WHERE database_id = ?", databaseId);
    this.sql.exec("DELETE FROM _database_user_grants WHERE database_id = ?", databaseId);
  }

  syncDatabaseRoles(databaseId: string, teamId: string, roles: string[]) {
    if (roles.length === 0) {
      this.sql.exec("DELETE FROM _database_teams WHERE database_id = ? AND team_id = ?", databaseId, teamId);
      return;
    }
    this.team(teamId);
    this.sql.exec("INSERT OR REPLACE INTO _database_teams (database_id, team_id, roles_json) VALUES (?, ?, ?)",
      databaseId, teamId, JSON.stringify(roles));
  }

  private enqueueMembers(teamId: string) {
    this.sql.exec(`INSERT OR REPLACE INTO _team_sync_outbox (user_id)
      SELECT user_id FROM _team_members WHERE team_id = ?`, teamId);
  }

  summaries(userId: string): MemberTeamSummary[] {
    return this.sql.exec<MemberTeamSummary>(`
      SELECT t.id, t.slug, m.role FROM _team_members m JOIN _teams t ON t.id = m.team_id
      WHERE m.user_id = ? ORDER BY t.slug`, userId).toArray();
  }

  memberTeamsBatch(userIds: readonly string[]): Record<string, MemberTeamSummary[]> {
    const result: Record<string, MemberTeamSummary[]> = {};
    const seen = new Set<string>();
    const uniqueIds: string[] = [];
    for (const userId of userIds) {
      if (userId && !seen.has(userId)) {
        seen.add(userId);
        result[userId] = [];
        uniqueIds.push(userId);
      }
    }
    if (uniqueIds.length === 0) return result;
    const rows = this.sql
      .exec<MemberTeamSummary & { user_id: string }>(
        `SELECT m.user_id, t.id, t.slug, m.role
         FROM _team_members m
         JOIN _teams t ON t.id = m.team_id
         WHERE m.user_id IN (SELECT value FROM json_each(?))
         ORDER BY m.user_id, t.slug`,
        JSON.stringify(uniqueIds),
      )
      .toArray();
    for (const row of rows) {
      if (Object.hasOwn(result, row.user_id)) {
        result[row.user_id]!.push({ id: row.id, slug: row.slug, role: row.role });
      }
    }
    return result;
  }

  hasPendingSync(): boolean {
    return this.sql.exec("SELECT 1 FROM _team_sync_outbox LIMIT 1").toArray().length > 0;
  }

  /** Coalesce by user. A slow RPC cannot acknowledge or overwrite a newer membership snapshot. */
  async flush(requireDelivery?: string | true) {
    const pending = this.sql.exec<Delivery>("SELECT * FROM _team_sync_outbox ORDER BY revision").toArray();
    if (!pending.length) return;
    await this.callbacks.scheduleRetry();
    await Promise.all(pending.map(async (row) => {
      try {
        if (row.user_id) {
          await this.callbacks.syncMember(row.user_id, this.summaries(row.user_id), row.revision);
        } else {
          await this.callbacks.revoke(row.database_id!, row.deleted_team_id!);
        }
      } catch {
        // The alarm retries from current membership, including an empty snapshot on removal.
        return;
      }
      this.sql.exec("DELETE FROM _team_sync_outbox WHERE revision = ?", row.revision);
    }));
    const pendingRevocation = requireDelivery === true
      ? this.hasPendingSync()
      : requireDelivery && this.sql.exec("SELECT 1 FROM _team_sync_outbox WHERE user_id = ?", requireDelivery).toArray().length;
    if (pendingRevocation) {
      throw new FlamingoError("INTERNAL_ERROR", "Team changes were saved but revocation delivery is pending.", {
        retryable: true,
        hint: "Delivery retries automatically. Check current membership before repeating the change.",
      });
    }
  }
}
