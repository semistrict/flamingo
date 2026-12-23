import {
  FlamingoError,
  MAX_LOG_MESSAGE_LENGTH,
  PageLogBatchSchema,
  slugifyMentionHandle,
  stripSandboxUrls,
  toFlamingoError,
  type AuditActor,
  type AuditLogQueryInput,
  type AuditLogQueryResponse,
  type AuthContext,
  type DatabaseAgentInfo,
  type InboxDetailValue,
  type InboxEventKind,
  type LogsQueryInput,
  type LogsQueryResponse,
  type LogsWatchInput,
  type LogsWatchResponse,
  type PageLogInput,
} from "@flamingo/protocol";
import { isDatabaseOwner } from "@flamingo/core";
import { reportDatabaseActivity } from "../activity.ts";
import type { Env } from "../env.ts";
import type { AuditEntryInput, AuditLogStore } from "./audit-log.ts";
import type { DatabaseLogStore } from "./database-logs.ts";
import type { DatabaseRolesStore } from "./database-roles.ts";
import type { DatabaseSessionsStore } from "./database-sessions.ts";
import { resolveCallerDisplayName } from "./database-writes.ts";

/** The log's own methods: their failures are the caller's to see, not the database's. */
const UNLOGGED_METHODS = new Set(["queryLogs", "watchLogs", "recordPageLogs", "recordApiFailure"]);
/** Methods serving outside API calls (`flamingo:apis`): their failures are logged as `api`. */
const API_METHODS = new Set(["planApiCall", "apiOAuthStart", "apiOAuthClient", "storeApiConnection", "disconnectApi"]);

export interface DatabaseObservabilityMeta {
  orgId: string;
  databaseId: string;
  name: string;
}

export interface DatabaseActivityInput {
  kind: InboxEventKind;
  title: string;
  body?: string | null;
  href?: string | null;
  details?: Record<string, InboxDetailValue>;
  forceUnreadForUserIds?: string[];
  dedupeKey?: string | null;
  throttleKey?: string;
  throttleMs?: number;
  nowIso?: string;
}

export interface DatabaseObservabilityDependencies {
  env: Env;
  logs: Pick<DatabaseLogStore, "query" | "watch" | "append" | "appendPageEntries">;
  audit: Pick<AuditLogStore, "recordSync" | "querySync">;
  rolesStore: Pick<DatabaseRolesStore, "assertOwner" | "listStakeholderUserIdsSync">;
  sessions: Pick<DatabaseSessionsStore, "listAgentsSync">;
  getMetaValue(key: string): string | null;
  hasMetaSync(): boolean;
  assertOrg(auth: AuthContext): DatabaseObservabilityMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
}

export function isAuthContext(value: unknown): value is AuthContext {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<AuthContext>;
  return typeof v.orgId === "string" && typeof v.principalType === "string" && Array.isArray(v.scopes);
}

export function actorFromAuth(auth: AuthContext): AuditActor {
  const claimName =
    typeof auth.claims.name === "string"
      ? auth.claims.name
      : typeof auth.claims.preferred_username === "string"
        ? auth.claims.preferred_username
        : typeof auth.claims.email === "string"
          ? auth.claims.email
          : null;
  const agent = auth.actorAgent ?? auth.agent;
  return {
    id: auth.uid,
    type: auth.principalType,
    ...(claimName ? { name: claimName } : {}),
    ...(agent?.id ? { agentId: agent.id } : {}),
    ...(agent?.name ? { agentName: agent.name } : {}),
    ...(agent?.kind ? { agentKind: agent.kind } : {}),
    ...(auth.session?.id ? { sessionId: auth.session.id } : {}),
    ...(auth.session?.participants?.length ? { participants: auth.session.participants } : {}),
  };
}

/**
 * Database observability, audit, activity fanout, and hosted-site viewer context sub-store
 * for `DatabaseDO`: owns log querying/ingestion, failed RPC logging, throttled inbox activity
 * reporting, per-database audit log reads/writes, and `getSiteContext`.
 */
export class DatabaseObservabilityStore {
  private readonly lastActivityReportAt = new Map<string, number>();

  constructor(private readonly deps: DatabaseObservabilityDependencies) {}

  async getSiteContext(auth: AuthContext): Promise<{
    agents: DatabaseAgentInfo[];
    currentUser: {
      uid: string | null;
      name: string | null;
      handle: string | null;
      isOwner: boolean;
    };
  }> {
    this.deps.assertOrg(auth);
    const agents = this.deps.sessions.listAgentsSync();
    const hydrated = this.deps.hydrateAuth(auth);
    const displayName = resolveCallerDisplayName(hydrated);
    const isOwner = isDatabaseOwner(hydrated);
    return {
      agents,
      currentUser: {
        uid: hydrated.uid,
        name: displayName,
        handle: displayName ? slugifyMentionHandle(displayName) : null,
        isOwner,
      },
    };
  }

  /** This database's log, newest first (owners only: it shows every caller's failures). */
  async queryLogs(auth: AuthContext, input: LogsQueryInput): Promise<LogsQueryResponse> {
    this.deps.assertOrg(auth);
    this.deps.rolesStore.assertOwner(auth, "read this database's logs");
    return this.deps.logs.query(input);
  }

  /** Follow this database's log: entries after `afterSeq`, waiting up to `timeoutMs` for one. */
  async watchLogs(auth: AuthContext, input: LogsWatchInput): Promise<LogsWatchResponse> {
    this.deps.assertOrg(auth);
    this.deps.rolesStore.assertOwner(auth, "read this database's logs");
    return this.deps.logs.watch(input);
  }

