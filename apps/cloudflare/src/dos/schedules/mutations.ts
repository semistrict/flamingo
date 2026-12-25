import {
  BindingScheduleCreateSchema,
  BindingScheduleUpdateSchema,
  FlamingoError,
  MAX_SCHEDULES_PER_DATABASE,
  computeNextRunAt,
  parseInput,
  type AuditActor,
  type AuthContext,
  type BindingSchedule,
  type BindingScheduleCreate,
  type BindingScheduleCreateInput,
  type BindingScheduleUpdateInput,
} from "@flamingo/protocol";
import { getScheduleRowSync, syncNextAlarmSync } from "./queries.ts";
import { assertBindingMethodExists } from "./runner.ts";
import { generateSortableId, rowToSchedule, type ScheduleRow, type ScheduleStoreContext } from "./types.ts";

export async function createSchedule(
  ctx: ScheduleStoreContext,
  auth: AuthContext,
  rawInput: BindingScheduleCreateInput,
): Promise<BindingSchedule> {
  const meta = ctx.deps.assertOrg(auth);
  const hydrated = ctx.deps.assertOwner(auth, "create scheduled bindings");
  const input = parseInput(BindingScheduleCreateSchema, rawInput, "schedule");
  ctx.ensureColumnsSync();
  await assertBindingMethodExists(ctx.deps, meta, hydrated, input.bindingName, input.method);

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const id = generateSortableId("sch", nowMs);
  const nextRunAt = input.enabled ? computeNextRunAt(input.schedule, nowMs) : null;
  const actor = ctx.deps.actorFromAuth(hydrated);
  const createdBy = actor.id;
  const createdByOrgAdmin = hydrated.member?.roles.includes("admin") ? 1 : 0;

  const created = ctx.deps.transactionSync(() => {
    const countRow = ctx.deps.sql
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

    ctx.deps.sql.exec(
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
      ctx.deps.scheduleBindingAlarmSync(nextRunAt);
    }

    ctx.deps.audit.recordSync({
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

    return getScheduleRowSync(ctx, id)!;
  });

  ctx.deps.broadcastInvalidation?.(["schedules", "audit"]);
  return rowToSchedule(created);
}

export async function updateSchedule(
  ctx: ScheduleStoreContext,
  auth: AuthContext,
  scheduleId: string,
  rawPatch: BindingScheduleUpdateInput,
): Promise<BindingSchedule> {
  const meta = ctx.deps.assertOrg(auth);
  const hydrated = ctx.deps.assertOwner(auth, "update scheduled bindings");
  const patch = parseInput(BindingScheduleUpdateSchema, rawPatch, "schedule update");
  ctx.ensureColumnsSync();

  const preExisting = getScheduleRowSync(ctx, scheduleId);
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
    await assertBindingMethodExists(ctx.deps, meta, hydrated, candidateBindingName, candidateMethod);
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const updated = ctx.deps.transactionSync(() => {
    const existing = getScheduleRowSync(ctx, scheduleId);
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

    ctx.deps.sql.exec(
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

    syncNextAlarmSync(ctx);

    ctx.deps.audit.recordSync({
      action: "bindings.install",
      resourceType: "binding",
      resourceId: scheduleId,
      resourceName: nextName,
      actor: ctx.deps.actorFromAuth(hydrated),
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

    return getScheduleRowSync(ctx, scheduleId)!;
  });

  ctx.deps.broadcastInvalidation?.(["schedules", "audit"]);
  return rowToSchedule(updated);
}

export async function deleteSchedule(
  ctx: ScheduleStoreContext,
  auth: AuthContext,
  scheduleId: string,
): Promise<{ deleted: true; id: string }> {
  ctx.deps.assertOrg(auth);
  const hydrated = ctx.deps.assertOwner(auth, "delete scheduled bindings");
  const nowIso = new Date().toISOString();

  ctx.deps.transactionSync(() => {
    const existing = getScheduleRowSync(ctx, scheduleId);
    if (!existing) {
      throw new FlamingoError("NOT_FOUND", `Schedule '${scheduleId}' was not found.`, {
        details: { scheduleId },
      });
    }

    ctx.deps.sql.exec("DELETE FROM _binding_schedule_runs WHERE schedule_id = ?", scheduleId);
    ctx.deps.sql.exec("DELETE FROM _binding_schedules WHERE id = ?", scheduleId);
    syncNextAlarmSync(ctx);

    ctx.deps.audit.recordSync({
      action: "bindings.remove",
      resourceType: "binding",
      resourceId: scheduleId,
      resourceName: existing.name,
      actor: ctx.deps.actorFromAuth(hydrated),
      details: {
        scheduleOperation: "delete",
        scheduleId,
        bindingName: existing.binding_name,
        method: existing.method,
      },
      nowIso,
    });
  });

  ctx.deps.broadcastInvalidation?.(["schedules", "audit"]);
  return { deleted: true, id: scheduleId };
}

/**
 * Reconcile declarative cron schedules from `flamingo.jsonc` inside a Git push's `transactionSync()`.
 * Matches existing schedules by `name` and preserves runtime state (`enabled`/paused, `next_run_at`,
 * `consecutive_failures`, `last_*`, and `_binding_schedule_runs`). With no `schedules` declared at
 * all (`null`), those made in the Console stay, and those Git declared before go.
 */
export function reconcileSchedulesFromGitSync(
  ctx: ScheduleStoreContext,
  declared: readonly BindingScheduleCreate[] | null,
  actor: AuditActor,
  isOrgAdmin: boolean,
  nowIso: string,
): { changed: boolean } {
  ctx.ensureColumnsSync();
  const nowMs = Date.parse(nowIso) || Date.now();
  const existingRows = ctx.deps.sql
    .exec<ScheduleRow>("SELECT * FROM _binding_schedules")
    .toArray();
  const existingByName = new Map(existingRows.map((r) => [r.name, r]));
  const specs = declared ?? [];
  const nextNames = new Set(specs.map((s) => s.name));
  let changed = false;
  // Nobody signed in made it: an import did, from Git, before `from_git` was kept.
  const fromGit = (row: ScheduleRow) => row.from_git === 1 || row.created_by === null;

  for (const prev of existingRows) {
    if (declared ? !nextNames.has(prev.name) : fromGit(prev)) {
      ctx.deps.sql.exec("DELETE FROM _binding_schedule_runs WHERE schedule_id = ?", prev.id);
      ctx.deps.sql.exec("DELETE FROM _binding_schedules WHERE id = ?", prev.id);
      changed = true;
    }
  }

  if (declared) ctx.deps.sql.exec("UPDATE _binding_schedules SET from_git = 1");
  for (const spec of specs) {
    const argsJson = JSON.stringify(spec.args);
    const prev = existingByName.get(spec.name);
    if (prev) {
      const exprChanged = prev.schedule_expr !== spec.schedule;
      const specChanged =
        prev.binding_name !== spec.bindingName ||
        prev.method !== spec.method ||
        prev.args_json !== argsJson ||
        exprChanged;
      if (specChanged) {
        const nextRunAt =
          prev.enabled
            ? exprChanged || prev.next_run_at === null
              ? computeNextRunAt(spec.schedule, nowMs)
              : Number(prev.next_run_at)
            : null;
        ctx.deps.sql.exec(
          `UPDATE _binding_schedules
           SET binding_name = ?, method = ?, args_json = ?, schedule_expr = ?, next_run_at = ?, updated_at = ?
           WHERE id = ?`,
          spec.bindingName,
          spec.method,
          argsJson,
          spec.schedule,
          nextRunAt,
          nowIso,
          prev.id,
        );
        changed = true;
      }
    } else {
      const id = generateSortableId("sch", nowMs);
      const nextRunAt = spec.enabled ? computeNextRunAt(spec.schedule, nowMs) : null;
      ctx.deps.sql.exec(
        `INSERT INTO _binding_schedules
          (id, name, binding_name, method, args_json, schedule_expr, enabled, next_run_at, last_run_at, last_status, last_duration_ms, last_error, created_by, created_by_org_admin, consecutive_failures, from_git, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, 0, 1, ?, ?)`,
        id,
        spec.name,
        spec.bindingName,
        spec.method,
        argsJson,
        spec.schedule,
        spec.enabled ? 1 : 0,
        nextRunAt,
        actor.id,
        isOrgAdmin ? 1 : 0,
        nowIso,
        nowIso,
      );
      changed = true;
    }
  }

  if (changed) {
    syncNextAlarmSync(ctx);
  }
  return { changed };
}
