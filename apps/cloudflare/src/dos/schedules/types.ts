import {
  describeScheduleExpression,
  type AuditActor,
  type AuthContext,
  type BindingSchedule,
  type BindingScheduleRun,
  type BindingScheduleStatus,
  type BindingScheduleTrigger,
  type SiteChangeArea,
} from "@flamingo/protocol";
import type { StoredBinding } from "@flamingo/core";
import type { Env } from "../../env.ts";
import type { AuditLogStore } from "../audit-log.ts";
import type { DatabaseActivityInput } from "../database-observability.ts";

export const SCHEDULE_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _binding_schedules (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    binding_name TEXT NOT NULL,
    method TEXT NOT NULL,
    args_json TEXT NOT NULL,
    schedule_expr TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    next_run_at INTEGER,
    last_run_at TEXT,
    last_status TEXT,
    last_duration_ms INTEGER,
    last_error TEXT,
    created_by TEXT,
    created_by_org_admin INTEGER NOT NULL DEFAULT 0,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    -- Whether Git declares it: then it goes when Git no longer does.
    from_git INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_binding_schedules_due
    ON _binding_schedules (enabled, next_run_at);

  CREATE TABLE IF NOT EXISTS _binding_schedule_runs (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    result_preview TEXT,
    error_message TEXT,
    FOREIGN KEY (schedule_id) REFERENCES _binding_schedules(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_binding_schedule_runs_schedule_started
    ON _binding_schedule_runs (schedule_id, started_at DESC, id DESC);
`;

export const SCHEDULE_COLUMN_MIGRATIONS: ReadonlyArray<readonly [string, string, string]> = [
  ["_binding_schedules", "created_by", "TEXT"],
  ["_binding_schedules", "created_by_org_admin", "INTEGER NOT NULL DEFAULT 0"],
  ["_binding_schedules", "consecutive_failures", "INTEGER NOT NULL DEFAULT 0"],
  ["_binding_schedules", "from_git", "INTEGER NOT NULL DEFAULT 0"],
];

export const MAX_DUE_SCHEDULES_PER_TICK = 5;
export const MAX_CONSECUTIVE_FAILURES = 5;
export const DEFAULT_RUN_HISTORY_LIMIT = 20;
export const MAX_RESULT_PREVIEW_LENGTH = 1_000;
export const MAX_ERROR_MESSAGE_LENGTH = 1_000;
const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const PAUSED_REVOKED_OWNER_ERROR = "Paused: creator is no longer a database owner";

export type ScheduleRow = {
  id: string;
  name: string;
  binding_name: string;
  method: string;
  args_json: string;
  schedule_expr: string;
  enabled: number;
  next_run_at: number | null;
  last_run_at: string | null;
  last_status: string | null;
  last_duration_ms: number | null;
  last_error: string | null;
  created_by: string | null;
  created_by_org_admin: number;
  consecutive_failures: number;
  from_git: number;
  created_at: string;
  updated_at: string;
};

export type ScheduleRunRow = {
  id: string;
  schedule_id: string;
  trigger: string;
  status: string;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  result_preview: string | null;
  error_message: string | null;
};

export interface DatabaseSchedulesMeta {
  orgId: string;
  databaseId: string;
  name: string;
}

export interface CreatorMembership {
  active: boolean;
  isOrgAdmin: boolean;
  teams: string[];
  siteGrants: string[];
}

export interface DatabaseSchedulesDependencies {
  /** Durable Object SQLite & transaction primitives only (never full ctx or DatabaseDO). */
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  /** Worker environment for executing stored bindings in Dynamic Worker Loader isolates. */
  env: Env;
  /** Audit log sub-store. */
  audit: Pick<AuditLogStore, "recordSync">;
  /** Narrow DatabaseDO metadata, auth, binding lookup, alarm, and inbox activity callbacks. */
  getMetaSync(): DatabaseSchedulesMeta | null;
  assertOrg(auth: AuthContext): DatabaseSchedulesMeta;
  assertOwner(auth: AuthContext, action: string): AuthContext;
  actorFromAuth(auth: AuthContext): AuditActor;
  hasStoredBindingSync(bindingName: string): boolean;
  listCodeBindings(auth: AuthContext): Promise<StoredBinding[]>;
  scheduleBindingAlarmSync(runAt: number): void;
  emitActivity(
    meta: DatabaseSchedulesMeta,
    auth: AuthContext,
    input: DatabaseActivityInput,
  ): Promise<void>;
  broadcastInvalidation?(areas: readonly SiteChangeArea[]): void;
  resolveCreatorMembership?(orgId: string, uid: string): Promise<CreatorMembership>;
}

export interface ScheduleStoreContext {
  readonly deps: DatabaseSchedulesDependencies;
  ensureColumnsSync(): void;
}

export function generateSortableId(prefix: "sch" | "srun", nowMs = Date.now()): string {
  let value = Math.max(0, Math.floor(nowMs));
  const timeChars = new Array<string>(10);
  for (let i = 9; i >= 0; i--) {
    timeChars[i] = CROCKFORD_BASE32[value % 32]!;
    value = Math.floor(value / 32);
  }
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let rand = "";
  for (let i = 0; i < bytes.length; i++) {
    rand += CROCKFORD_BASE32[bytes[i]! & 31]!;
  }
  return `${prefix}_${timeChars.join("")}${rand}`;
}

export function safeParseArgs(argsJson: string): unknown[] {
  try {
    const parsed = JSON.parse(argsJson) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function safeScheduleLabel(expr: string): string {
  try {
    return describeScheduleExpression(expr);
  } catch {
    return expr;
  }
}

export function rowToSchedule(row: ScheduleRow): BindingSchedule {
  return {
    id: row.id,
    name: row.name,
    bindingName: row.binding_name,
    method: row.method,
    args: safeParseArgs(row.args_json),
    schedule: row.schedule_expr,
    scheduleLabel: safeScheduleLabel(row.schedule_expr),
    enabled: Boolean(row.enabled),
    nextRunAt: row.next_run_at !== null ? new Date(Number(row.next_run_at)).toISOString() : null,
    lastRunAt: row.last_run_at,
    lastStatus:
      row.last_status === "ok" || row.last_status === "error"
        ? (row.last_status as BindingScheduleStatus)
        : null,
    lastDurationMs: row.last_duration_ms !== null ? Number(row.last_duration_ms) : null,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function rowToRun(row: ScheduleRunRow): BindingScheduleRun {
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    trigger: (row.trigger === "manual" ? "manual" : "alarm") as BindingScheduleTrigger,
    status: (row.status === "error" ? "error" : "ok") as BindingScheduleStatus,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: Number(row.duration_ms),
    resultPreview: row.result_preview,
    errorMessage: row.error_message,
  };
}