  /** Record the console output and errors a hosted page reported while `auth` (its viewer) used it. */
  async recordPageLogs(auth: AuthContext, input: PageLogInput[]): Promise<{ accepted: number; dropped: number }> {
    this.deps.assertOrg(auth);
    const parsed = PageLogBatchSchema.safeParse(input);
    if (!parsed.success) {
      throw new FlamingoError("INVALID_QUERY", `Invalid page log entries: ${parsed.error.issues[0]?.message ?? "malformed"}.`);
    }
    const actor = actorFromAuth(this.deps.hydrateAuth(auth));
    return this.deps.logs.appendPageEntries(
      auth.uid ?? actor.id ?? "anonymous",
      parsed.data.map((entry) => {
        const cleanMsg = stripSandboxUrls(entry.message);
        const cleanStack = entry.stack ? stripSandboxUrls(entry.stack).slice(0, MAX_LOG_MESSAGE_LENGTH) : undefined;
        return {
          level: entry.level,
          source: "page" as const,
          message: entry.repeat && entry.repeat > 1 ? `${cleanMsg} (×${entry.repeat})` : cleanMsg,
          route: entry.route ?? null,
          actor,
          details: {
            ...(cleanStack ? { stack: cleanStack } : {}),
            ...(entry.repeat && entry.repeat > 1 ? { repeat: entry.repeat } : {}),
          },
        };
      }),
    );
  }

  /**
   * Record an outside API call that failed upstream (the Worker sends it; calls this database
   * refused are logged where they are refused).
   */
  async recordApiFailure(
    auth: AuthContext,
    input: { apiId: string | null; method: string; url: string; status: number | null; message: string; body?: string },
  ): Promise<void> {
    this.deps.assertOrg(auth);
    this.deps.logs.append([
      {
        level: input.status !== null && input.status < 500 ? "warn" : "error",
        source: "api",
        message: input.message,
        code: input.status !== null ? String(input.status) : "UPSTREAM_UNAVAILABLE",
        actor: actorFromAuth(auth),
        details: {
          apiId: input.apiId,
          method: input.method,
          url: input.url,
          status: input.status,
          ...(input.body ? { body: input.body.slice(0, MAX_LOG_MESSAGE_LENGTH) } : {}),
        },
      },
    ]);
  }

  /**
   * Log a call someone made that failed (`defineEntryPoints` hook). Internal calls without a caller,
   * calls to a database that does not exist (logging would create it), and the log's own methods
   * are not logged.
   */
  logFailedCall(method: string, args: readonly unknown[], err: unknown): void {
    try {
      const auth = args[0];
      if (!isAuthContext(auth) || UNLOGGED_METHODS.has(method) || !this.deps.getMetaValue("org_id")) return;
      const error = toFlamingoError(err);
      const target = typeof args[1] === "string" ? args[1] : undefined;
      this.deps.logs.append([
        {
          level: error.status >= 500 ? "error" : "warn",
          source: API_METHODS.has(method) ? "api" : "request",
          message: `${method}${target ? ` ${target}` : ""} failed: ${error.message}`,
          code: error.code,
          actor: actorFromAuth(auth),
          details: {
            method,
            status: error.status,
            ...(target ? { target } : {}),
            ...(Object.keys(error.details).length > 0 ? { details: error.details } : {}),
          },
        },
      ]);
    } catch {
      // A log that cannot be written must not change the error the caller gets.
    }
  }

  async emitActivity(
    meta: DatabaseObservabilityMeta,
    auth: AuthContext,
    input: DatabaseActivityInput,
  ): Promise<void> {
    if (auth.roleSimulation) return;
    if (input.throttleKey && input.throttleMs) {
      const now = Date.now();
      const prev = this.lastActivityReportAt.get(input.throttleKey);
      if (prev !== undefined && now - prev < input.throttleMs) {
        return;
      }
      this.lastActivityReportAt.set(input.throttleKey, now);
      if (this.lastActivityReportAt.size > 200) {
        this.lastActivityReportAt.clear();
        this.lastActivityReportAt.set(input.throttleKey, now);
      }
    }
    const actor = actorFromAuth(auth);
    await reportDatabaseActivity(this.deps.env, {
      orgId: meta.orgId,
      databaseId: meta.databaseId,
      databaseName: meta.name,
      kind: input.kind,
      title: input.title,
      body: input.body ?? null,
      href: input.href ?? `/console/databases/${encodeURIComponent(meta.databaseId)}`,
      actor,
      details: input.details,
      recipientUserIds: this.deps.rolesStore.listStakeholderUserIdsSync(auth),
      forceUnreadForUserIds: input.forceUnreadForUserIds,
      dedupeKey: input.dedupeKey ?? null,
      nowIso: input.nowIso,
    });
  }

  async recordExternalAudit(entry: AuditEntryInput): Promise<void> {
    if (!this.deps.hasMetaSync()) return;
    this.deps.audit.recordSync(entry);
  }

  async queryAuditLog(
    auth: AuthContext,
    input?: AuditLogQueryInput,
  ): Promise<AuditLogQueryResponse> {
    const meta = this.deps.assertOrg(auth);
    this.deps.hydrateAuth(auth);
    return this.deps.audit.querySync({ orgId: meta.orgId, databaseId: meta.databaseId }, input);
  }
}
