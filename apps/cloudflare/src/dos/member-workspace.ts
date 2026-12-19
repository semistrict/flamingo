import type {
  AppendInboxEventInput,
  DatabaseSurface,
  InboxEvent,
  InboxEventKind,
  InboxQueryInput,
  InboxQueryResponse,
  InboxWatchInput,
  InboxWatchResponse,
  MemberDatabaseState,
  MemberWorkspaceState,
} from "@flamingo/protocol";
import { archiveInbox, markInboxRead } from "./member-workspace/inbox-mutations.ts";
import {
  appendInboxEvent,
  listInitialInbox,
  queryInbox,
  watchInbox,
  type InitialInboxResponse,
} from "./member-workspace/inbox-stream.ts";
import { lastInboxSeq, unreadCount, type InboxFollower } from "./member-workspace/schema.ts";
import {
  getDatabaseState,
  getWorkspaceState,
  recordDatabaseEdit,
  recordDatabaseOpen,
  removeDatabaseState,
  setDatabaseMuted,
  setDatabaseStarred,
} from "./member-workspace/workspace.ts";

export { WORKSPACE_TABLES_SQL } from "./member-workspace/schema.ts";
export type { InitialInboxResponse } from "./member-workspace/inbox-stream.ts";

/**
 * Per-member workspace state (starred databases, recently opened, recently edited, mute flags)
 * and bounded live-streamable inbox event stream inside `MemberDO`.
 */
export class MemberWorkspaceStore {
  readonly #followers = new Set<InboxFollower>();

  constructor(private readonly storage: DurableObjectStorage) {}

  lastInboxSeq(): number {
    return lastInboxSeq(this.storage.sql);
  }

  unreadCount(): number {
    return unreadCount(this.storage.sql);
  }

  getWorkspaceState(): MemberWorkspaceState {
    return getWorkspaceState(this.storage.sql);
  }

  getDatabaseState(databaseId: string): MemberDatabaseState | null {
    return getDatabaseState(this.storage.sql, databaseId);
  }

  setDatabaseStarred(databaseId: string, starred: boolean): MemberDatabaseState {
    return setDatabaseStarred(this.storage, databaseId, starred);
  }

  setDatabaseMuted(databaseId: string, muted: boolean): MemberDatabaseState {
    return setDatabaseMuted(this.storage, databaseId, muted);
  }

  recordDatabaseOpen(input: {
    databaseId: string;
    surface: DatabaseSurface;
    openedAt?: string;
  }): MemberDatabaseState {
    return recordDatabaseOpen(this.storage, input);
  }

  recordDatabaseEdit(input: {
    databaseId: string;
    summary?: string | null;
    editedAt?: string;
  }): MemberDatabaseState {
    return recordDatabaseEdit(this.storage, input);
  }

  removeDatabaseState(databaseId: string): void {
    removeDatabaseState(this.storage.sql, databaseId);
  }

  appendInboxEvent(input: AppendInboxEventInput): InboxEvent {
    return appendInboxEvent(this.storage, this.#followers, input);
  }

  queryInbox(input: InboxQueryInput = {}): InboxQueryResponse {
    return queryInbox(this.storage.sql, input);
  }

  listInitialInbox(limit = 40): InitialInboxResponse {
    return listInitialInbox(this.storage.sql, limit);
  }

  async watchInbox(input: InboxWatchInput = {}): Promise<InboxWatchResponse> {
    return watchInbox(this.storage.sql, this.#followers, input);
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
    return markInboxRead(this.storage, this.#followers, input);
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
    return archiveInbox(this.storage, this.#followers, input);
  }
}
