import type { InboxEventKind } from "@flamingo/protocol";
import { wakeFollowersForStateChange } from "./inbox-stream.ts";
import {
  normalizeBulkKinds,
  unreadByKindSync,
  unreadCount,
  type InboxFollower,
} from "./schema.ts";

export function markInboxRead(
  storage: DurableObjectStorage,
  followers: Set<InboxFollower>,
  input: {
    eventId?: string;
    upToSeq?: number;
    all?: boolean;
    unread?: boolean;
    databaseId?: string;
    kinds?: InboxEventKind[];
  },
): {
  updated: number;
  unreadCount: number;
  unreadByKind: Partial<Record<InboxEventKind, number>>;
} {
  const now = new Date().toISOString();
  const databaseId = input.databaseId?.trim() || undefined;
  const kinds = normalizeBulkKinds(input.kinds);
  const sql = storage.sql;
  let wakeDatabaseId: string | null | undefined = databaseId;
  const result = storage.transactionSync(() => {
    let updated = 0;
    if (input.eventId) {
      const rows = sql
        .exec<{ database_id: string | null }>(
          "UPDATE _inbox_events SET read_at = ? WHERE id = ? RETURNING database_id",
          input.unread ? null : now,
          input.eventId,
        )
        .toArray();
      updated = rows.length;
      if (updated > 0) {
        wakeDatabaseId = rows[0]!.database_id;
      }
    } else if (input.upToSeq !== undefined || input.all) {
      const where: string[] = ["archived_at IS NULL", "read_at IS NULL"];
      const params: SqlStorageValue[] = [now];
      if (input.upToSeq !== undefined) {
        where.push("seq <= ?");
        params.push(input.upToSeq);
      }
      if (databaseId) {
        where.push("database_id = ?");
        params.push(databaseId);
      }
      if (kinds) {
        where.push(`kind IN (${kinds.map(() => "?").join(", ")})`);
        params.push(...kinds);
      }
      const res = sql.exec(
        `UPDATE _inbox_events SET read_at = ? WHERE ${where.join(" AND ")} RETURNING 1`,
        ...params,
      );
      updated = res.toArray().length;
    }
    return {
      updated,
      unreadCount: unreadCount(sql),
      unreadByKind: unreadByKindSync(sql, databaseId),
    };
  });
  if (result.updated > 0) {
    wakeFollowersForStateChange(followers, wakeDatabaseId);
  }
  return result;
}

export function archiveInbox(
  storage: DurableObjectStorage,
  followers: Set<InboxFollower>,
  input: {
    eventId?: string;
    archived?: boolean;
    allRead?: boolean;
    databaseId?: string;
    kinds?: InboxEventKind[];
  },
): {
  updated: number;
  unreadCount: number;
  unreadByKind: Partial<Record<InboxEventKind, number>>;
} {
  const now = new Date().toISOString();
  const databaseId = input.databaseId?.trim() || undefined;
  const kinds = normalizeBulkKinds(input.kinds);
  const sql = storage.sql;
  let wakeDatabaseId: string | null | undefined = databaseId;
  const result = storage.transactionSync(() => {
    let updated = 0;
    if (input.eventId) {
      const shouldArchive = input.archived !== false;
      const rows = sql
        .exec<{ database_id: string | null }>(
          shouldArchive
            ? "UPDATE _inbox_events SET archived_at = ?, read_at = COALESCE(read_at, ?) WHERE id = ? RETURNING database_id"
            : "UPDATE _inbox_events SET archived_at = NULL WHERE id = ? RETURNING database_id",
          ...(shouldArchive ? [now, now, input.eventId] : [input.eventId]),
        )
        .toArray();
      updated = rows.length;
      if (updated > 0) {
        wakeDatabaseId = rows[0]!.database_id;
      }
    } else if (input.allRead) {
      const where: string[] = ["archived_at IS NULL", "read_at IS NOT NULL"];
      const params: SqlStorageValue[] = [now];
      if (databaseId) {
        where.push("database_id = ?");
        params.push(databaseId);
      }
      if (kinds) {
        where.push(`kind IN (${kinds.map(() => "?").join(", ")})`);
        params.push(...kinds);
      }
      const res = sql.exec(
        `UPDATE _inbox_events SET archived_at = ? WHERE ${where.join(" AND ")} RETURNING 1`,
        ...params,
      );
      updated = res.toArray().length;
    }
    return {
      updated,
      unreadCount: unreadCount(sql),
      unreadByKind: unreadByKindSync(sql, databaseId),
    };
  });
  if (result.updated > 0) {
    wakeFollowersForStateChange(followers, wakeDatabaseId);
  }
  return result;
}
