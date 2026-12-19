import {
  BINDING_NAME_RE,
  BindingScheduleCreateSchema,
  BindingScheduleUpdateSchema,
  FORBIDDEN_SCHEDULE_METHODS,
  FlamingoError,
  MAX_INBOX_BODY_LENGTH,
  MAX_SCHEDULE_RUN_HISTORY,
  MAX_SCHEDULES_PER_DATABASE,
  RESERVED_ENV_NAMES,
  SCHEDULE_METHOD_RE,
  computeNextRunAt,
  describeScheduleExpression,
  parseInput,
  toFlamingoError,
  type AuditActor,
  type AuthContext,
  type BindingSchedule,
  type BindingScheduleCreateInput,
  type BindingScheduleRun,
  type BindingScheduleStatus,
  type BindingScheduleTrigger,
  type BindingScheduleUpdateInput,
  type DatabaseChangeArea,
} from "@flamingo/protocol";
import { databaseCodeRunner } from "../code/service.ts";
import type { Env } from "../env.ts";
import type { AuditLogStore } from "./audit-log.ts";
import type { DatabaseActivityInput } from "./database-observability.ts";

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

const MAX_DUE_SCHEDULES_PER_TICK = 5;
const DEFAULT_RUN_HISTORY_LIMIT = 20;
const MAX_RESULT_PREVIEW_LENGTH = 1_000;
const MAX_ERROR_MESSAGE_LENGTH = 1_000;
const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

type ScheduleRow = {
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
  created_at: string;
  updated_at: string;
};

type ScheduleRunRow = {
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
  scheduleBindingAlarmSync(runAt: number): void;
  emitActivity(
    meta: DatabaseSchedulesMeta,
    auth: AuthContext,
    input: DatabaseActivityInput,
  ): Promise<void>;
  broadcastInvalidation?(areas: readonly DatabaseChangeArea[]): void;
}

