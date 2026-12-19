import { z } from "zod";
import type { AuditActor } from "./types.ts";

/** Where a user opened a database in Flamingo. */
export const DATABASE_SURFACES = ["inspector", "site"] as const;
export const DatabaseSurfaceSchema = z.enum(DATABASE_SURFACES);
export type DatabaseSurface = z.infer<typeof DatabaseSurfaceSchema>;

/** Per-member state for one database inside an organization (stored in `MemberDO`). */
export interface MemberDatabaseState {
  databaseId: string;
  starred: boolean;
  starredAt: string | null;
  lastOpenedAt: string | null;
  lastOpenedSurface: DatabaseSurface | null;
  openCount: number;
  lastEditedAt: string | null;
  lastEditSummary: string | null;
  muted: boolean;
  updatedAt: string;
}

/** Per-member workspace summary returned to the Console, MCP, and CLI. */
export interface MemberWorkspaceState {
  databases: MemberDatabaseState[];
  unreadCount: number;
  inboxLastSeq: number;
}

export const INBOX_EVENT_KINDS = [
  "database.create",
  "database.clone",
  "database.rename",
  "database.move",
  "database.delete",
  "pages.publish",
  "pages.delete",
  "records.write",
  "rules.apply",
  "role.set",
  "checkpoint.create",
  "checkpoint.rollback",
  "apis.install",
  "apis.remove",
  "bindings.install",
  "bindings.remove",
  "connection.manage",
  "session.start",
  "comment.create",
  "comment.reply",
  "comment.mention",
  "comment.resolve",
  "notification",
] as const;

export const InboxEventKindSchema = z.enum(INBOX_EVENT_KINDS);
export type InboxEventKind = z.infer<typeof InboxEventKindSchema>;

export const INBOX_FILTERS = ["unread", "all", "archived"] as const;
export const InboxFilterSchema = z.enum(INBOX_FILTERS);
export type InboxFilter = z.infer<typeof InboxFilterSchema>;

export const INBOX_RETENTION_EVENTS = 500;
export const INBOX_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_INBOX_TITLE_LENGTH = 160;
export const MAX_INBOX_BODY_LENGTH = 1000;
export const MAX_INBOX_HREF_LENGTH = 512;
export const MAX_INBOX_QUERY_LIMIT = 100;
export const MAX_INBOX_WATCH_TIMEOUT_MS = 30_000;
export const MAX_INBOX_BULK_KINDS = Math.max(32, INBOX_EVENT_KINDS.length);
export const InboxBulkKindsSchema = z.array(InboxEventKindSchema).min(1).max(MAX_INBOX_BULK_KINDS);

export type InboxDetailValue = string | number | boolean | null | string[];

export interface InboxEvent {
  seq: number;
  id: string;
  kind: InboxEventKind;
  databaseId: string | null;
  databaseName: string | null;
  title: string;
  body: string | null;
  href: string | null;
  actor: AuditActor | null;
  details: Record<string, InboxDetailValue>;
  repeatCount: number;
  readAt: string | null;
  archivedAt: string | null;
  createdAt: string;
  ts: number;
}

export interface AppendInboxEventInput {
  kind: InboxEventKind;
  databaseId?: string | null;
  databaseName?: string | null;
  title: string;
  body?: string | null;
  href?: string | null;
  actor?: AuditActor | null;
  details?: Record<string, InboxDetailValue>;
  /** Coalesces repeated events with the same key inside the coalescing window. */
  dedupeKey?: string | null;
  /** Coalescing window in ms when `dedupeKey` matches (default 60s). */
  coalesceWindowMs?: number;
  /** If true, insert as already read (does not increment unread badge). */
  markRead?: boolean;
  /** Optional ISO timestamp; defaults to now. */
  nowIso?: string;
}

export const InboxQuerySchema = z.object({
  filter: InboxFilterSchema.default("unread"),
  databaseId: z.string().min(1).optional(),
  kind: InboxEventKindSchema.optional(),
  beforeSeq: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(MAX_INBOX_QUERY_LIMIT).default(40),
});
export type InboxQueryInput = z.input<typeof InboxQuerySchema>;

export interface InboxQueryResponse {
  events: InboxEvent[];
  nextBeforeSeq: number | null;
  lastSeq: number;
  unreadCount: number;
  unreadByKind?: Partial<Record<InboxEventKind, number>>;
}

export const InboxWatchSchema = z.object({
  afterSeq: z.number().int().nonnegative().optional(),
  databaseId: z.string().min(1).optional(),
  unreadOnly: z.boolean().default(false),
  timeoutMs: z.number().int().min(0).max(MAX_INBOX_WATCH_TIMEOUT_MS).default(25_000),
  maxEvents: z.number().int().min(1).max(100).default(50),
});
export type InboxWatchInput = z.input<typeof InboxWatchSchema>;

export interface InboxWatchResponse {
  events: InboxEvent[];
  lastSeq: number;
  unreadCount: number;
  unreadByKind?: Partial<Record<InboxEventKind, number>>;
  timedOut: boolean;
}

const INBOX_HREF_BASE = "https://flamingo.invalid";

/** Validate a relative in-app path (preventing open redirects or `javascript:` URLs). */
export function sanitizeInboxHref(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_INBOX_HREF_LENGTH) return null;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  const queryOrHashIdx = trimmed.search(/[?#]/);
  const pathPart = queryOrHashIdx === -1 ? trimmed : trimmed.slice(0, queryOrHashIdx);
  if (pathPart.includes("\\")) return null;
  try {
    const parsed = new URL(trimmed, INBOX_HREF_BASE);
    if (parsed.origin !== INBOX_HREF_BASE || !parsed.pathname.startsWith("/")) return null;
  } catch {
    return null;
  }
  return trimmed;
}

export const InboxNotifySchema = z.object({
  title: z.string().trim().min(1).max(MAX_INBOX_TITLE_LENGTH),
  body: z.string().trim().max(MAX_INBOX_BODY_LENGTH).optional(),
  databaseId: z.string().min(1).optional(),
  href: z
    .string()
    .trim()
    .min(1)
    .max(MAX_INBOX_HREF_LENGTH)
    .refine((v) => sanitizeInboxHref(v) !== null, {
      message: "href must be a relative path starting with '/' (not '//' or '/\\').",
    })
    .optional(),
  recipientUserId: z.string().min(1).optional(),
  dedupeKey: z.string().trim().min(1).max(120).optional(),
});
export type InboxNotifyInput = z.input<typeof InboxNotifySchema>;

export interface WorkspaceSummary {
  orgId: string;
  unreadCount: number;
  starred: Array<{
    databaseId: string;
    name: string;
    hasSite: boolean;
    starredAt: string | null;
    lastOpenedAt: string | null;
    updatedAt: string | null;
  }>;
  recentlyOpened: Array<{
    databaseId: string;
    name: string;
    hasSite: boolean;
    lastOpenedAt: string;
    lastOpenedSurface: DatabaseSurface | null;
    openCount: number;
  }>;
  recentlyEdited: Array<{
    databaseId: string;
    name: string;
    hasSite: boolean;
    updatedAt: string;
    lastEditSummary: string | null;
    lastEditedBy: AuditActor | null;
    editedByMeAt: string | null;
  }>;
}
