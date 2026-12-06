import { z } from "zod";
import {
  FlamingoError,
  LOG_LEVELS,
  LOG_RETENTION_ENTRIES,
  LOG_RETENTION_MS,
  logLevelAtLeast,
  LogsQuerySchema,
  LogsWatchSchema,
  MAX_LOG_MESSAGE_LENGTH,
  type AuditActor,
  type LogEntry,
  type LogLevel,
  type LogsQueryInput,
  type LogsQueryResponse,
  type LogSource,
  type LogsWatchInput,
  type LogsWatchResponse,
} from "@flamingo/protocol";
import type { ColumnCodec, DataCodec } from "./data-codec.ts";

/**
 * A DatabaseDO's log (see `@flamingo/protocol` logs): bounded SQLite storage plus live followers.
 * Messages, routes, actors and details are encoded by the database's codec (level, source, code
 * and time stay plaintext), so filtering on them happens on decoded entries.
 */

export const LOG_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _logs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    level TEXT NOT NULL,
    source TEXT NOT NULL,
    message TEXT NOT NULL,
    code TEXT,
    route TEXT,
    actor_json TEXT,
    details_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_logs_ts ON _logs (ts);
`;

export interface NewLogEntry {
  level: LogLevel;
  source: LogSource;
  message: string;
  code?: string | null;
  route?: string | null;
  actor?: AuditActor | null;
  details?: Record<string, unknown>;
}

type LogRow = {
  seq: number;
  ts: number;
  level: LogLevel;
  source: LogSource;
  message: SqlStorageValue;
  code: string | null;
  route: SqlStorageValue;
  actor_json: SqlStorageValue;
  details_json: SqlStorageValue;
};

/** Rows decoded per step while searching messages (newest first). */
const SEARCH_STEP_ROWS = 200;

interface LogFilter {
  minLevel?: LogLevel;
  sources?: readonly LogSource[];
}

interface Follower {
  filter: LogFilter;
  wake: () => void;
}

/** A page viewer may log this many entries per minute; the rest are dropped (and counted). */
const PAGE_LOG_ENTRIES_PER_MINUTE = 120;
const MINUTE_MS = 60_000;

/** `input` as `schema` describes it, or `INVALID_QUERY` saying what is wrong. */
function parseInput<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new FlamingoError("INVALID_QUERY", `Invalid log filter: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

function truncate(text: string): string {
  return text.length > MAX_LOG_MESSAGE_LENGTH ? `${text.slice(0, MAX_LOG_MESSAGE_LENGTH - 1)}…` : text;
}

function filterSql(filter: LogFilter): { where: string[]; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.minLevel) {
    const levels = LOG_LEVELS.filter((level) => logLevelAtLeast(level, filter.minLevel!));
    where.push(`level IN (${levels.map(() => "?").join(", ")})`);
    params.push(...levels);
  }
  if (filter.sources?.length) {
    where.push(`source IN (${filter.sources.map(() => "?").join(", ")})`);
    params.push(...filter.sources);
  }
  return { where, params };
}

function matches(entry: { level: LogLevel; source: LogSource }, filter: LogFilter): boolean {
  return (
    (!filter.minLevel || logLevelAtLeast(entry.level, filter.minLevel)) &&
    (!filter.sources?.length || filter.sources.includes(entry.source))
  );
}

/** Whether `message` contains `search`, ignoring ASCII case. */
function messageMatches(message: string, search: string): boolean {
  const fold = (text: string) => text.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return fold(message).includes(fold(search));
}

export class DatabaseLogStore {
  readonly #followers = new Set<Follower>();
  /** Page entries each viewer logged in the current minute (in memory: a reset only forgives). */
  readonly #pageBudget = new Map<string, { windowStart: number; used: number; dropped: number }>();
  readonly #message: ColumnCodec;
  readonly #route: ColumnCodec;
  readonly #actor: ColumnCodec;
  readonly #details: ColumnCodec;

  constructor(
    private readonly sql: SqlStorage,
    codec: DataCodec,
  ) {
    this.#message = codec.column("_logs", "message");
    this.#route = codec.column("_logs", "route");
    this.#actor = codec.column("_logs", "actor_json");
    this.#details = codec.column("_logs", "details_json");
  }

