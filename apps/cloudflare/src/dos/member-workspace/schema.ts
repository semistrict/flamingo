import { z } from "zod";
import {
  FlamingoError,
  InboxBulkKindsSchema,
  monotonicIdFactory,
  type AuditActor,
  type InboxDetailValue,
  type InboxEvent,
  type InboxEventKind,
  type MemberDatabaseState,
} from "@flamingo/protocol";

export const createEventId = monotonicIdFactory("event");
export const DEFAULT_COALESCE_WINDOW_MS = 60_000;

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

export type MemberDatabaseRow = {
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

export type InboxEventRow = {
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

export interface InboxFollower {
  databaseId?: string;
  unreadOnly: boolean;
  wake: () => void;
}

export function parseInput<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new FlamingoError("INVALID_QUERY", `Invalid inbox query: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

export function normalizeBulkKinds(kinds?: readonly InboxEventKind[]): InboxEventKind[] | undefined {
  if (kinds === undefined) return undefined;
  const parsed = parseInput(InboxBulkKindsSchema, kinds);
  return [...new Set(parsed)];
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function toDatabaseState(row: MemberDatabaseRow): MemberDatabaseState {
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

export function toInboxEvent(row: InboxEventRow): InboxEvent {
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

export function getDatabaseRowSync(sql: SqlStorage, databaseId: string): MemberDatabaseRow | null {
  return (
    sql
      .exec<MemberDatabaseRow>(
        "SELECT * FROM _member_databases WHERE database_id = ? LIMIT 1",
        databaseId,
      )
      .toArray()[0] ?? null
  );
}

export function lastInboxSeq(sql: SqlStorage): number {
  return (
    sql
      .exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM _inbox_events")
      .toArray()[0]?.seq ?? 0
  );
}

export function unreadCount(sql: SqlStorage): number {
  return (
    sql
      .exec<{ c: number }>(
        "SELECT COUNT(*) AS c FROM _inbox_events WHERE archived_at IS NULL AND read_at IS NULL",
      )
      .toArray()[0]?.c ?? 0
  );
}

export function unreadByKindSync(
  sql: SqlStorage,
  databaseId?: string,
): Partial<Record<InboxEventKind, number>> {
  const rows = databaseId
    ? sql
        .exec<{ kind: string; cnt: number }>(
          "SELECT kind, COUNT(*) AS cnt FROM _inbox_events WHERE archived_at IS NULL AND read_at IS NULL AND database_id = ? GROUP BY kind",
          databaseId,
        )
        .toArray()
    : sql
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
