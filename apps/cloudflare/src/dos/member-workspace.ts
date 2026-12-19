import { z } from "zod";
import {
  FlamingoError,
  INBOX_RETENTION_EVENTS,
  INBOX_RETENTION_MS,
  InboxBulkKindsSchema,
  InboxQuerySchema,
  InboxWatchSchema,
  MAX_INBOX_BODY_LENGTH,
  MAX_INBOX_TITLE_LENGTH,
  monotonicIdFactory,
  sanitizeInboxHref,
  type AppendInboxEventInput,
  type AuditActor,
  type DatabaseSurface,
  type InboxDetailValue,
  type InboxEvent,
  type InboxEventKind,
  type InboxQueryInput,
  type InboxQueryResponse,
  type InboxWatchInput,
  type InboxWatchResponse,
  type MemberDatabaseState,
  type MemberWorkspaceState,
} from "@flamingo/protocol";

const createEventId = monotonicIdFactory("event");
const DEFAULT_COALESCE_WINDOW_MS = 60_000;

export const WORKSPACE_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _member_databases (
    database_id TEXT PRIMARY KEY,
    starred INTEGER NOT NULL DEFAULT 0,
    starred_at TEXT,
    last_opened_at TEXT,
    last_opened_surface TEXT,
    open_count INTEGER NOT NULL DEFAULT 0,
    last_edited_at TEXT,
    last_edit_summary TEXT,
    muted INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _inbox_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    database_id TEXT,
    database_name TEXT,
    title TEXT NOT NULL,
    body TEXT,
    href TEXT,
    actor_json TEXT,
    details_json TEXT NOT NULL DEFAULT '{}',
    dedupe_key TEXT,
    repeat_count INTEGER NOT NULL DEFAULT 1,
    read_at TEXT,
    archived_at TEXT,
    created_at TEXT NOT NULL,
    ts INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_inbox_events_ts ON _inbox_events (ts DESC);
  CREATE INDEX IF NOT EXISTS idx_inbox_events_unread ON _inbox_events (archived_at, read_at, seq DESC);
  CREATE INDEX IF NOT EXISTS idx_inbox_events_dedupe ON _inbox_events (dedupe_key, ts DESC);
`;

type MemberDatabaseRow = {
  database_id: string;
  starred: number;
  starred_at: string | null;
  last_opened_at: string | null;
  last_opened_surface: string | null;
  open_count: number;
  last_edited_at: string | null;
  last_edit_summary: string | null;
  muted: number;
  updated_at: string;
};

type InboxEventRow = {
  seq: number;
  id: string;
  kind: string;
  database_id: string | null;
  database_name: string | null;
  title: string;
  body: string | null;
  href: string | null;
  actor_json: string | null;
  details_json: string;
  dedupe_key: string | null;
  repeat_count: number;
  read_at: string | null;
  archived_at: string | null;
  created_at: string;
  ts: number;
};

interface InboxFollower {
  databaseId?: string;
  unreadOnly: boolean;
  wake: () => void;
}

function parseInput<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new FlamingoError("INVALID_QUERY", `Invalid inbox query: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

function normalizeBulkKinds(kinds?: readonly InboxEventKind[]): InboxEventKind[] | undefined {
  if (kinds === undefined) return undefined;
  const parsed = parseInput(InboxBulkKindsSchema, kinds);
  return [...new Set(parsed)];
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function toDatabaseState(row: MemberDatabaseRow): MemberDatabaseState {
  return {
    databaseId: row.database_id,
    starred: row.starred === 1,
    starredAt: row.starred_at,
    lastOpenedAt: row.last_opened_at,
    lastOpenedSurface:
      row.last_opened_surface === "inspector" || row.last_opened_surface === "site"
        ? row.last_opened_surface
        : null,
    openCount: row.open_count,
    lastEditedAt: row.last_edited_at,
    lastEditSummary: row.last_edit_summary,
    muted: row.muted === 1,
    updatedAt: row.updated_at,
  };
}

function toInboxEvent(row: InboxEventRow): InboxEvent {
  let actor: AuditActor | null = null;
  if (row.actor_json) {
    try {
      actor = JSON.parse(row.actor_json) as AuditActor;
    } catch {
      actor = null;
    }
  }
  let details: Record<string, InboxDetailValue> = {};
  try {
    details = JSON.parse(row.details_json) as Record<string, InboxDetailValue>;
  } catch {
    details = {};
  }
  return {
    seq: row.seq,
    id: row.id,
    kind: row.kind as InboxEventKind,
    databaseId: row.database_id,
    databaseName: row.database_name,
    title: row.title,
    body: row.body,
    href: row.href,
    actor,
    details,
    repeatCount: row.repeat_count,
    readAt: row.read_at,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    ts: row.ts,
  };
}

/**
 * Per-member workspace state (starred databases, recently opened, recently edited, mute flags)
 * and bounded live-streamable inbox event stream inside `MemberDO`.
 */
export class MemberWorkspaceStore {
  readonly #followers = new Set<InboxFollower>();

  constructor(private readonly storage: DurableObjectStorage) {}

  private get sql(): SqlStorage {
    return this.storage.sql;
  }

  private getDatabaseRowSync(databaseId: string): MemberDatabaseRow | null {
    return (
      this.sql
        .exec<MemberDatabaseRow>(
          "SELECT * FROM _member_databases WHERE database_id = ? LIMIT 1",
          databaseId,
        )
        .toArray()[0] ?? null
    );
  }

  lastInboxSeq(): number {
    return (
      this.sql
        .exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM _inbox_events")
        .toArray()[0]?.seq ?? 0
    );
  }

  unreadCount(): number {
    return (
      this.sql
        .exec<{ c: number }>(
          "SELECT COUNT(*) AS c FROM _inbox_events WHERE archived_at IS NULL AND read_at IS NULL",
        )
        .toArray()[0]?.c ?? 0
    );
  }

  private unreadByKindSync(databaseId?: string): Partial<Record<InboxEventKind, number>> {
    const rows = databaseId
      ? this.sql
          .exec<{ kind: string; cnt: number }>(
            "SELECT kind, COUNT(*) AS cnt FROM _inbox_events WHERE archived_at IS NULL AND read_at IS NULL AND database_id = ? GROUP BY kind",
            databaseId,
          )
          .toArray()
      : this.sql
          .exec<{ kind: string; cnt: number }>(
            "SELECT kind, COUNT(*) AS cnt FROM _inbox_events WHERE archived_at IS NULL AND read_at IS NULL GROUP BY kind",
          )
          .toArray();
    const counts: Partial<Record<InboxEventKind, number>> = {};
    for (const row of rows) {
      if (row.cnt > 0) {
        counts[row.kind as InboxEventKind] = row.cnt;
      }
    }
    return counts;
  }

  getWorkspaceState(): MemberWorkspaceState {
    const rows = this.sql
      .exec<MemberDatabaseRow>("SELECT * FROM _member_databases ORDER BY updated_at DESC")
      .toArray();
    return {
      databases: rows.map(toDatabaseState),
      unreadCount: this.unreadCount(),
      inboxLastSeq: this.lastInboxSeq(),
    };
  }

  getDatabaseState(databaseId: string): MemberDatabaseState | null {
    const row = this.getDatabaseRowSync(databaseId);
    return row ? toDatabaseState(row) : null;
  }

  setDatabaseStarred(databaseId: string, starred: boolean): MemberDatabaseState {
    const now = new Date().toISOString();
    return this.storage.transactionSync(() => {
      const existing = this.getDatabaseRowSync(databaseId);
      const starredVal = starred ? 1 : 0;
      const starredAt = starred ? (existing?.starred === 1 && existing.starred_at ? existing.starred_at : now) : null;
      if (!existing) {
        this.sql.exec(
          `INSERT INTO _member_databases
           (database_id, starred, starred_at, last_opened_at, last_opened_surface, open_count, last_edited_at, last_edit_summary, muted, updated_at)
           VALUES (?, ?, ?, NULL, NULL, 0, NULL, NULL, 0, ?)`,
          databaseId,
          starredVal,
          starredAt,
          now,
        );
      } else {
        this.sql.exec(
          "UPDATE _member_databases SET starred = ?, starred_at = ?, updated_at = ? WHERE database_id = ?",
          starredVal,
          starredAt,
          now,
          databaseId,
        );
      }
      return toDatabaseState(this.getDatabaseRowSync(databaseId)!);
    });
  }

  setDatabaseMuted(databaseId: string, muted: boolean): MemberDatabaseState {
    const now = new Date().toISOString();
    return this.storage.transactionSync(() => {
      const existing = this.getDatabaseRowSync(databaseId);
      const mutedVal = muted ? 1 : 0;
      if (!existing) {
        this.sql.exec(
          `INSERT INTO _member_databases
           (database_id, starred, starred_at, last_opened_at, last_opened_surface, open_count, last_edited_at, last_edit_summary, muted, updated_at)
           VALUES (?, 0, NULL, NULL, NULL, 0, NULL, NULL, ?, ?)`,
          databaseId,
          mutedVal,
          now,
        );
      } else {
        this.sql.exec(
          "UPDATE _member_databases SET muted = ?, updated_at = ? WHERE database_id = ?",
          mutedVal,
          now,
          databaseId,
        );
      }
      return toDatabaseState(this.getDatabaseRowSync(databaseId)!);
    });
  }

  recordDatabaseOpen(input: {
    databaseId: string;
    surface: DatabaseSurface;
    openedAt?: string;
  }): MemberDatabaseState {
    const now = input.openedAt ?? new Date().toISOString();
    return this.storage.transactionSync(() => {
      const existing = this.getDatabaseRowSync(input.databaseId);
      if (!existing) {
        this.sql.exec(
          `INSERT INTO _member_databases
           (database_id, starred, starred_at, last_opened_at, last_opened_surface, open_count, last_edited_at, last_edit_summary, muted, updated_at)
           VALUES (?, 0, NULL, ?, ?, 1, NULL, NULL, 0, ?)`,
          input.databaseId,
          now,
          input.surface,
          now,
        );
      } else {
        this.sql.exec(
          `UPDATE _member_databases
           SET last_opened_at = ?, last_opened_surface = ?, open_count = open_count + 1, updated_at = ?
           WHERE database_id = ?`,
          now,
          input.surface,
          now,
          input.databaseId,
        );
      }
      return toDatabaseState(this.getDatabaseRowSync(input.databaseId)!);
    });
  }

  recordDatabaseEdit(input: {
    databaseId: string;
    summary?: string | null;
    editedAt?: string;
  }): MemberDatabaseState {
    const now = input.editedAt ?? new Date().toISOString();
    const summary = input.summary ? truncate(input.summary, MAX_INBOX_TITLE_LENGTH) : null;
    return this.storage.transactionSync(() => {
      const existing = this.getDatabaseRowSync(input.databaseId);
      if (!existing) {
        this.sql.exec(
          `INSERT INTO _member_databases
           (database_id, starred, starred_at, last_opened_at, last_opened_surface, open_count, last_edited_at, last_edit_summary, muted, updated_at)
           VALUES (?, 0, NULL, NULL, NULL, 0, ?, ?, 0, ?)`,
          input.databaseId,
          now,
          summary,
          now,
        );
      } else {
        this.sql.exec(
          `UPDATE _member_databases
           SET last_edited_at = ?, last_edit_summary = COALESCE(?, last_edit_summary), updated_at = ?
           WHERE database_id = ?`,
          now,
          summary,
          now,
          input.databaseId,
        );
      }
      return toDatabaseState(this.getDatabaseRowSync(input.databaseId)!);
    });
  }

  removeDatabaseState(databaseId: string): void {
    this.sql.exec("DELETE FROM _member_databases WHERE database_id = ?", databaseId);
  }

  appendInboxEvent(input: AppendInboxEventInput): InboxEvent {
    const ts = input.nowIso ? Date.parse(input.nowIso) || Date.now() : Date.now();
    const createdAt = input.nowIso ?? new Date(ts).toISOString();
    const title = truncate(input.title.trim() || "Workspace update", MAX_INBOX_TITLE_LENGTH);
    const body = input.body?.trim() ? truncate(input.body.trim(), MAX_INBOX_BODY_LENGTH) : null;
    const href = sanitizeInboxHref(input.href);
    const dedupeKey = input.dedupeKey?.trim() || null;
    const coalesceWindowMs = input.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS;

    const event = this.storage.transactionSync(() => {
      const dbState = input.databaseId ? this.getDatabaseRowSync(input.databaseId) : null;
      const isMuted = dbState?.muted === 1 && input.kind !== "notification" && input.kind !== "role.set";
      const readAt = input.markRead || isMuted ? createdAt : null;

      let repeatCount = 1;
      if (dedupeKey) {
        const prior = this.sql
          .exec<InboxEventRow>(
            `SELECT * FROM _inbox_events
             WHERE dedupe_key = ? AND archived_at IS NULL AND ts >= ?
             ORDER BY seq DESC LIMIT 1`,
            dedupeKey,
            ts - coalesceWindowMs,
          )
          .toArray()[0];
        if (prior) {
          repeatCount = prior.repeat_count + 1;
          this.sql.exec("DELETE FROM _inbox_events WHERE seq = ?", prior.seq);
        }
      }

      const id = createEventId(ts);
      const { seq } = this.sql
        .exec<{ seq: number }>(
          `INSERT INTO _inbox_events
           (id, kind, database_id, database_name, title, body, href, actor_json, details_json, dedupe_key, repeat_count, read_at, archived_at, created_at, ts)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
           RETURNING seq`,
          id,
          input.kind,
          input.databaseId ?? null,
          input.databaseName ?? null,
          title,
          body,
          href,
          input.actor ? JSON.stringify(input.actor) : null,
          JSON.stringify(input.details ?? {}),
          dedupeKey,
          repeatCount,
          readAt,
          createdAt,
          ts,
        )
        .one();

      // Bounded retention (latest N events and max age)
      this.sql.exec(
        "DELETE FROM _inbox_events WHERE seq <= ? OR ts < ?",
        seq - INBOX_RETENTION_EVENTS,
        ts - INBOX_RETENTION_MS,
      );

      const row = this.sql
        .exec<InboxEventRow>("SELECT * FROM _inbox_events WHERE seq = ?", seq)
        .one();
      return toInboxEvent(row);
    });

    this.wakeFollowers(event);
    return event;
  }

  private wakeFollowers(event: InboxEvent): void {
    for (const follower of [...this.#followers]) {
      if (follower.databaseId && event.databaseId !== follower.databaseId) continue;
      if (follower.unreadOnly && event.readAt !== null) continue;
      follower.wake();
    }
  }

  private wakeFollowersForStateChange(databaseId?: string | null): void {
    for (const follower of [...this.#followers]) {
      if (follower.unreadOnly) continue;
      if (databaseId !== undefined && follower.databaseId && follower.databaseId !== databaseId) {
        continue;
      }
      follower.wake();
    }
  }

  queryInbox(input: InboxQueryInput = {}): InboxQueryResponse {
    const q = parseInput(InboxQuerySchema, input);
    const where: string[] = [];
    const params: SqlStorageValue[] = [];

    if (q.filter === "unread") {
      where.push("archived_at IS NULL AND read_at IS NULL");
    } else if (q.filter === "all") {
      where.push("archived_at IS NULL");
    } else if (q.filter === "archived") {
      where.push("archived_at IS NOT NULL");
    }

    if (q.databaseId) {
      where.push("database_id = ?");
      params.push(q.databaseId);
    }
    if (q.kind) {
      where.push("kind = ?");
      params.push(q.kind);
    }
    if (q.beforeSeq !== undefined) {
      where.push("seq < ?");
      params.push(q.beforeSeq);
    }

    const rows = this.sql
      .exec<InboxEventRow>(
        `SELECT * FROM _inbox_events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY seq DESC LIMIT ?`,
        ...params,
        q.limit + 1,
      )
      .toArray();

    const hasMore = rows.length > q.limit;
    const slice = rows.slice(0, q.limit);
    return {
      events: slice.map(toInboxEvent),
      nextBeforeSeq: hasMore ? slice.at(-1)!.seq : null,
      lastSeq: this.lastInboxSeq(),
      unreadCount: this.unreadCount(),
      unreadByKind: this.unreadByKindSync(q.databaseId),
    };
  }

  async watchInbox(input: InboxWatchInput = {}): Promise<InboxWatchResponse> {
    const w = parseInput(InboxWatchSchema, input);
    let afterSeq = w.afterSeq ?? this.lastInboxSeq();

    const read = (): InboxEvent[] => {
      const where: string[] = ["archived_at IS NULL", "seq > ?"];
      const params: SqlStorageValue[] = [afterSeq];
      if (w.databaseId) {
        where.push("database_id = ?");
        params.push(w.databaseId);
      }
      if (w.unreadOnly) {
        where.push("read_at IS NULL");
      }
      return this.sql
        .exec<InboxEventRow>(
          `SELECT * FROM _inbox_events WHERE ${where.join(" AND ")} ORDER BY seq ASC LIMIT ?`,
          ...params,
          w.maxEvents,
        )
        .toArray()
        .map(toInboxEvent);
    };

    let events = read();
    let timedOut = events.length === 0;
    if (events.length === 0 && w.timeoutMs > 0) {
      afterSeq = Math.max(afterSeq, this.lastInboxSeq());
      const wokeByChange = await new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (woken: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.#followers.delete(follower);
          resolve(woken);
        };
        const follower: InboxFollower = {
          databaseId: w.databaseId,
          unreadOnly: w.unreadOnly,
          wake: () => finish(true),
        };
        const timer = setTimeout(() => finish(false), w.timeoutMs);
        this.#followers.add(follower);
      });
      events = read();
      timedOut = !wokeByChange && events.length === 0;
    }

    return {
      events,
      lastSeq: events.at(-1)?.seq ?? Math.max(afterSeq, this.lastInboxSeq()),
      unreadCount: this.unreadCount(),
      unreadByKind: this.unreadByKindSync(w.databaseId),
      timedOut,
    };
  }

  markInboxRead(input: {
    eventId?: string;
    upToSeq?: number;
    all?: boolean;
    unread?: boolean;
    databaseId?: string;
    kinds?: InboxEventKind[];
  }): {
    updated: number;
    unreadCount: number;
    unreadByKind: Partial<Record<InboxEventKind, number>>;
  } {
    const now = new Date().toISOString();
    const databaseId = input.databaseId?.trim() || undefined;
    const kinds = normalizeBulkKinds(input.kinds);
    let wakeDatabaseId: string | null | undefined = databaseId;
    const result = this.storage.transactionSync(() => {
      let updated = 0;
      if (input.eventId) {
        const rows = this.sql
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
        const res = this.sql.exec(
          `UPDATE _inbox_events SET read_at = ? WHERE ${where.join(" AND ")} RETURNING 1`,
          ...params,
        );
        updated = res.toArray().length;
      }
      return {
        updated,
        unreadCount: this.unreadCount(),
        unreadByKind: this.unreadByKindSync(databaseId),
      };
    });
    if (result.updated > 0) {
      this.wakeFollowersForStateChange(wakeDatabaseId);
    }
    return result;
  }

  archiveInbox(input: {
    eventId?: string;
    archived?: boolean;
    allRead?: boolean;
    databaseId?: string;
    kinds?: InboxEventKind[];
  }): {
    updated: number;
    unreadCount: number;
    unreadByKind: Partial<Record<InboxEventKind, number>>;
  } {
    const now = new Date().toISOString();
    const databaseId = input.databaseId?.trim() || undefined;
    const kinds = normalizeBulkKinds(input.kinds);
    let wakeDatabaseId: string | null | undefined = databaseId;
    const result = this.storage.transactionSync(() => {
      let updated = 0;
      if (input.eventId) {
        const shouldArchive = input.archived !== false;
        const rows = this.sql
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
        const res = this.sql.exec(
          `UPDATE _inbox_events SET archived_at = ? WHERE ${where.join(" AND ")} RETURNING 1`,
          ...params,
        );
        updated = res.toArray().length;
      }
      return {
        updated,
        unreadCount: this.unreadCount(),
        unreadByKind: this.unreadByKindSync(databaseId),
      };
    });
    if (result.updated > 0) {
      this.wakeFollowersForStateChange(wakeDatabaseId);
    }
    return result;
  }
}
