import {
  INBOX_RETENTION_EVENTS,
  INBOX_RETENTION_MS,
  InboxQuerySchema,
  InboxWatchSchema,
  MAX_INBOX_BODY_LENGTH,
  MAX_INBOX_TITLE_LENGTH,
  sanitizeInboxHref,
  type AppendInboxEventInput,
  type InboxEvent,
  type InboxFilter,
  type InboxQueryInput,
  type InboxQueryResponse,
  type InboxWatchInput,
  type InboxWatchResponse,
} from "@flamingo/protocol";
import {
  createEventId,
  DEFAULT_COALESCE_WINDOW_MS,
  getDatabaseRowSync,
  lastInboxSeq,
  parseInput,
  toInboxEvent,
  truncate,
  unreadByKindSync,
  unreadCount,
  type InboxEventRow,
  type InboxFollower,
} from "./schema.ts";

export const MAX_INBOX_FOLLOWERS = 64;

export type InboxWatchResult = InboxWatchResponse & { evicted?: boolean };

const followerEvictors = new WeakMap<InboxFollower, () => void>();

export function wakeFollowers(followers: Set<InboxFollower>, event: InboxEvent): void {
  for (const follower of [...followers]) {
    if (follower.databaseId && event.databaseId !== follower.databaseId) continue;
    if (follower.unreadOnly && event.readAt !== null) continue;
    follower.wake();
  }
}

export function wakeFollowersForStateChange(
  followers: Set<InboxFollower>,
  databaseId?: string | null,
): void {
  for (const follower of [...followers]) {
    if (follower.unreadOnly) continue;
    if (databaseId !== undefined && follower.databaseId && follower.databaseId !== databaseId) {
      continue;
    }
    follower.wake();
  }
}

export function appendInboxEvent(
  storage: DurableObjectStorage,
  followers: Set<InboxFollower>,
  input: AppendInboxEventInput,
): InboxEvent {
  const ts = input.nowIso ? Date.parse(input.nowIso) || Date.now() : Date.now();
  const createdAt = input.nowIso ?? new Date(ts).toISOString();
  const title = truncate(input.title.trim() || "Workspace update", MAX_INBOX_TITLE_LENGTH);
  const body = input.body?.trim() ? truncate(input.body.trim(), MAX_INBOX_BODY_LENGTH) : null;
  const href = sanitizeInboxHref(input.href);
  const dedupeKey = input.dedupeKey?.trim() || null;
  const coalesceWindowMs = input.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS;
  const sql = storage.sql;

  const event = storage.transactionSync(() => {
    const dbState = input.databaseId ? getDatabaseRowSync(sql, input.databaseId) : null;
    const isMuted = dbState?.muted === 1 && input.kind !== "notification" && input.kind !== "role.set";
    const readAt = input.markRead || isMuted ? createdAt : null;

    let repeatCount = 1;
    if (dedupeKey) {
      const prior = sql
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
        sql.exec("DELETE FROM _inbox_events WHERE seq = ?", prior.seq);
      }
    }

    const id = createEventId(ts);
    const { seq } = sql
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
    sql.exec(
      "DELETE FROM _inbox_events WHERE seq <= ? OR ts < ?",
      seq - INBOX_RETENTION_EVENTS,
      ts - INBOX_RETENTION_MS,
    );

    const row = sql
      .exec<InboxEventRow>("SELECT * FROM _inbox_events WHERE seq = ?", seq)
      .one();
    return toInboxEvent(row);
  });

  wakeFollowers(followers, event);
  return event;
}

export function queryInbox(sql: SqlStorage, input: InboxQueryInput = {}): InboxQueryResponse {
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

  const rows = sql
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
    lastSeq: lastInboxSeq(sql),
    unreadCount: unreadCount(sql),
    unreadByKind: unreadByKindSync(sql, q.databaseId),
  };
}

export interface InitialInboxResponse extends InboxQueryResponse {
  filter: InboxFilter;
}

/**
 * Load the initial inbox page in a single synchronous SQLite read: selects `"unread"` when any
 * unread events exist, otherwise `"all"`, matching the console inbox's default view.
 */
export function listInitialInbox(sql: SqlStorage, limit = 40): InitialInboxResponse {
  const filter: InboxFilter = unreadCount(sql) > 0 ? "unread" : "all";
  return {
    filter,
    ...queryInbox(sql, { filter, limit }),
  };
}

export async function watchInbox(
  sql: SqlStorage,
  followers: Set<InboxFollower>,
  input: InboxWatchInput = {},
): Promise<InboxWatchResult> {
  const w = parseInput(InboxWatchSchema, input);
  let afterSeq = w.afterSeq ?? lastInboxSeq(sql);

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
    return sql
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
  let evicted = false;
  if (events.length === 0 && w.timeoutMs > 0) {
    afterSeq = Math.max(afterSeq, lastInboxSeq(sql));
    const outcome = await new Promise<"woken" | "timeout" | "evicted">((resolve) => {
      let settled = false;
      const finish = (result: "woken" | "timeout" | "evicted") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        followers.delete(follower);
        followerEvictors.delete(follower);
        resolve(result);
      };
      const follower: InboxFollower = {
        databaseId: w.databaseId,
        unreadOnly: w.unreadOnly,
        wake: () => finish("woken"),
      };
      const timer = setTimeout(() => finish("timeout"), w.timeoutMs);
      while (followers.size >= MAX_INBOX_FOLLOWERS) {
        const oldest = followers.values().next().value;
        if (!oldest) break;
        const evictOldest = followerEvictors.get(oldest);
        if (evictOldest) {
          evictOldest();
        } else {
          followers.delete(oldest);
          oldest.wake();
        }
      }
      followerEvictors.set(follower, () => finish("evicted"));
      followers.add(follower);
    });
    if (outcome === "evicted") {
      events = [];
      timedOut = true;
      evicted = true;
    } else {
      events = read();
      timedOut = outcome !== "woken" && events.length === 0;
    }
  }

  return {
    events,
    lastSeq: events.at(-1)?.seq ?? Math.max(afterSeq, lastInboxSeq(sql)),
    unreadCount: unreadCount(sql),
    unreadByKind: unreadByKindSync(sql, w.databaseId),
    timedOut,
    ...(evicted ? { evicted: true } : {}),
  };
}
