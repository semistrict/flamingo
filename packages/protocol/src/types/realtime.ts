import { z } from "zod";
import { DEFAULT_LIVE_QUERY_LIMIT, MAX_LIVE_QUERY_LIMIT } from "../limits.ts";
import {
  OrderByClauseSchema,
  QueryWhereSchema,
  type OrderByClause,
  type QueryWhere,
  type RecordEnvelope,
} from "./records.ts";

/* ----------------------------- Realtime LiveQuery ----------------------------- */

const LIVE_QUERY_EVENT_TYPES = ["create", "update", "delete", "enter", "leave"] as const;
export const LiveQueryEventTypeSchema = z.enum(LIVE_QUERY_EVENT_TYPES);
export type LiveQueryEventType = z.infer<typeof LiveQueryEventTypeSchema>;

export type LiveQueryOverflowReason = "rate_limit" | "backlog_expired" | "cursor_unavailable";

export interface RecordsWatchRequest {
  collection: string;
  collectionGroup?: boolean;
  recursive?: boolean;
  where?: QueryWhere;
  orderBy?: OrderByClause[];
  limit?: number;
  includeInitial?: boolean;
  afterSeq?: number;
  events?: LiveQueryEventType[];
  /** Maximum wait window in milliseconds (0..30000, default 15000). */
  timeoutMs?: number;
  /** Return immediately once initial data (when includeInitial is true) or the first matching event arrives. */
  returnOnFirst?: boolean;
  /** Maximum number of live events to collect per call (1..100, default 50). */
  maxEvents?: number;
}

export interface RecordsWatchEvent<TData extends Record<string, unknown> = Record<string, unknown>> {
  seq: number;
  event: LiveQueryEventType;
  record: RecordEnvelope<TData>;
  previous?: RecordEnvelope<TData>;
}

interface RecordsWatchOverflow {
  seq: number;
  skipped: number;
  reason: LiveQueryOverflowReason;
  code: "SUBSCRIPTION_OVERFLOW";
  message: string;
  resyncRequired: true;
}

export type RecordsWatchStopReason = "snapshot" | "event" | "max_events" | "timeout" | "overflow";

export interface RecordsWatchResponse<TData extends Record<string, unknown> = Record<string, unknown>> {
  collection: string;
  recursive: boolean;
  collectionGroup: boolean;
  lastSeq: number;
  snapshot: { seq: number; records: RecordEnvelope<TData>[]; truncated?: boolean } | null;
  events: RecordsWatchEvent<TData>[];
  overflow: RecordsWatchOverflow | null;
  timedOut: boolean;
  reason: RecordsWatchStopReason;
}

export interface PresenceViewer {
  id: string;
  uid: string | null;
  name: string;
  initials: string;
  page: string;
  tabs: number;
  joinedAt: number;
}

/**
 * A live query: what a subscription (and a binding's `this.env.DB.watch()`) follows. The same
 * scope, filter and order as a query, without its cursor or field selection.
 */
export const LiveQuerySchema = z.object({
  collection: z.string().min(1),
  collectionGroup: z.boolean().default(false),
  recursive: z.boolean().default(false),
  where: QueryWhereSchema.optional(),
  orderBy: z.array(OrderByClauseSchema).max(4).optional(),
  limit: z.number().int().min(1).max(MAX_LIVE_QUERY_LIMIT).default(DEFAULT_LIVE_QUERY_LIMIT),
});
export type LiveQuery = z.output<typeof LiveQuerySchema>;

export const LiveQueryClientFrameSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("auth"),
    token: z.string().min(1),
    sessionId: z.string().min(1).optional(),
  }),
  LiveQuerySchema.extend({
    op: z.literal("subscribe"),
    subId: z.string().min(1),
    includeInitial: z.boolean().default(true),
    afterSeq: z.number().int().nonnegative().optional(),
    maxEventsPerSecond: z.number().int().min(1).max(1000).optional(),
  }),
  z.object({
    op: z.literal("unsubscribe"),
    subId: z.string().min(1),
  }),
  z.object({
    op: z.literal("presence"),
    page: z.string().min(1).max(512),
    name: z.string().max(120).optional(),
  }),
  z.object({
    op: z.literal("ping"),
  }),
]);
export type LiveQueryClientFrame = z.infer<typeof LiveQueryClientFrameSchema>;

export const DATABASE_CHANGE_AREAS = [
  "records",
  "pages",
  "bindings",
  "comments",
  "rules",
  "roles",
  "schedules",
  "checkpoints",
  "audit",
  "meta",
] as const;
export type DatabaseChangeArea = (typeof DATABASE_CHANGE_AREAS)[number];

export type LiveQueryServerFrame =
  /**
   * `ttlMs` is how long the authentication still lasts, for a client whose clock is not the
   * server's; `null` when it does not end. Older servers omit it.
   */
  | { op: "auth_ok"; principalId: string | null; expiresAt: number | null; ttlMs?: number | null }
  /** Registration watermark. Older servers may omit it. Replay is complete only at `synced`. */
  | { op: "subscribed"; subId: string; queryHash: string; seq?: number }
  | { op: "synced"; subId: string; seq: number }
  | { op: "unsubscribed"; subId: string }
  | { op: "presence"; viewers: PresenceViewer[]; selfId: string }
  | { op: "snapshot"; subId: string; seq: number; records: RecordEnvelope[]; truncated?: boolean }
  | {
      op: "event";
      subId: string;
      seq: number;
      event: LiveQueryEventType;
      record: RecordEnvelope;
      previous?: RecordEnvelope;
      /** Optional caller-supplied mutation ID echoed back so the originating client never double-applies optimistic ops. */
      clientMutationId?: string;
    }
  | {
      op: "overflow";
      subId: string;
      seq: number;
      skipped: number;
      reason: LiveQueryOverflowReason;
      code: "SUBSCRIPTION_OVERFLOW";
      message: string;
      resyncRequired: true;
    }
  | { op: "invalidate"; areas: DatabaseChangeArea[]; seq: number }
  | { op: "pong" }
  | { op: "error"; subId?: string; code: string; message: string; hint?: string };
