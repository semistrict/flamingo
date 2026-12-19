import { FlamingoError } from "@flamingo/protocol";
import type {
  PreviewBrowserDisposableHandle,
  PreviewBrowserSessionState,
  PreviewBrowserTabState,
} from "../sites/browser-session-types.ts";
import { addMissingColumns } from "./sql-schema.ts";

const MAX_PREVIEW_SESSIONS_PER_MEMBER = 4;
export const MAX_TABS_PER_PREVIEW_SESSION = 8;
export const MAX_PREVIEW_DRAFT_HTML_BYTES = 512 * 1024;
export const MAX_PREVIEW_TAB_ROW_BYTES = 1024 * 1024;
const DEFAULT_PREVIEW_LEASE_MS = 60_000;
const utf8Encoder = new TextEncoder();
const utf8Bytes = (value: string) => utf8Encoder.encode(value).byteLength;

export const PREVIEW_SESSIONS_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _preview_browser_sessions (
    session_id TEXT PRIMARY KEY,
    state_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    lease_id TEXT,
    lease_expires_at INTEGER,
    version INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS _preview_browser_tabs (
    session_id TEXT NOT NULL,
    tab_id TEXT NOT NULL,
    tab_index INTEGER NOT NULL,
    state_json TEXT NOT NULL,
    PRIMARY KEY (session_id, tab_id)
  );
  CREATE TABLE IF NOT EXISTS _preview_browser_pending_disposals (
    session_id TEXT PRIMARY KEY,
    handle_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
`;

export function migratePreviewSessionsSchema(sql: SqlStorage): void {
  addMissingColumns(sql, [
    ["_preview_browser_sessions", "lease_id", "TEXT"],
    ["_preview_browser_sessions", "lease_expires_at", "INTEGER"],
    ["_preview_browser_sessions", "version", "INTEGER NOT NULL DEFAULT 0"],
  ]);
}

export interface MemberPreviewSessionsStorage {
  readonly sql: SqlStorage;
  transactionSync<T>(closure: () => T): T;
}

export type PreviewSessionLeaseResult =
  | { acquired: true; state: PreviewBrowserSessionState | null; evicted: PreviewBrowserDisposableHandle[] }
  | { acquired: false; sessionId: string; retryAfterMs: number; evicted: PreviewBrowserDisposableHandle[] };

export type PreviewSessionSaveOptions = { leaseId?: string; expectedVersion?: number; releaseLease?: boolean };
export type PreviewSessionDeleteOptions = { leaseId?: string; expectedVersion?: number; queueDisposal?: boolean };

type PreviewSessionRow = { session_id: string; state_json: string; version: number };
type PreviewSessionLeaseMeta = { lease_id: string | null; lease_expires_at: number | null; version: number };
type PreviewSessionLeaseRow = PreviewSessionRow & PreviewSessionLeaseMeta;

function toDisposableHandle(state: PreviewBrowserSessionState): PreviewBrowserDisposableHandle {
  const contextIds = new Set<string>();
  if (state.browserContextId) contextIds.add(state.browserContextId);
  for (const tab of state.tabs) {
    if (tab.browserContextId) contextIds.add(tab.browserContextId);
  }
  return {
    sessionId: state.sessionId,
    backendKind: state.backendKind,
    ...(state.cdpSessionId ? { cdpSessionId: state.cdpSessionId } : {}),
    browserContextIds: [...contextIds],
  };
}

function validatePreviewSessionBounds(state: PreviewBrowserSessionState): string[] {
  if (state.tabs.length > MAX_TABS_PER_PREVIEW_SESSION) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Preview browser sessions are limited to ${MAX_TABS_PER_PREVIEW_SESSION} open tabs.`,
      { hint: "Close an unused tab with browser_tabs({ action: 'close', index }) before opening another." },
    );
  }
  const encodedTabs: string[] = [];
  for (const tab of state.tabs) {
    if (tab.draftHtml !== undefined) {
      const bytes = utf8Bytes(tab.draftHtml);
      if (bytes > MAX_PREVIEW_DRAFT_HTML_BYTES) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Draft preview HTML (${bytes} bytes) exceeds the ${MAX_PREVIEW_DRAFT_HTML_BYTES}-byte limit.`,
          { hint: "Reduce inline HTML size or save large assets to flamingo:pages." },
        );
      }
    }
    for (const entry of tab.history ?? []) {
      if (entry.draftHtml !== undefined && utf8Bytes(entry.draftHtml) > MAX_PREVIEW_DRAFT_HTML_BYTES) {
        throw new FlamingoError("INVALID_QUERY", `History draft HTML exceeds the ${MAX_PREVIEW_DRAFT_HTML_BYTES}-byte limit.`);
      }
    }
    const encoded = JSON.stringify(tab);
    const rowBytes = utf8Bytes(encoded);
    if (rowBytes > MAX_PREVIEW_TAB_ROW_BYTES) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Encoded preview tab state (${rowBytes} bytes) exceeds the ${MAX_PREVIEW_TAB_ROW_BYTES}-byte storage limit.`,
        { hint: "Clear console/network logs or reduce inline draft HTML size." },
      );
    }
    encodedTabs.push(encoded);
  }
  return encodedTabs;
}

