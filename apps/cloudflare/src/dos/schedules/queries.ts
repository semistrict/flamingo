import {
  FlamingoError,
  MAX_SCHEDULE_RUN_HISTORY,
  ORG_MEMBERS_PRINCIPAL_ID,
  type AuthContext,
  type BindingSchedule,
  type BindingScheduleRun,
} from "@flamingo/protocol";
import {
  DEFAULT_RUN_HISTORY_LIMIT,
  MAX_CONSECUTIVE_FAILURES,
  rowToRun,
  rowToSchedule,
  type DatabaseSchedulesDependencies,
  type ScheduleRow,
  type ScheduleRunRow,
  type ScheduleStoreContext,
} from "./types.ts";

export function purgeSchedulesSync(ctx: ScheduleStoreContext): void {
  ctx.ensureColumnsSync();
  ctx.deps.sql.exec("DELETE FROM _binding_schedule_runs");
  ctx.deps.sql.exec("DELETE FROM _binding_schedules");
}

export function getScheduleRowSync(
  ctx: ScheduleStoreContext,
  scheduleId: string,
): ScheduleRow | null {
  ctx.ensureColumnsSync();
  return (
    ctx.deps.sql
      .exec<ScheduleRow>("SELECT * FROM _binding_schedules WHERE id = ?", scheduleId)
      .toArray()[0] ?? null
  );
}

export function nextEnabledAlarmSync(ctx: ScheduleStoreContext): number | null {
  ctx.ensureColumnsSync();
  const row = ctx.deps.sql
    .exec<{ next_at: number | null }>(
      "SELECT MIN(next_run_at) AS next_at FROM _binding_schedules WHERE enabled = 1 AND next_run_at IS NOT NULL",
    )
    .toArray()[0];
  return row && row.next_at !== null ? Number(row.next_at) : null;
}

export function syncNextAlarmSync(ctx: ScheduleStoreContext): void {
  const nextAt = nextEnabledAlarmSync(ctx);
  if (nextAt !== null) {
    ctx.deps.scheduleBindingAlarmSync(nextAt);
  }
}

export function isStillDirectOrInheritedOwnerSync(
  deps: DatabaseSchedulesDependencies,
  principalId: string,
  teamIds: readonly string[] = [],
): boolean {
  const idsJson = JSON.stringify([principalId, ...teamIds, ORG_MEMBERS_PRINCIPAL_ID]);
  const directRows = deps.sql
    .exec<{ roles_json: string }>(
      "SELECT r.roles_json FROM json_each(?) AS ids JOIN _db_roles r ON r.principal_id = ids.value",
      idsJson,
    )
    .toArray();
  const inheritedRows = deps.sql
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

export async function listSchedules(
  ctx: ScheduleStoreContext,
  auth: AuthContext,
): Promise<BindingSchedule[]> {
  ctx.deps.assertOrg(auth);
  ctx.deps.assertOwner(auth, "list scheduled bindings");
  ctx.ensureColumnsSync();
  return ctx.deps.sql
    .exec<ScheduleRow>("SELECT * FROM _binding_schedules ORDER BY created_at DESC, id DESC")
    .toArray()
    .map(rowToSchedule);
}

export async function listScheduleRuns(
  ctx: ScheduleStoreContext,
  auth: AuthContext,
  scheduleId: string,
  limit = DEFAULT_RUN_HISTORY_LIMIT,
): Promise<BindingScheduleRun[]> {
  ctx.deps.assertOrg(auth);
  ctx.deps.assertOwner(auth, "inspect scheduled binding runs");
  const existing = getScheduleRowSync(ctx, scheduleId);
  if (!existing) {
    throw new FlamingoError("NOT_FOUND", `Schedule '${scheduleId}' was not found.`, {
      details: { scheduleId },
    });
  }
  const clampedLimit = Math.max(
    1,
    Math.min(MAX_SCHEDULE_RUN_HISTORY, Math.floor(Number(limit) || DEFAULT_RUN_HISTORY_LIMIT)),
  );
  return ctx.deps.sql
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

export function recordRunSync(
  ctx: ScheduleStoreContext,
  row: ScheduleRow,
  run: BindingScheduleRun,
  options: { pauseSchedule: boolean; consecutiveFailures?: number },
): ScheduleRow | null {
  return ctx.deps.transactionSync(() => {
    const current = getScheduleRowSync(ctx, row.id);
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

    ctx.deps.sql.exec(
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

    ctx.deps.sql.exec(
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
      ctx.deps.sql.exec(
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
      ctx.deps.sql.exec(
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

    return getScheduleRowSync(ctx, row.id);
  });
}
