import {
  BINDING_NAME_RE,
  BindingScheduleCreateSchema,
  BindingScheduleUpdateSchema,
  FORBIDDEN_SCHEDULE_METHODS,
  FlamingoError,
  MAX_INBOX_BODY_LENGTH,
  MAX_SCHEDULE_RUN_HISTORY,
  MAX_SCHEDULES_PER_DATABASE,
  ORG_MEMBERS_PRINCIPAL_ID,
  RESERVED_ENV_NAMES,
  SCHEDULE_METHOD_RE,
  computeNextRunAt,
  describeScheduleExpression,
  doNames,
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
import { bindingModule, type StoredBinding } from "@flamingo/core";
import { currentMember } from "../auth.ts";
import { databaseCodeRunner, databaseCodeRuntime } from "../code/service.ts";
import type { Env } from "../env.ts";
import type { AuditLogStore } from "./audit-log.ts";
import type { DatabaseActivityInput } from "./database-observability.ts";
import { addMissingColumns } from "./sql-schema.ts";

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
];

const MAX_DUE_SCHEDULES_PER_TICK = 5;
const MAX_CONSECUTIVE_FAILURES = 5;
const DEFAULT_RUN_HISTORY_LIMIT = 20;
const MAX_RESULT_PREVIEW_LENGTH = 1_000;
const MAX_ERROR_MESSAGE_LENGTH = 1_000;
const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const DISALLOWED_SCHEDULE_METHODS: ReadonlySet<string> = new Set(["then", "fetch"]);
const PAUSED_REVOKED_OWNER_ERROR = "Paused: creator is no longer a database owner";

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
  created_by: string | null;
  created_by_org_admin: number;
  consecutive_failures: number;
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

