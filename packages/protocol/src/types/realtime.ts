import { z } from "zod";
import { DEFAULT_LIVE_QUERY_LIMIT, MAX_LIVE_QUERY_LIMIT } from "../limits.ts";
import type { PrincipalType } from "./auth.ts";
import {
  knownFieldsObject,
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

export const MAX_PRESENCE_ROOMS_PER_SOCKET = 8;
export const MAX_PRESENCE_ROOM_NAME_LEN = 64;
export const MAX_PRESENCE_STATE_BYTES = 4096;
export const MAX_PRESENCE_EVENT_NAME_LEN = 64;
export const RESERVED_SHELL_PRESENCE_ROOM = "flamingo:shell";

export interface PresenceController {
  /** Verified human controller UID (`usr_...`), when known. */
  uid: string | null;
  /** Verified display name of the human controlling or sponsoring this agent. */
  name: string;
}

export interface PresenceAgentInfo {
  id: string;
  name: string;
  handle?: string;
  kind: "coding" | "runtime";
  /** Verified human controlling this agent, or `null` when operating autonomously. */
  controlledBy?: PresenceController | null;
}

export interface PresenceViewer {
  id: string;
  uid: string | null;
  name: string;
  initials: string;
  page: string;
  tabs: number;
  joinedAt: number;
  principalType?: PrincipalType;
  agent?: PresenceAgentInfo | null;
}

export interface PresencePeer<TState extends Record<string, unknown> = Record<string, unknown>> {
  peerId: string;
  uid: string | null;
  name: string;
  initials: string;
  joinedAt: number;
  updatedAt: number;
  state: TState;
  principalType?: PrincipalType;
  agent?: PresenceAgentInfo | null;
}

/**
 * A live query: what a subscription (and a binding's `this.env.DB.watch()`) follows. The same
 * scope, filter and order as a query, without its cursor or field selection.
 */
export const LiveQuerySchema = knownFieldsObject({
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
    agentName: z.string().trim().min(1).max(80).optional(),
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
    op: z.literal("presence_join"),
    room: z.string().min(1).max(MAX_PRESENCE_ROOM_NAME_LEN),
    state: z.record(z.string(), z.unknown()).optional(),
    name: z.string().max(120).optional(),
  }),
  z.object({
    op: z.literal("presence_state"),
    room: z.string().min(1).max(MAX_PRESENCE_ROOM_NAME_LEN),
    state: z.record(z.string(), z.unknown()),
    merge: z.boolean().optional(),
  }),
  z.object({
    op: z.literal("presence_broadcast"),
    room: z.string().min(1).max(MAX_PRESENCE_ROOM_NAME_LEN),
    event: z.string().min(1).max(MAX_PRESENCE_EVENT_NAME_LEN),
    payload: z.unknown().optional(),
    includeSelf: z.boolean().optional(),
  }),
  z.object({
    op: z.literal("presence_leave"),
    room: z.string().min(1).max(MAX_PRESENCE_ROOM_NAME_LEN),
  }),
  z.object({
    op: z.literal("ping"),
  }),
]);
export type LiveQueryClientFrame = z.infer<typeof LiveQueryClientFrameSchema>;

export type PresenceServerFrame =
  | { op: "presence_snapshot"; room: string; selfPeerId: string; peers: PresencePeer[] }
  | { op: "presence_peer_joined"; room: string; peer: PresencePeer }
  | {
      op: "presence_peer_updated";
      room: string;
      peerId: string;
      state: Record<string, unknown>;
      merge?: boolean;
      updatedAt: number;
    }
  | { op: "presence_peer_left"; room: string; peerId: string }
  | {
      op: "presence_event";
      room: string;
      peerId: string;
      uid: string | null;
      name: string;
      principalType?: PrincipalType;
      agent?: PresenceAgentInfo | null;
      event: string;
      payload?: unknown;
      sentAt: number;
    }
  | { op: "error"; room?: string; code: string; message: string; hint?: string };

export const SITE_CHANGE_AREAS = [
  "records",
  "site",
  "git",
  "bindings",
  "comments",
  "rules",
  "roles",
  "schedules",
  "checkpoints",
  "audit",
  "meta",
] as const;
export type SiteChangeArea = (typeof SITE_CHANGE_AREAS)[number];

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
  | { op: "presence_snapshot"; room: string; selfPeerId: string; peers: PresencePeer[] }
  | { op: "presence_peer_joined"; room: string; peer: PresencePeer }
  | {
      op: "presence_peer_updated";
      room: string;
      peerId: string;
      state: Record<string, unknown>;
      merge?: boolean;
      updatedAt: number;
    }
  | { op: "presence_peer_left"; room: string; peerId: string }
  | {
      op: "presence_event";
      room: string;
      peerId: string;
      uid: string | null;
      name: string;
      principalType?: PrincipalType;
      agent?: PresenceAgentInfo | null;
      event: string;
      payload?: unknown;
      sentAt: number;
    }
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
  | { op: "invalidate"; areas: SiteChangeArea[]; seq: number }
  | { op: "pong" }
  | { op: "error"; subId?: string; room?: string; code: string; message: string; hint?: string };