function assertLeaseMatches(
  existing: PreviewSessionLeaseMeta,
  leaseId: string,
  expectedVersion: number | undefined,
  now: number,
  message: string,
  hint: string,
): void {
  const leaseMatches = existing.lease_id === leaseId && existing.lease_expires_at !== null && existing.lease_expires_at > now;
  const versionMatches = expectedVersion === undefined || existing.version === expectedVersion;
  if (!leaseMatches || !versionMatches) {
    throw new FlamingoError("VERSION_CONFLICT", message, { retryable: true, hint });
  }
}

/** Per-member preview browser session, tab state, lease, and pending disposal store inside `MemberDO`. */
export class MemberPreviewSessionsStore {
  constructor(private readonly storage: MemberPreviewSessionsStorage) {}

  private get sql(): SqlStorage { return this.storage.sql; }

  private selectSessionWithLeaseSync(sessionId?: string): PreviewSessionLeaseRow | undefined {
    const sql = sessionId
      ? "SELECT session_id, state_json, lease_id, lease_expires_at, version FROM _preview_browser_sessions WHERE session_id = ? LIMIT 1"
      : "SELECT session_id, state_json, lease_id, lease_expires_at, version FROM _preview_browser_sessions ORDER BY updated_at DESC LIMIT 1";
    const cursor = sessionId ? this.sql.exec<PreviewSessionLeaseRow>(sql, sessionId) : this.sql.exec<PreviewSessionLeaseRow>(sql);
    return cursor.toArray()[0];
  }

  private assemblePreviewSessionSync(row: { session_id: string; state_json: string; version?: number }): PreviewBrowserSessionState {
    const parsed = JSON.parse(row.state_json) as PreviewBrowserSessionState;
    const tabRows = this.sql
      .exec<{ state_json: string }>("SELECT state_json FROM _preview_browser_tabs WHERE session_id = ? ORDER BY tab_index ASC", row.session_id)
      .toArray();
    const tabs = tabRows.length > 0 ? tabRows.map((r) => JSON.parse(r.state_json) as PreviewBrowserTabState) : parsed.tabs;
    return { ...parsed, tabs, version: typeof row.version === "number" ? row.version : (parsed.version ?? 0) };
  }

  private deletePreviewSessionSync(sessionId: string): void {
    this.sql.exec("DELETE FROM _preview_browser_tabs WHERE session_id = ?", sessionId);
    this.sql.exec("DELETE FROM _preview_browser_sessions WHERE session_id = ?", sessionId);
  }