  #toEntry(row: LogRow): LogEntry {
    return {
      seq: row.seq,
      ts: new Date(row.ts).toISOString(),
      level: row.level,
      source: row.source,
      message: this.#message.decodeText(row.seq, row.message) ?? "",
      code: row.code,
      route: this.#route.decodeText(row.seq, row.route),
      actor: this.#actor.decodeJson<AuditActor>(row.seq, row.actor_json),
      details: this.#details.decodeJson<Record<string, unknown>>(row.seq, row.details_json) ?? {},
    };
  }

  /** Record entries (oldest first), drop what retention no longer keeps, and wake followers. */
  append(entries: readonly NewLogEntry[]): void {
    if (entries.length === 0) return;
    const now = Date.now();
    for (const entry of entries) {
      // Encoded values are bound to the entry's `seq`, which the insert assigns.
      const { seq } = this.sql
        .exec<{ seq: number }>(
          `INSERT INTO _logs (ts, level, source, message, code, details_json) VALUES (?, ?, ?, '', ?, '{}') RETURNING seq`,
          now,
          entry.level,
          entry.source,
          entry.code ?? null,
        )
        .one();
      this.sql.exec(
        "UPDATE _logs SET message = ?, route = ?, actor_json = ?, details_json = ? WHERE seq = ?",
        this.#message.encodeText(seq, truncate(entry.message)),
        this.#route.encodeText(seq, entry.route ?? null),
        this.#actor.encodeJson(seq, entry.actor ?? null),
        this.#details.encodeJson(seq, entry.details ?? {}),
        seq,
      );
    }
    const lastSeq = this.lastSeq();
    this.sql.exec("DELETE FROM _logs WHERE seq <= ? OR ts < ?", lastSeq - LOG_RETENTION_ENTRIES, now - LOG_RETENTION_MS);
    for (const follower of [...this.#followers]) {
      if (entries.some((entry) => matches(entry, follower.filter))) follower.wake();
    }
  }

  /**
   * Record a page viewer's entries within their per-minute budget. Entries over it are dropped;
   * the first entry of the viewer's next minute says how many.
   */
  appendPageEntries(viewer: string, entries: readonly NewLogEntry[]): { accepted: number; dropped: number } {
    const now = Date.now();
    let budget = this.#pageBudget.get(viewer);
    const notices: NewLogEntry[] = [];
    if (!budget || now - budget.windowStart >= MINUTE_MS) {
      if (budget?.dropped) {
        notices.push({
          level: "warn",
          source: "page",
          message: `${budget.dropped} page log ${budget.dropped === 1 ? "entry was" : "entries were"} dropped: a viewer may log ${PAGE_LOG_ENTRIES_PER_MINUTE} per minute.`,
          code: "LOG_RATE_LIMITED",
          actor: entries[0]?.actor ?? null,
          details: { dropped: budget.dropped },
        });
      }
      budget = { windowStart: now, used: 0, dropped: 0 };
      this.#pageBudget.set(viewer, budget);
    }
    const accepted = entries.slice(0, Math.max(0, PAGE_LOG_ENTRIES_PER_MINUTE - budget.used));
    budget.used += accepted.length;
    budget.dropped += entries.length - accepted.length;
    this.append([...notices, ...accepted]);
    return { accepted: accepted.length, dropped: entries.length - accepted.length };
  }

  lastSeq(): number {
    return this.sql.exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM _logs").toArray()[0]?.seq ?? 0;
  }

  query(input: LogsQueryInput): LogsQueryResponse {
    const q = parseInput(LogsQuerySchema, input);
    const { where, params } = filterSql(q);
    if (q.since) {
      where.push("ts >= ?");
      params.push(Date.parse(q.since));
    }
    // Newest first, `limit + 1` matches (the extra one says whether there are more). A message
    // search reads on through decoded entries, a step at a time, until it has them.
    const matched: LogEntry[] = [];
    for (let beforeSeq = q.beforeSeq || null; matched.length <= q.limit; ) {
      const step = beforeSeq === null ? [] : ["seq < ?"];
      const stepParams = beforeSeq === null ? [] : [beforeSeq];
      const conditions = [...where, ...step];
      const take = q.search ? SEARCH_STEP_ROWS : q.limit + 1 - matched.length;
      const rows = this.sql
        .exec<LogRow>(
          `SELECT * FROM _logs ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""} ORDER BY seq DESC LIMIT ?`,
          ...([...params, ...stepParams] as SqlStorageValue[]),
          take,
        )
        .toArray();
      for (const row of rows) {
        const entry = this.#toEntry(row);
        if (!q.search || messageMatches(entry.message, q.search)) matched.push(entry);
        if (matched.length > q.limit) break;
      }
      if (rows.length < take) break;
      beforeSeq = rows.at(-1)!.seq;
    }
    const entries = matched.slice(0, q.limit);
    return {
      entries,
      nextBeforeSeq: matched.length > q.limit ? entries.at(-1)!.seq : null,
      lastSeq: this.lastSeq(),
    };
  }

  /** Entries after `afterSeq` (or, without it, new ones), waiting up to `timeoutMs` for the first. */
  async watch(input: LogsWatchInput): Promise<LogsWatchResponse> {
    const w = parseInput(LogsWatchSchema, input);
    let afterSeq = w.afterSeq ?? this.lastSeq();
    const read = (): LogEntry[] => {
      const { where, params } = filterSql(w);
      where.push("seq > ?");
      params.push(afterSeq);
      return this.sql
        .exec<LogRow>(`SELECT * FROM _logs WHERE ${where.join(" AND ")} ORDER BY seq ASC LIMIT ?`, ...(params as SqlStorageValue[]), w.maxEntries)
        .toArray()
        .map((row) => this.#toEntry(row));
    };
    let entries = read();
    if (entries.length === 0 && w.timeoutMs > 0) {
      afterSeq = Math.max(afterSeq, this.lastSeq());
      await new Promise<void>((resolve) => {
        const follower: Follower = {
          filter: w,
          wake: () => {
            clearTimeout(timer);
            this.#followers.delete(follower);
            resolve();
          },
        };
        const timer = setTimeout(follower.wake, w.timeoutMs);
        this.#followers.add(follower);
      });
      entries = read();
    }
    return {
      entries,
      // With nothing matching, entries the filter skipped still move the cursor past them.
      lastSeq: entries.at(-1)?.seq ?? Math.max(afterSeq, this.lastSeq()),
      timedOut: entries.length === 0,
    };
  }
}
