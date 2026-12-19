import {
  MAX_INBOX_TITLE_LENGTH,
  type DatabaseSurface,
  type MemberDatabaseState,
  type MemberWorkspaceState,
} from "@flamingo/protocol";
import {
  getDatabaseRowSync,
  lastInboxSeq,
  toDatabaseState,
  truncate,
  unreadCount,
  type MemberDatabaseRow,
} from "./schema.ts";

export function getWorkspaceState(sql: SqlStorage): MemberWorkspaceState {
  const rows = sql
    .exec<MemberDatabaseRow>("SELECT * FROM _member_databases ORDER BY updated_at DESC")
    .toArray();
  return {
    databases: rows.map(toDatabaseState),
    unreadCount: unreadCount(sql),
    inboxLastSeq: lastInboxSeq(sql),
  };
}

export function getDatabaseState(sql: SqlStorage, databaseId: string): MemberDatabaseState | null {
  const row = getDatabaseRowSync(sql, databaseId);
  return row ? toDatabaseState(row) : null;
}

export function setDatabaseStarred(
  storage: DurableObjectStorage,
  databaseId: string,
  starred: boolean,
): MemberDatabaseState {
  const now = new Date().toISOString();
  const sql = storage.sql;
  return storage.transactionSync(() => {
    const existing = getDatabaseRowSync(sql, databaseId);
    const starredVal = starred ? 1 : 0;
    const starredAt = starred
      ? existing?.starred === 1 && existing.starred_at
        ? existing.starred_at
        : now
      : null;
    if (!existing) {
      sql.exec(
        `INSERT INTO _member_databases
         (database_id, starred, starred_at, last_opened_at, last_opened_surface, open_count, last_edited_at, last_edit_summary, muted, updated_at)
         VALUES (?, ?, ?, NULL, NULL, 0, NULL, NULL, 0, ?)`,
        databaseId,
        starredVal,
        starredAt,
        now,
      );
    } else {
      sql.exec(
        "UPDATE _member_databases SET starred = ?, starred_at = ?, updated_at = ? WHERE database_id = ?",
        starredVal,
        starredAt,
        now,
        databaseId,
      );
    }
    return toDatabaseState(getDatabaseRowSync(sql, databaseId)!);
  });
}

export function setDatabaseMuted(
  storage: DurableObjectStorage,
  databaseId: string,
  muted: boolean,
): MemberDatabaseState {
  const now = new Date().toISOString();
  const sql = storage.sql;
  return storage.transactionSync(() => {
    const existing = getDatabaseRowSync(sql, databaseId);
    const mutedVal = muted ? 1 : 0;
    if (!existing) {
      sql.exec(
        `INSERT INTO _member_databases
         (database_id, starred, starred_at, last_opened_at, last_opened_surface, open_count, last_edited_at, last_edit_summary, muted, updated_at)
         VALUES (?, 0, NULL, NULL, NULL, 0, NULL, NULL, ?, ?)`,
        databaseId,
        mutedVal,
        now,
      );
    } else {
      sql.exec(
        "UPDATE _member_databases SET muted = ?, updated_at = ? WHERE database_id = ?",
        mutedVal,
        now,
        databaseId,
      );
    }
    return toDatabaseState(getDatabaseRowSync(sql, databaseId)!);
  });
}

export function recordDatabaseOpen(
  storage: DurableObjectStorage,
  input: {
    databaseId: string;
    surface: DatabaseSurface;
    openedAt?: string;
  },
): MemberDatabaseState {
  const now = input.openedAt ?? new Date().toISOString();
  const sql = storage.sql;
  return storage.transactionSync(() => {
    const existing = getDatabaseRowSync(sql, input.databaseId);
    if (!existing) {
      sql.exec(
        `INSERT INTO _member_databases
         (database_id, starred, starred_at, last_opened_at, last_opened_surface, open_count, last_edited_at, last_edit_summary, muted, updated_at)
         VALUES (?, 0, NULL, ?, ?, 1, NULL, NULL, 0, ?)`,
        input.databaseId,
        now,
        input.surface,
        now,
      );
    } else {
      sql.exec(
        `UPDATE _member_databases
         SET last_opened_at = ?, last_opened_surface = ?, open_count = open_count + 1, updated_at = ?
         WHERE database_id = ?`,
        now,
        input.surface,
        now,
        input.databaseId,
      );
    }
    return toDatabaseState(getDatabaseRowSync(sql, input.databaseId)!);
  });
}

export function recordDatabaseEdit(
  storage: DurableObjectStorage,
  input: {
    databaseId: string;
    summary?: string | null;
    editedAt?: string;
  },
): MemberDatabaseState {
  const now = input.editedAt ?? new Date().toISOString();
  const summary = input.summary ? truncate(input.summary, MAX_INBOX_TITLE_LENGTH) : null;
  const sql = storage.sql;
  return storage.transactionSync(() => {
    const existing = getDatabaseRowSync(sql, input.databaseId);
    if (!existing) {
      sql.exec(
        `INSERT INTO _member_databases
         (database_id, starred, starred_at, last_opened_at, last_opened_surface, open_count, last_edited_at, last_edit_summary, muted, updated_at)
         VALUES (?, 0, NULL, NULL, NULL, 0, ?, ?, 0, ?)`,
        input.databaseId,
        now,
        summary,
        now,
      );
    } else {
      sql.exec(
        `UPDATE _member_databases
         SET last_edited_at = ?, last_edit_summary = COALESCE(?, last_edit_summary), updated_at = ?
         WHERE database_id = ?`,
        now,
        summary,
        now,
        input.databaseId,
      );
    }
    return toDatabaseState(getDatabaseRowSync(sql, input.databaseId)!);
  });
}

export function removeDatabaseState(sql: SqlStorage, databaseId: string): void {
  sql.exec("DELETE FROM _member_databases WHERE database_id = ?", databaseId);
}