export interface CreatorMembership {
  active: boolean;
  isOrgAdmin: boolean;
  teams: string[];
  dbGrants: string[];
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
  resolveCreatorMembership?(orgId: string, uid: string): Promise<CreatorMembership>;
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
  if (!SCHEDULE_METHOD_RE.test(method) || FORBIDDEN_SCHEDULE_METHODS.has(method) || DISALLOWED_SCHEDULE_METHODS.has(method)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid binding method '${method}'.`);
  }
  const bindingLiteral = JSON.stringify(bindingName);
  const methodLiteral = JSON.stringify(method);
  const argsJson = JSON.stringify(args);
  return [
    "export default async function (env) {",
    `  const binding = env[${bindingLiteral}];`,
    "  if (!binding) {",
    `    throw new Error(\`Stored binding \${${bindingLiteral}} is not available in env.\`);`,
    "  }",
    `  const args = JSON.parse(${JSON.stringify(argsJson)});`,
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
  private columnsEnsured = false;

  constructor(private readonly deps: DatabaseSchedulesDependencies) {}

  private ensureColumnsSync(): void {
    if (this.columnsEnsured) return;
    addMissingColumns(this.deps.sql, SCHEDULE_COLUMN_MIGRATIONS);
    this.columnsEnsured = true;
  }

  purgeSync(): void {
    this.ensureColumnsSync();
    this.deps.sql.exec("DELETE FROM _binding_schedule_runs");
    this.deps.sql.exec("DELETE FROM _binding_schedules");
  }

  private getRowSync(scheduleId: string): ScheduleRow | null {
    this.ensureColumnsSync();
    return (
      this.deps.sql
        .exec<ScheduleRow>("SELECT * FROM _binding_schedules WHERE id = ?", scheduleId)
        .toArray()[0] ?? null
    );
  }

  private syncNextAlarmSync(): void {
    this.ensureColumnsSync();
    const row = this.deps.sql
      .exec<{ next_at: number | null }>(
        "SELECT MIN(next_run_at) AS next_at FROM _binding_schedules WHERE enabled = 1 AND next_run_at IS NOT NULL",
      )
      .toArray()[0];
    if (row && row.next_at !== null) {
      this.deps.scheduleBindingAlarmSync(Number(row.next_at));
    }
  }

  private async resolveCreatorMembership(orgId: string, uid: string): Promise<CreatorMembership> {
    if (this.deps.resolveCreatorMembership) {
      return this.deps.resolveCreatorMembership(orgId, uid);
    }
    const member = await currentMember(this.deps.env, orgId, uid);
    if (!member || member.isGuest || member.roles.includes("guest")) {
      return { active: false, isOrgAdmin: false, teams: [], dbGrants: [] };
    }
    return {
      active: true,
      isOrgAdmin: member.roles.includes("admin"),
      teams: (member.teams ?? []).map((team) => team.id),
      dbGrants: [...(member.dbGrants ?? [])],
    };
  }

  private isStillDirectOrInheritedOwnerSync(
    principalId: string,
    teamIds: readonly string[] = [],
  ): boolean {
    const idsJson = JSON.stringify([principalId, ...teamIds, ORG_MEMBERS_PRINCIPAL_ID]);
    const directRows = this.deps.sql
      .exec<{ roles_json: string }>(
        "SELECT r.roles_json FROM json_each(?) AS ids JOIN _db_roles r ON r.principal_id = ids.value",
        idsJson,
      )
      .toArray();
    const inheritedRows = this.deps.sql
      .exec<{ roles_json: string }>(
        "SELECT r.roles_json FROM json_each(?) AS ids JOIN _db_inherited_roles r ON r.principal_id = ids.value",
        idsJson,
      )
      .toArray();
    for (const row of [...directRows, ...inheritedRows]) {
      try {
        const parsed = JSON.parse(row.roles_json) as unknown;
        if (Array.isArray(parsed) && parsed.some((role) => role === "owner" || role === "admin")) {
          return true;
        }
      } catch {
        // Ignore malformed role JSON rows.
      }
    }
    return false;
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

  private async assertBindingMethodExists(
    meta: DatabaseSchedulesMeta,
    auth: AuthContext,
    bindingName: string,
    method: string,
  ): Promise<void> {
    this.assertBindingExistsSync(bindingName);

    if (DISALLOWED_SCHEDULE_METHODS.has(method)) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Method '${method}' cannot be scheduled on binding '${bindingName}'.`,
        {
          details: { bindingName, method },
          hint: "Choose an exported domain method on the binding class (not 'then' or 'fetch').",
        },
      );
    }

    const dbStub = this.deps.env.DATABASE_DO.getByName(doNames.database(meta.orgId, meta.databaseId));
    const rawBindings = await dbStub.listCodeBindings(auth);
    let storedBindings: StoredBinding[];
    try {
      storedBindings = structuredClone(rawBindings) as StoredBinding[];
    } finally {
      (rawBindings as Partial<Disposable> | null)?.[Symbol.dispose]?.();
    }

    const stored = storedBindings.find((entry) => entry.name === bindingName);
    if (!stored) {
      throw new FlamingoError(
        "NOT_FOUND",
        `Stored binding '${bindingName}' does not exist in this database.`,
        {
          details: { bindingName },
          hint: "Create the binding in flamingo:bindings before scheduling it.",
        },
      );
    }

    const runtime = databaseCodeRuntime(this.deps.env, {
      orgId: meta.orgId,
      databaseId: meta.databaseId,
    });
    const inspected = await runtime.inspect(await bindingModule(stored.definition.source));
    if ("thrown" in inspected) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Binding '${bindingName}' does not load: ${inspected.thrown.name}: ${inspected.thrown.message}`,
        {
          details: { bindingName, method },
          hint: "Fix the binding module before scheduling it.",
        },
      );
    }

    const schedulableMethods = inspected.methods.filter((name) => !DISALLOWED_SCHEDULE_METHODS.has(name));
    if (!schedulableMethods.includes(method)) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Binding '${bindingName}' does not export a schedulable method named '${method}'.`,
        {
          details: { bindingName, method, availableMethods: schedulableMethods },
          hint:
            schedulableMethods.length > 0
              ? `Available methods on ${bindingName}: ${schedulableMethods.join(", ")}.`
              : `Binding '${bindingName}' has no schedulable exported methods.`,
        },
      );
    }
  }

  async listSchedules(auth: AuthContext): Promise<BindingSchedule[]> {
    this.deps.assertOrg(auth);
    this.deps.assertOwner(auth, "list scheduled bindings");
    this.ensureColumnsSync();
    return this.deps.sql
      .exec<ScheduleRow>("SELECT * FROM _binding_schedules ORDER BY created_at DESC, id DESC")
      .toArray()
      .map(rowToSchedule);
  }

  async createSchedule(
    auth: AuthContext,
    rawInput: BindingScheduleCreateInput,
  ): Promise<BindingSchedule> {
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.deps.assertOwner(auth, "create scheduled bindings");
    const input = parseInput(BindingScheduleCreateSchema, rawInput, "schedule");
    this.ensureColumnsSync();
    await this.assertBindingMethodExists(meta, hydrated, input.bindingName, input.method);

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const id = generateSortableId("sch", nowMs);
    const nextRunAt = input.enabled ? computeNextRunAt(input.schedule, nowMs) : null;
    const actor = this.deps.actorFromAuth(hydrated);
    const createdBy = actor.id;
    const createdByOrgAdmin = hydrated.member?.roles.includes("admin") ? 1 : 0;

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
          (id, name, binding_name, method, args_json, schedule_expr, enabled, next_run_at, last_run_at, last_status, last_duration_ms, last_error, created_by, created_by_org_admin, consecutive_failures, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, 0, ?, ?)`,
        id,
        input.name,
        input.bindingName,
        input.method,
        JSON.stringify(input.args),
        input.schedule,
        input.enabled ? 1 : 0,
        nextRunAt,
        createdBy,
        createdByOrgAdmin,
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
        actor,
        details: {
          scheduleOperation: "create",
          scheduleId: id,
          bindingName: input.bindingName,
          method: input.method,
          schedule: input.schedule,
          enabled: input.enabled,
          createdBy,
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
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.deps.assertOwner(auth, "update scheduled bindings");
    const patch = parseInput(BindingScheduleUpdateSchema, rawPatch, "schedule update");
    this.ensureColumnsSync();

    const preExisting = this.getRowSync(scheduleId);
    if (!preExisting) {
      throw new FlamingoError("NOT_FOUND", `Schedule '${scheduleId}' was not found.`, {
        details: { scheduleId },
      });
    }

    const candidateBindingName = patch.bindingName ?? preExisting.binding_name;
    const candidateMethod = patch.method ?? preExisting.method;
    if (
      patch.bindingName !== undefined ||
      patch.method !== undefined ||
      (patch.enabled === true && !preExisting.enabled)
    ) {
      await this.assertBindingMethodExists(meta, hydrated, candidateBindingName, candidateMethod);
    }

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
      const reEnabling = patch.enabled === true && !existing.enabled;
      const nextConsecutiveFailures = reEnabling ? 0 : Number(existing.consecutive_failures ?? 0);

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
             consecutive_failures = ?,
             updated_at = ?
         WHERE id = ?`,
        nextName,
        nextBindingName,
        nextMethod,
        nextArgsJson,
        nextSchedule,
        nextEnabled ? 1 : 0,
        nextRunAt,
        nextConsecutiveFailures,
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
          ...(existing.created_by ? { createdBy: existing.created_by } : {}),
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
    this.ensureColumnsSync();
    const nowIso = new Date(nowMs).toISOString();

    // Claim due schedules and advance next_run_at BEFORE execution so a crash/timeout
    // can never trigger an infinite hot retry loop.
    let pausedForBadExpr = false;
    const runnableRows = this.deps.transactionSync(() => {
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

      const runnable: ScheduleRow[] = [];
      for (const row of rows) {
        let nextRunAt: number;
        try {
          nextRunAt = computeNextRunAt(row.schedule_expr, nowMs);
        } catch (err) {
          pausedForBadExpr = true;
          const reason = err instanceof Error ? err.message : "Invalid schedule expression.";
          this.deps.sql.exec(
            `UPDATE _binding_schedules
             SET enabled = 0,
                 next_run_at = NULL,
                 last_error = ?,
                 updated_at = ?
             WHERE id = ?`,
            `Paused: could not compute next run time (${reason})`.slice(0, MAX_ERROR_MESSAGE_LENGTH),
            nowIso,
            row.id,
          );
          continue;
        }
        this.deps.sql.exec(
          "UPDATE _binding_schedules SET next_run_at = ? WHERE id = ?",
          nextRunAt,
          row.id,
        );
        runnable.push(row);
      }

      return runnable;
    });

    if (pausedForBadExpr) {
      this.deps.broadcastInvalidation?.(["schedules", "audit"]);
    }

    try {
      for (const row of runnableRows) {
        await this.executeSchedule(meta, row, "alarm", null);
      }
    } finally {
      this.syncNextAlarmSync();
    }

    return { executed: runnableRows.length };
  }

  private recordRunSync(
    row: ScheduleRow,
    run: BindingScheduleRun,
    options: { pauseSchedule: boolean; consecutiveFailures?: number },
  ): ScheduleRow | null {
    return this.deps.transactionSync(() => {
      const current = this.getRowSync(row.id);
      if (!current) return null;

      const nextConsecutiveFailures =
        options.consecutiveFailures !== undefined
          ? options.consecutiveFailures
          : run.status === "ok"
            ? 0
            : Number(current.consecutive_failures ?? 0) + 1;
      const shouldPause =
        options.pauseSchedule ||
        (run.status === "error" && nextConsecutiveFailures >= MAX_CONSECUTIVE_FAILURES);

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

      if (shouldPause) {
        this.deps.sql.exec(
          `UPDATE _binding_schedules
           SET enabled = 0,
               next_run_at = NULL,
               consecutive_failures = ?,
               last_run_at = ?,
               last_status = ?,
               last_duration_ms = ?,
               last_error = ?,
               updated_at = ?
           WHERE id = ?`,
          nextConsecutiveFailures,
          run.finishedAt,
          run.status,
          run.durationMs,
          run.errorMessage,
          run.finishedAt,
          row.id,
        );
      } else {
        this.deps.sql.exec(
          `UPDATE _binding_schedules
           SET consecutive_failures = ?,
               last_run_at = ?,
               last_status = ?,
               last_duration_ms = ?,
               last_error = ?,
               updated_at = ?
           WHERE id = ?`,
          nextConsecutiveFailures,
          run.finishedAt,
          run.status,
          run.durationMs,
          run.errorMessage,
          run.finishedAt,
          row.id,
        );
      }

      return this.getRowSync(row.id);
    });
  }

  private async notifyScheduleIssue(
    meta: DatabaseSchedulesMeta,
    serviceAuth: AuthContext,
    row: ScheduleRow,
    trigger: BindingScheduleTrigger,
    title: string,
    bodyText: string,
    triggeredByUid: string | null,
    nowIso: string,
  ): Promise<void> {
    try {
      await this.deps.emitActivity(meta, serviceAuth, {
        kind: "notification",
        title,
        body: bodyText.slice(0, MAX_INBOX_BODY_LENGTH),
        href: `/databases/${encodeURIComponent(meta.databaseId)}/bindings`,
        details: {
          scheduleId: row.id,
          bindingName: row.binding_name,
          method: row.method,
          trigger,
        },
        ...(triggeredByUid ? { forceUnreadForUserIds: [triggeredByUid] } : {}),
        nowIso,
      });
    } catch {
      // Notification fanout failure must not mask the recorded schedule run.
    }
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

    let membershipError: unknown = null;
    if (trigger === "alarm" && row.created_by && row.created_by.startsWith("usr_")) {
      let membership: CreatorMembership | null = null;
      try {
        membership = await this.resolveCreatorMembership(meta.orgId, row.created_by);
      } catch (err) {
        membershipError = err;
      }

      if (
        membership &&
        !(
          membership.active &&
          (membership.dbGrants.includes("*") || membership.dbGrants.includes(meta.databaseId)) &&
          (membership.isOrgAdmin ||
            this.isStillDirectOrInheritedOwnerSync(row.created_by, membership.teams))
        )
      ) {
        const run: BindingScheduleRun = {
          id: generateSortableId("srun", startedAtMs),
          scheduleId: row.id,
          trigger,
          status: "error",
          startedAt,
          finishedAt: startedAt,
          durationMs: 0,
          resultPreview: null,
          errorMessage: PAUSED_REVOKED_OWNER_ERROR,
        };
        const updatedRow = this.recordRunSync(row, run, { pauseSchedule: true });
        this.deps.broadcastInvalidation?.(["schedules", "audit"]);
        await this.notifyScheduleIssue(
          meta,
          serviceAuth,
          row,
          trigger,
          `Scheduled job "${row.name}" paused`,
          PAUSED_REVOKED_OWNER_ERROR,
          null,
          startedAt,
        );
        const finalSchedule = updatedRow
          ? rowToSchedule(updatedRow)
          : rowToSchedule({
              ...row,
              enabled: 0,
              next_run_at: null,
              last_run_at: startedAt,
              last_status: "error",
              last_duration_ms: 0,
              last_error: PAUSED_REVOKED_OWNER_ERROR,
              updated_at: startedAt,
            });
        return { schedule: finalSchedule, run };
      }
    }

    let status: BindingScheduleStatus = "ok";
    let resultPreview: string | null = null;
    let errorMessage: string | null = null;

    try {
      if (membershipError !== null) {
        throw membershipError;
      }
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

    const updatedRow = this.recordRunSync(row, run, { pauseSchedule: false });
    const autoPaused =
      status === "error" &&
      updatedRow !== null &&
      !updatedRow.enabled &&
      Number(updatedRow.consecutive_failures ?? 0) >= MAX_CONSECUTIVE_FAILURES;

    this.deps.broadcastInvalidation?.(["schedules", "audit"]);

    if (status === "error") {
      const title = autoPaused
        ? `Scheduled job "${row.name}" paused after ${MAX_CONSECUTIVE_FAILURES} consecutive failures`
        : `Scheduled job "${row.name}" failed`;
      const bodyText = `env.${row.binding_name}.${row.method}() failed: ${errorMessage ?? "Unknown error"}`;
      await this.notifyScheduleIssue(
        meta,
        serviceAuth,
        row,
        trigger,
        title,
        bodyText,
        triggeredByUid,
        finishedAt,
      );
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
