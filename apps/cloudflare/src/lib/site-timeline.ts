import type { AuditLogEntry, LogEntry, LogSource } from "@flamingo/protocol";
import { sanitizeAuditEntryForExport } from "./audit-export.ts";
import { sanitizeLogEntryForExport } from "./logs-export.ts";

/** What happened on a site, from its log and its audit log, as one list. */
export type TimelineEntry =
  | { kind: "log"; key: string; ts: number; entry: LogEntry }
  | { kind: "audit"; key: string; ts: number; entry: AuditLogEntry };

export type TimelineSource = LogSource | "audit";

/** One log's part of the timeline, as far back as it has been read. */
export interface TimelineFeed {
  /** Newest first. */
  entries: readonly TimelineEntry[];
  /** Everything since this time has been read; `-Infinity` when nothing older is left. */
  readBackTo: number;
}

export function logFeed(entries: readonly LogEntry[], hasOlder: boolean): TimelineFeed {
  const items = entries.map((entry): TimelineEntry => ({
    kind: "log",
    key: `log:${entry.seq}`,
    ts: Date.parse(entry.ts),
    entry,
  }));
  return { entries: items, readBackTo: oldestRead(items, hasOlder) };
}

export function auditFeed(entries: readonly AuditLogEntry[], hasOlder: boolean): TimelineFeed {
  const items = entries.map((entry): TimelineEntry => ({ kind: "audit", key: `audit:${entry.id}`, ts: entry.ts, entry }));
  return { entries: items, readBackTo: oldestRead(items, hasOlder) };
}

function oldestRead(entries: readonly TimelineEntry[], hasOlder: boolean): number {
  return hasOlder ? (entries.at(-1)?.ts ?? Infinity) : -Infinity;
}

/** How far back every one of `feeds` has been read. */
export function readBackTo(feeds: readonly TimelineFeed[]): number {
  return Math.max(-Infinity, ...feeds.map((feed) => feed.readBackTo));
}

/**
 * The feeds as one list, newest first. It ends where the feed read least far back does: past
 * there, that feed's entries would be missing between the others' without a sign of it.
 */
export function mergeFeeds(feeds: readonly TimelineFeed[]): TimelineEntry[] {
  const end = readBackTo(feeds);
  return feeds
    .flatMap((feed) => feed.entries)
    .filter((entry) => entry.ts >= end)
    .sort((a, b) => b.ts - a.ts);
}

/** An entry as exported and copied: secrets redacted, and audit entries marked by their `source`. */
export function exportTimelineEntry(item: TimelineEntry): LogEntry | (AuditLogEntry & { source: "audit" }) {
  return item.kind === "log"
    ? sanitizeLogEntryForExport(item.entry)
    : { source: "audit", ...sanitizeAuditEntryForExport(item.entry) };
}

/** One JSON object per line. */
export function serializeTimelineToNdjson(items: readonly TimelineEntry[]): string {
  return items.map((item) => `${JSON.stringify(exportTimelineEntry(item))}\n`).join("");
}

export function serializeTimelineToJson(items: readonly TimelineEntry[]): string {
  return JSON.stringify(items.map(exportTimelineEntry), null, 2);
}