function generateSortableId(prefix: "sch" | "srun", nowMs = Date.now()): string {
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

function safeParseArgs(argsJson: string): unknown[] {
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

function rowToSchedule(row: ScheduleRow): BindingSchedule {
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

function rowToRun(row: ScheduleRunRow): BindingScheduleRun {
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

function formatResultPreview(value: unknown): string | null {
  if (value === undefined) return null;
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else {
    try {
      const serialized = JSON.stringify(value);
      text = serialized === undefined ? String(value) : serialized;
    } catch {
      text = String(value);
    }
  }
  if (text.length <= MAX_RESULT_PREVIEW_LENGTH) return text;
  return `${text.slice(0, MAX_RESULT_PREVIEW_LENGTH - 1)}…`;
}

/**
 * Build a minimal, injection-safe ESM runner module that invokes `env[bindingName][method](...args)`
 * inside the Dynamic Worker Loader isolate.
 */
export function buildScheduleRunnerSource(
  bindingName: string,
  method: string,
  args: readonly unknown[],
): string {
  if (!BINDING_NAME_RE.test(bindingName) || RESERVED_ENV_NAMES.has(bindingName)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid binding name '${bindingName}'.`);
  }
  if (!SCHEDULE_METHOD_RE.test(method) || FORBIDDEN_SCHEDULE_METHODS.has(method)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid binding method '${method}'.`);
  }
  const bindingLiteral = JSON.stringify(bindingName);
  const methodLiteral = JSON.stringify(method);
  const argsLiteral = JSON.stringify(args);
  return [
    "export default async function (env) {",
    `  const binding = env[${bindingLiteral}];`,
    "  if (!binding) {",
    `    throw new Error(\`Stored binding \${${bindingLiteral}} is not available in env.\`);`,
    "  }",
    `  const args = ${argsLiteral};`,
    `  return await binding[${methodLiteral}](...args);`,
    "}",
  ].join("\n");
}

function buildScheduleServiceAuth(
  orgId: string,
  schedule: { id: string; name: string },
): AuthContext {
  return {
    orgId,
    principalType: "service",
    uid: `sys_schedule:${schedule.id}`,
    issuer: null,
    member: null,
    dbRoles: ["owner"],
    agent: null,
    session: null,
    claims: {
      name: `Schedule: ${schedule.name}`,
      actorType: "system",
    },
    scopes: ["data:read", "data:write", "code:execute"],
    bindingId: null,
  };
}

/**
 * Scheduled automations (`_binding_schedules` & `_binding_schedule_runs`) sub-store for `DatabaseDO`.
 * Manages owner-only CRUD, alarm multiplexing via `ScheduledTasks`, isolated execution through
 * `databaseCodeRunner`, bounded run history, and failure Inbox notifications.
 */
export class DatabaseSchedulesStore {
  constructor(private readonly deps: DatabaseSchedulesDependencies) {}

  purgeSync(): void {
    this.deps.sql.exec("DELETE FROM _binding_schedule_runs");
    this.deps.sql.exec("DELETE FROM _binding_schedules");
  }

  private getRowSync(scheduleId: string): ScheduleRow | null {
    return (
      this.deps.sql
        .exec<ScheduleRow>("SELECT * FROM _binding_schedules WHERE id = ?", scheduleId)
        .toArray()[0] ?? null
    );
  }

  private syncNextAlarmSync(): void {
    const row = this.deps.sql
      .exec<{ next_at: number | null }>(
        "SELECT MIN(next_run_at) AS next_at FROM _binding_schedules WHERE enabled = 1 AND next_run_at IS NOT NULL",
      )
      .toArray()[0];
    if (row && row.next_at !== null) {
      this.deps.scheduleBindingAlarmSync(Number(row.next_at));
    }
  }

  private assertBindingExistsSync(bindingName: string): void {
    if (!this.deps.hasStoredBindingSync(bindingName)) {
      throw new FlamingoError(
        "NOT_FOUND",
        `Stored binding '${bindingName}' does not exist in this database.`,
        {
          details: { bindingName },
          hint: "Create the binding in flamingo:bindings before scheduling it.",
        },
      );
    }
  }

  async listSchedules(auth: AuthContext): Promise<BindingSchedule[]> {
    this.deps.assertOrg(auth);
    this.deps.assertOwner(auth, "list scheduled bindings");
    return this.deps.sql
      .exec<ScheduleRow>("SELECT * FROM _binding_schedules ORDER BY created_at DESC, id DESC")
      .toArray()
      .map(rowToSchedule);
  }

  async createSchedule(
    auth: AuthContext,
    rawInput: BindingScheduleCreateInput,
  ): Promise<BindingSchedule> {
    this.deps.assertOrg(auth);
    const hydrated = this.deps.assertOwner(auth, "create scheduled bindings");
    const input = parseInput(BindingScheduleCreateSchema, rawInput, "schedule");
    this.assertBindingExistsSync(input.bindingName);

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const id = generateSortableId("sch", nowMs);
    const nextRunAt = input.enabled ? computeNextRunAt(input.schedule, nowMs) : null;

    const created = this.deps.transactionSync(() => {
      const countRow = this.deps.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM _binding_schedules")
        .toArray()[0];
      if (Number(countRow?.cnt ?? 0) >= MAX_SCHEDULES_PER_DATABASE) {
        throw new FlamingoError(
          "QUOTA_EXCEEDED",
          `A database can have at most ${MAX_SCHEDULES_PER_DATABASE} scheduled automations.`,
          {
            details: { maxSchedules: MAX_SCHEDULES_PER_DATABASE },
            hint: "Delete an unused schedule before creating a new one.",
          },
        );
      }

      this.deps.sql.exec(
        `INSERT INTO _binding_schedules
          (id, name, binding_name, method, args_json, schedule_expr, enabled, next_run_at, last_run_at, last_status, last_duration_ms, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
        id,
        input.name,
        input.bindingName,
        input.method,
        JSON.stringify(input.args),
        input.schedule,
        input.enabled ? 1 : 0,
        nextRunAt,
        nowIso,
        nowIso,
      );

      if (nextRunAt !== null) {
        this.deps.scheduleBindingAlarmSync(nextRunAt);
      }

      this.deps.audit.recordSync({
        action: "bindings.install",
        resourceType: "binding",
        resourceId: id,
        resourceName: input.name,
        actor: this.deps.actorFromAuth(hydrated),
        details: {
          scheduleOperation: "create",
          scheduleId: id,
          bindingName: input.bindingName,
          method: input.method,
          schedule: input.schedule,
          enabled: input.enabled,
        },
        nowIso,
      });

      return this.getRowSync(id)!;
    });

    this.deps.broadcastInvalidation?.(["schedules", "audit"]);
    return rowToSchedule(created);
  }

  async updateSchedule(
    auth: AuthContext,
    scheduleId: string,
    rawPatch: BindingScheduleUpdateInput,
  ): Promise<BindingSchedule> {
    this.deps.assertOrg(auth);
    const hydrated = this.deps.assertOwner(auth, "update scheduled bindings");
    const patch = parseInput(BindingScheduleUpdateSchema, rawPatch, "schedule update");

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const updated = this.deps.transactionSync(() => {
      const existing = this.getRowSync(scheduleId);
      if (!existing) {
        throw new FlamingoError("NOT_FOUND", `Schedule '${scheduleId}' was not found.`, {
          details: { scheduleId },
        });
      }

      const nextName = patch.name ?? existing.name;
      const nextBindingName = patch.bindingName ?? existing.binding_name;
      const nextMethod = patch.method ?? existing.method;
      const nextArgsJson =
        patch.args !== undefined ? JSON.stringify(patch.args) : existing.args_json;
      const nextSchedule = patch.schedule ?? existing.schedule_expr;
      const nextEnabled = patch.enabled !== undefined ? patch.enabled : Boolean(existing.enabled);

      if (patch.bindingName !== undefined || (patch.enabled === true && !existing.enabled)) {
        this.assertBindingExistsSync(nextBindingName);
      }

      let nextRunAt: number | null;
      if (!nextEnabled) {
        nextRunAt = null;
      } else if (
        patch.schedule !== undefined ||
        !existing.enabled ||
        existing.next_run_at === null
      ) {
        nextRunAt = computeNextRunAt(nextSchedule, nowMs);
      } else {
        nextRunAt = Number(existing.next_run_at);
      }

      this.deps.sql.exec(
        `UPDATE _binding_schedules
         SET name = ?,
             binding_name = ?,
             method = ?,
             args_json = ?,
             schedule_expr = ?,
             enabled = ?,
             next_run_at = ?,
             updated_at = ?
         WHERE id = ?`,
        nextName,
        nextBindingName,
        nextMethod,
        nextArgsJson,
        nextSchedule,
        nextEnabled ? 1 : 0,
        nextRunAt,
        nowIso,
        scheduleId,
      );

      this.syncNextAlarmSync();

      this.deps.audit.recordSync({
        action: "bindings.install",
        resourceType: "binding",
        resourceId: scheduleId,
        resourceName: nextName,
        actor: this.deps.actorFromAuth(hydrated),
        details: {
          scheduleOperation: "update",
          scheduleId,
          bindingName: nextBindingName,
          method: nextMethod,
          schedule: nextSchedule,
          enabled: nextEnabled,
        },
        nowIso,
      });

      return this.getRowSync(scheduleId)!;
    });

    this.deps.broadcastInvalidation?.(["schedules", "audit"]);
    return rowToSchedule(updated);
  }

  async deleteSchedule(
    auth: AuthContext,
    scheduleId: string,
  ): Promise<{ deleted: true; id: string }> {
    this.deps.assertOrg(auth);
    const hydrated = this.deps.assertOwner(auth, "delete scheduled bindings");
    const nowIso = new Date().toISOString();

    this.deps.transactionSync(() => {
      const existing = this.getRowSync(scheduleId);
      if (!existing) {
        throw new FlamingoError("NOT_FOUND", `Schedule '${scheduleId}' was not found.`, {
          details: { scheduleId },
        });
      }

      this.deps.sql.exec("DELETE FROM _binding_schedule_runs WHERE schedule_id = ?", scheduleId);
      this.deps.sql.exec("DELETE FROM _binding_schedules WHERE id = ?", scheduleId);
      this.syncNextAlarmSync();

      this.deps.audit.recordSync({
        action: "bindings.remove",
        resourceType: "binding",
        resourceId: scheduleId,
        resourceName: existing.name,
        actor: this.deps.actorFromAuth(hydrated),
        details: {
          scheduleOperation: "delete",
          scheduleId,
          bindingName: existing.binding_name,
          method: existing.method,
        },
        nowIso,
      });
    });

    this.deps.broadcastInvalidation?.(["schedules", "audit"]);
    return { deleted: true, id: scheduleId };
  }

  async listScheduleRuns(
    auth: AuthContext,
    scheduleId: string,
    limit = DEFAULT_RUN_HISTORY_LIMIT,
  ): Promise<BindingScheduleRun[]> {
    this.deps.assertOrg(auth);
    this.deps.assertOwner(auth, "inspect scheduled binding runs");
    const existing = this.getRowSync(scheduleId);
    if (!existing) {
      throw new FlamingoError("NOT_FOUND", `Schedule '${scheduleId}' was not found.`, {
        details: { scheduleId },
      });
    }
    const clampedLimit = Math.max(
      1,
      Math.min(MAX_SCHEDULE_RUN_HISTORY, Math.floor(Number(limit) || DEFAULT_RUN_HISTORY_LIMIT)),
    );
    return this.deps.sql
      .exec<ScheduleRunRow>(
        `SELECT * FROM _binding_schedule_runs
         WHERE schedule_id = ?
         ORDER BY started_at DESC, id DESC
         LIMIT ?`,
        scheduleId,
        clampedLimit,
      )
      .toArray()
      .map(rowToRun);
  }

  async runScheduleNow(
    auth: AuthContext,
    scheduleId: string,
  ): Promise<{ schedule: BindingSchedule; run: BindingScheduleRun }> {
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.deps.assertOwner(auth, "run scheduled bindings");
    const row = this.getRowSync(scheduleId);
    if (!row) {
      throw new FlamingoError("NOT_FOUND", `Schedule '${scheduleId}' was not found.`, {
        details: { scheduleId },
      });
    }
    return this.executeSchedule(meta, row, "manual", hydrated.uid);
  }

  async runDueSchedules(nowMs = Date.now()): Promise<{ executed: number }> {
    const meta = this.deps.getMetaSync();
    if (!meta) return { executed: 0 };

    // Claim due schedules and advance next_run_at BEFORE execution so a crash/timeout
    // can never trigger an infinite hot retry loop.
    const dueRows = this.deps.transactionSync(() => {
      const rows = this.deps.sql
        .exec<ScheduleRow>(
          `SELECT * FROM _binding_schedules
           WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
           ORDER BY next_run_at ASC, id ASC
           LIMIT ?`,
          nowMs,
          MAX_DUE_SCHEDULES_PER_TICK,
        )
        .toArray();

      for (const row of rows) {
        let nextRunAt: number | null;
        try {
          nextRunAt = computeNextRunAt(row.schedule_expr, nowMs);
        } catch {
          nextRunAt = null;
        }
        this.deps.sql.exec(
          "UPDATE _binding_schedules SET next_run_at = ? WHERE id = ?",
          nextRunAt,
          row.id,
        );
      }

      return rows;
    });

    try {
      for (const row of dueRows) {
        await this.executeSchedule(meta, row, "alarm", null);
      }
    } finally {
      this.syncNextAlarmSync();
    }

    return { executed: dueRows.length };
  }

  private async executeSchedule(
    meta: DatabaseSchedulesMeta,
    row: ScheduleRow,
    trigger: BindingScheduleTrigger,
    triggeredByUid: string | null,
  ): Promise<{ schedule: BindingSchedule; run: BindingScheduleRun }> {
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const serviceAuth = buildScheduleServiceAuth(meta.orgId, { id: row.id, name: row.name });

    let status: BindingScheduleStatus = "ok";
    let resultPreview: string | null = null;
    let errorMessage: string | null = null;

    try {
      const args = safeParseArgs(row.args_json);
      const runnerSource = buildScheduleRunnerSource(row.binding_name, row.method, args);
      const runner = databaseCodeRunner(this.deps.env, this.deps.env.PUBLIC_ORIGIN, {
        orgId: meta.orgId,
        databaseId: meta.databaseId,
      });
      const outcome = await runner.execute(serviceAuth, runnerSource);
      resultPreview = formatResultPreview(outcome.result);
    } catch (err) {
      status = "error";
      const flamingoErr = toFlamingoError(err);
      errorMessage = (flamingoErr.message || "Scheduled binding execution failed.").slice(
        0,
        MAX_ERROR_MESSAGE_LENGTH,
      );
    }

    const finishedAtMs = Date.now();
    const finishedAt = new Date(finishedAtMs).toISOString();
    const durationMs = Math.max(0, finishedAtMs - startedAtMs);
    const runId = generateSortableId("srun", finishedAtMs);

    const run: BindingScheduleRun = {
      id: runId,
      scheduleId: row.id,
      trigger,
      status,
      startedAt,
      finishedAt,
      durationMs,
      resultPreview,
      errorMessage,
    };

    const updatedRow = this.deps.transactionSync(() => {
      const current = this.getRowSync(row.id);
      if (!current) return null;

      this.deps.sql.exec(
        `INSERT INTO _binding_schedule_runs
          (id, schedule_id, trigger, status, started_at, finished_at, duration_ms, result_preview, error_message)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        run.id,
        run.scheduleId,
        run.trigger,
        run.status,
        run.startedAt,
        run.finishedAt,
        run.durationMs,
        run.resultPreview,
        run.errorMessage,
      );

      this.deps.sql.exec(
        `DELETE FROM _binding_schedule_runs
         WHERE schedule_id = ?
           AND id NOT IN (
             SELECT id FROM _binding_schedule_runs
             WHERE schedule_id = ?
             ORDER BY started_at DESC, id DESC
             LIMIT ?
           )`,
        row.id,
        row.id,
        MAX_SCHEDULE_RUN_HISTORY,
      );

      this.deps.sql.exec(
        `UPDATE _binding_schedules
         SET last_run_at = ?,
             last_status = ?,
             last_duration_ms = ?,
             last_error = ?,
             updated_at = ?
         WHERE id = ?`,
        finishedAt,
        status,
        durationMs,
        errorMessage,
        finishedAt,
        row.id,
      );

      return this.getRowSync(row.id);
    });

    this.deps.broadcastInvalidation?.(["schedules", "audit"]);

    if (status === "error") {
      try {
        const bodyText = `env.${row.binding_name}.${row.method}() failed: ${errorMessage ?? "Unknown error"}`.slice(
          0,
          MAX_INBOX_BODY_LENGTH,
        );
        await this.deps.emitActivity(meta, serviceAuth, {
          kind: "notification",
          title: `Scheduled job "${row.name}" failed`,
          body: bodyText,
          href: `/databases/${encodeURIComponent(meta.databaseId)}/bindings`,
          details: {
            scheduleId: row.id,
            bindingName: row.binding_name,
            method: row.method,
            trigger,
          },
          ...(triggeredByUid ? { forceUnreadForUserIds: [triggeredByUid] } : {}),
          nowIso: finishedAt,
        });
      } catch {
        // Notification fanout failure must not mask the recorded schedule run.
      }
    }

    const finalSchedule = updatedRow
      ? rowToSchedule(updatedRow)
      : rowToSchedule({
          ...row,
          last_run_at: finishedAt,
          last_status: status,
          last_duration_ms: durationMs,
          last_error: errorMessage,
          updated_at: finishedAt,
        });

    return { schedule: finalSchedule, run };
  }
}