  private enqueuePendingDisposalsSync(handles: readonly PreviewBrowserDisposableHandle[], now: number): void {
    for (const handle of handles) {
      this.sql.exec(
        "INSERT OR REPLACE INTO _preview_browser_pending_disposals (session_id, handle_json, created_at) VALUES (?, ?, ?)",
        handle.sessionId, JSON.stringify(handle), now,
      );
    }
  }

  private peekPendingDisposalsSync(): PreviewBrowserDisposableHandle[] {
    return this.sql
      .exec<{ handle_json: string }>("SELECT handle_json FROM _preview_browser_pending_disposals ORDER BY created_at ASC")
      .toArray()
      .map((r) => JSON.parse(r.handle_json) as PreviewBrowserDisposableHandle);
  }

  private listSessionRowsSync(): PreviewSessionRow[] {
    return this.sql
      .exec<PreviewSessionRow>("SELECT session_id, state_json, version FROM _preview_browser_sessions ORDER BY updated_at DESC")
      .toArray();
  }

  private evictSessionRowsSync(rows: readonly PreviewSessionRow[], now: number): void {
    const evicted: PreviewBrowserDisposableHandle[] = [];
    for (const row of rows) {
      evicted.push(toDisposableHandle(this.assemblePreviewSessionSync(row)));
      this.deletePreviewSessionSync(row.session_id);
    }
    this.enqueuePendingDisposalsSync(evicted, now);
  }

  private pruneExpiredPreviewSessionsSync(now: number): void {
    const expired = this.sql
      .exec<PreviewSessionRow>("SELECT session_id, state_json, version FROM _preview_browser_sessions WHERE expires_at <= ?", now)
      .toArray();
    this.evictSessionRowsSync(expired, now);
  }

  ackPreviewDisposals(sessionIds: string[]): void {
    if (sessionIds.length === 0) return;
    this.storage.transactionSync(() => {
      for (const id of sessionIds) {
        this.sql.exec("DELETE FROM _preview_browser_pending_disposals WHERE session_id = ?", id);
      }
    });
  }

  listPendingPreviewDisposals(): PreviewBrowserDisposableHandle[] {
    return this.storage.transactionSync(() => this.peekPendingDisposalsSync());
  }

  getPreviewSession(sessionId?: string): PreviewBrowserSessionState | null {
    const now = Date.now();
    return this.storage.transactionSync(() => {
      this.pruneExpiredPreviewSessionsSync(now);
      const row = this.selectSessionWithLeaseSync(sessionId);
      return row ? this.assemblePreviewSessionSync(row) : null;
    });
  }

  acquirePreviewSessionLease(
    sessionId: string | undefined,
    leaseId: string,
    ttlMs = DEFAULT_PREVIEW_LEASE_MS,
  ): PreviewSessionLeaseResult {
    const now = Date.now();
    return this.storage.transactionSync(() => {
      this.pruneExpiredPreviewSessionsSync(now);
      const evicted = this.peekPendingDisposalsSync();
      const row = this.selectSessionWithLeaseSync(sessionId);
      if (!row) return { acquired: true as const, state: null, evicted };
      if (row.lease_id && row.lease_id !== leaseId && row.lease_expires_at !== null && row.lease_expires_at > now) {
        return {
          acquired: false as const,
          sessionId: row.session_id,
          retryAfterMs: Math.max(50, row.lease_expires_at - now),
          evicted,
        };
      }
      this.sql.exec(
        "UPDATE _preview_browser_sessions SET lease_id = ?, lease_expires_at = ? WHERE session_id = ?",
        leaseId, now + ttlMs, row.session_id,
      );
      return { acquired: true as const, state: this.assemblePreviewSessionSync(row), evicted };
    });
  }

  releasePreviewSessionLease(sessionId: string, leaseId: string): void {
    this.storage.transactionSync(() => {
      this.sql.exec(
        "UPDATE _preview_browser_sessions SET lease_id = NULL, lease_expires_at = NULL WHERE session_id = ? AND lease_id = ?",
        sessionId, leaseId,
      );
    });
  }

