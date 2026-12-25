import type {
  AuditActor,
  AuthContext,
  BindingSchedule,
  BindingScheduleCreate,
  BindingScheduleCreateInput,
  BindingScheduleRun,
  BindingScheduleUpdateInput,
} from "@flamingo/protocol";
import { addMissingColumns } from "./sql-schema.ts";
import { runDueSchedules, runScheduleNow } from "./schedules/execution.ts";
import {
  createSchedule,
  deleteSchedule,
  reconcileSchedulesFromGitSync,
  updateSchedule,
} from "./schedules/mutations.ts";
import { listScheduleRuns, listSchedules, purgeSchedulesSync } from "./schedules/queries.ts";
import {
  DEFAULT_RUN_HISTORY_LIMIT,
  SCHEDULE_COLUMN_MIGRATIONS,
  type DatabaseSchedulesDependencies,
  type ScheduleStoreContext,
} from "./schedules/types.ts";

export { buildScheduleRunnerSource } from "./schedules/runner.ts";
export {
  SCHEDULE_COLUMN_MIGRATIONS,
  SCHEDULE_TABLES_SQL,
  type CreatorMembership,
  type DatabaseSchedulesDependencies,
  type DatabaseSchedulesMeta,
} from "./schedules/types.ts";

/**
 * Scheduled automations (`_binding_schedules` & `_binding_schedule_runs`) sub-store for `DatabaseDO`.
 * Manages owner-only CRUD, alarm multiplexing via `ScheduledTasks`, isolated execution through
 * `databaseCodeRunner`, bounded run history, and failure Inbox notifications.
 */
export class DatabaseSchedulesStore {
  private columnsEnsured = false;
  private readonly ctx: ScheduleStoreContext;

  constructor(deps: DatabaseSchedulesDependencies) {
    this.ctx = {
      deps,
      ensureColumnsSync: () => {
        if (this.columnsEnsured) return;
        addMissingColumns(deps.sql, SCHEDULE_COLUMN_MIGRATIONS);
        this.columnsEnsured = true;
      },
    };
  }

  purgeSync(): void {
    purgeSchedulesSync(this.ctx);
  }

  async listSchedules(auth: AuthContext): Promise<BindingSchedule[]> {
    return listSchedules(this.ctx, auth);
  }

  async createSchedule(
    auth: AuthContext,
    rawInput: BindingScheduleCreateInput,
  ): Promise<BindingSchedule> {
    return createSchedule(this.ctx, auth, rawInput);
  }

  async updateSchedule(
    auth: AuthContext,
    scheduleId: string,
    rawPatch: BindingScheduleUpdateInput,
  ): Promise<BindingSchedule> {
    return updateSchedule(this.ctx, auth, scheduleId, rawPatch);
  }

  async deleteSchedule(
    auth: AuthContext,
    scheduleId: string,
  ): Promise<{ deleted: true; id: string }> {
    return deleteSchedule(this.ctx, auth, scheduleId);
  }

  async listScheduleRuns(
    auth: AuthContext,
    scheduleId: string,
    limit = DEFAULT_RUN_HISTORY_LIMIT,
  ): Promise<BindingScheduleRun[]> {
    return listScheduleRuns(this.ctx, auth, scheduleId, limit);
  }

  async runScheduleNow(
    auth: AuthContext,
    scheduleId: string,
  ): Promise<{ schedule: BindingSchedule; run: BindingScheduleRun }> {
    return runScheduleNow(this.ctx, auth, scheduleId);
  }

  async runDueSchedules(nowMs = Date.now()): Promise<{ executed: number }> {
    return runDueSchedules(this.ctx, nowMs);
  }

  reconcileFromGitSync(
    specs: readonly BindingScheduleCreate[] | null,
    actor: AuditActor,
    isOrgAdmin: boolean,
    nowIso: string,
  ): { changed: boolean } {
    return reconcileSchedulesFromGitSync(this.ctx, specs, actor, isOrgAdmin, nowIso);
  }
}
