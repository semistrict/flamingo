import { z } from "zod";
import type { AuditActor } from "./types.ts";

/**
 * Database logs: what happened while people and agents used a database, kept by the database
 * for its owners and developers (and their agents) to follow and debug.
 *
 * - `page`: console output, uncaught errors and unhandled rejections of `flamingo:pages` as
 *   viewers use the site.
 * - `request`: calls against the database that failed (rule denials, invalid queries, quota,
 *   version conflicts, …), from MCP, RPC, HTTP and pages alike.
 * - `api`: outside API calls (`flamingo:apis`) that were refused or failed upstream.
 * - `code`: console output and failures of `code_execute` code and of stored bindings (`flamingo:bindings`).
 */

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export const LogLevelSchema = z.enum(LOG_LEVELS);
export type LogLevel = z.infer<typeof LogLevelSchema>;

export const LOG_SOURCES = ["page", "request", "api", "code"] as const;
export const LogSourceSchema = z.enum(LOG_SOURCES);
export type LogSource = z.infer<typeof LogSourceSchema>;

/** Whether `level` is at least `minLevel` (`debug` < `info` < `warn` < `error`). */
export function logLevelAtLeast(level: LogLevel, minLevel: LogLevel): boolean {
  return LOG_LEVELS.indexOf(level) >= LOG_LEVELS.indexOf(minLevel);
}

/** A database keeps its newest entries up to this many… */
export const LOG_RETENTION_ENTRIES = 10_000;
/** …and none older than this. */
export const LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Longer messages are cut to this many characters. */
export const MAX_LOG_MESSAGE_LENGTH = 4_000;

export interface LogEntry {
  /** Increases with every entry: pass the last one seen as `afterSeq` to follow the log. */
  seq: number;
  ts: string;
  level: LogLevel;
  source: LogSource;
  message: string;
  /** The error code (`RULE_DENIED`, `INVALID_QUERY`, …) or upstream HTTP status of a failure. */
  code: string | null;
  /** The page route a `page` entry came from, or the binding (or `code_execute`) a `code` entry came from. */
  route: string | null;
  /** Who was acting: the page's viewer, or the caller of the failed request. */
  actor: AuditActor | null;
  details: Record<string, unknown>;
}

const logFilter = {
  minLevel: LogLevelSchema.optional().describe("Only entries at this level or above (debug < info < warn < error)."),
  sources: z.array(LogSourceSchema).min(1).optional().describe("Only entries from these sources."),
};

export const LogsQuerySchema = z.object({
  ...logFilter,
  search: z.string().min(1).max(200).optional().describe("Only entries whose message contains this text (case-insensitive)."),
  since: z.string().datetime().optional().describe("Only entries at or after this ISO time."),
  beforeSeq: z.number().int().positive().optional().describe("Page backwards: pass the previous response's `nextBeforeSeq`."),
  limit: z.number().int().min(1).max(200).default(50),
});
export type LogsQueryInput = z.input<typeof LogsQuerySchema>;

export interface LogsQueryResponse {
  /** Newest first. */
  entries: LogEntry[];
  /** Pass as `beforeSeq` for older entries; `null` when there are none. */
  nextBeforeSeq: number | null;
  /** The newest entry's `seq` (0 when empty): pass as `afterSeq` to `logs_watch` to follow from here. */
  lastSeq: number;
}

export const LogsWatchSchema = z.object({
  ...logFilter,
  afterSeq: z.number().int().nonnegative().optional().describe("Return entries after this `seq` (omit to wait for new ones only)."),
  timeoutMs: z.number().int().min(0).max(30_000).default(15_000),
  maxEntries: z.number().int().min(1).max(200).default(100),
});
export type LogsWatchInput = z.input<typeof LogsWatchSchema>;

export interface LogsWatchResponse {
  /** Oldest first. */
  entries: LogEntry[];
  /** Pass as `afterSeq` on the next call. */
  lastSeq: number;
  /** True when no matching entry arrived within `timeoutMs`. */
  timedOut: boolean;
}

/** One console call or error a sandboxed page reported (validated and rate-limited per viewer). */
export const PageLogInputSchema = z.object({
  level: LogLevelSchema,
  message: z.string(),
  route: z.string().max(2_048).optional(),
  /** Stack trace of an uncaught error or rejection. */
  stack: z.string().optional(),
  /** How many identical consecutive entries this one stands for. */
  repeat: z.number().int().min(1).optional(),
});
export type PageLogInput = z.infer<typeof PageLogInputSchema>;

/** At most this many page entries are sent at once. */
export const MAX_PAGE_LOG_BATCH = 50;
export const PageLogBatchSchema = z.array(PageLogInputSchema).max(MAX_PAGE_LOG_BATCH);