  savePreviewSession(state: PreviewBrowserSessionState, opts?: PreviewSessionSaveOptions): { evicted: PreviewBrowserDisposableHandle[] } {
    const encodedTabs = validatePreviewSessionBounds(state);
    const now = Date.now();
    return this.storage.transactionSync(() => {
      this.pruneExpiredPreviewSessionsSync(now);
      const existing = this.sql
        .exec<PreviewSessionLeaseMeta>(
          "SELECT lease_id, lease_expires_at, version FROM _preview_browser_sessions WHERE session_id = ? LIMIT 1",
          state.sessionId,
        )
        .toArray()[0];

      if (opts?.leaseId) {
        if (!existing) {
          throw new FlamingoError(
            "NOT_FOUND",
            `Preview browser session '${state.sessionId}' was closed or expired before state could be saved.`,
            { hint: "Call browser_navigate to start a fresh preview browser session." },
          );
        }
        assertLeaseMatches(
          existing, opts.leaseId, opts.expectedVersion, now,
          `Preview browser session '${state.sessionId}' lease expired or was superseded by another operation.`,
          "Retry the browser action against the latest session state.",
        );
      }

      const nextVersion = (existing?.version ?? 0) + 1;
      const headerState: PreviewBrowserSessionState = { ...state, tabs: [], version: nextVersion };
      const keepLease = opts?.leaseId && opts.releaseLease === false;
      this.sql.exec(
        `INSERT OR REPLACE INTO _preview_browser_sessions
         (session_id, state_json, updated_at, expires_at, lease_id, lease_expires_at, version)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        state.sessionId, JSON.stringify(headerState), state.updatedAt, state.expiresAt,
        keepLease ? opts.leaseId! : null, keepLease ? now + DEFAULT_PREVIEW_LEASE_MS : null, nextVersion,
      );

      this.sql.exec("DELETE FROM _preview_browser_tabs WHERE session_id = ?", state.sessionId);
      for (let i = 0; i < state.tabs.length; i += 1) {
        this.sql.exec(
          "INSERT INTO _preview_browser_tabs (session_id, tab_id, tab_index, state_json) VALUES (?, ?, ?, ?)",
          state.sessionId, state.tabs[i]!.tabId, i, encodedTabs[i]!,
        );
      }

      this.evictSessionRowsSync(this.listSessionRowsSync().slice(MAX_PREVIEW_SESSIONS_PER_MEMBER), now);
      return { evicted: this.peekPendingDisposalsSync() };
    });
  }

  deletePreviewSession(sessionId: string, opts?: PreviewSessionDeleteOptions): boolean {
    if (!sessionId) return false;
    const now = Date.now();
    return this.storage.transactionSync(() => {
      const existing = this.sql
        .exec<PreviewSessionLeaseRow>(
          "SELECT session_id, state_json, lease_id, lease_expires_at, version FROM _preview_browser_sessions WHERE session_id = ? LIMIT 1",
          sessionId,
        )
        .toArray()[0];
      if (!existing) return false;
      if (opts?.leaseId) {
        assertLeaseMatches(
          existing, opts.leaseId, opts.expectedVersion, now,
          `Preview browser session '${sessionId}' lease expired or was updated before deletion.`,
          "Retry closing the preview session against its latest state.",
        );
      }
      if (opts?.queueDisposal) {
        this.enqueuePendingDisposalsSync([toDisposableHandle(this.assemblePreviewSessionSync(existing))], now);
      }
      this.deletePreviewSessionSync(sessionId);
      return true;
    });
  }

  listPreviewSessions(): PreviewBrowserSessionState[] {
    const now = Date.now();
    return this.storage.transactionSync(() => {
      this.pruneExpiredPreviewSessionsSync(now);
      return this.listSessionRowsSync().map((r) => this.assemblePreviewSessionSync(r));
    });
  }
}
