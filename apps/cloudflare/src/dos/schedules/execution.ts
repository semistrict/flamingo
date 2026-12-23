import {
  FlamingoError,
  MAX_INBOX_BODY_LENGTH,
  computeNextRunAt,
  toFlamingoError,
  type AuthContext,
  type BindingSchedule,
  type BindingScheduleRun,
  type BindingScheduleStatus,
  type BindingScheduleTrigger,
} from "@flamingo/protocol";
import { currentMember } from "../../auth.ts";
import {
  getScheduleRowSync,
  isStillDirectOrInheritedOwnerSync,
  recordRunSync,
  syncNextAlarmSync,
} from "./queries.ts";
import { buildScheduleServiceAuth, invokeScheduledBinding } from "./runner.ts";
import {
  MAX_CONSECUTIVE_FAILURES,
  MAX_DUE_SCHEDULES_PER_TICK,
  MAX_ERROR_MESSAGE_LENGTH,
  PAUSED_REVOKED_OWNER_ERROR,
  generateSortableId,
  rowToSchedule,
  type CreatorMembership,
  type DatabaseSchedulesDependencies,
  type DatabaseSchedulesMeta,
  type ScheduleRow,
  type ScheduleStoreContext,
} from "./types.ts";

async function resolveCreatorMembership(
  deps: DatabaseSchedulesDependencies,
  orgId: string,
  uid: string,
): Promise<CreatorMembership> {
  if (deps.resolveCreatorMembership) {
    return deps.resolveCreatorMembership(orgId, uid);
  }
  const member = await currentMember(deps.env, orgId, uid);
  if (!member || member.isGuest || member.roles.includes("guest")) {
    return { active: false, isOrgAdmin: false, teams: [], siteGrants: [] };
  }
  return {
    active: true,
    isOrgAdmin: member.roles.includes("admin"),
    teams: (member.teams ?? []).map((team) => team.id),
    siteGrants: [...(member.siteGrants ?? [])],
  };
}

async function notifyScheduleIssue(
  deps: DatabaseSchedulesDependencies,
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
    await deps.emitActivity(meta, serviceAuth, {
      kind: "notification",
      title,
      body: bodyText.slice(0, MAX_INBOX_BODY_LENGTH),
      href: `/console/sites/${encodeURIComponent(meta.databaseId)}/bindings`,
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

async function executeSchedule(
  ctx: ScheduleStoreContext,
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
      membership = await resolveCreatorMembership(ctx.deps, meta.orgId, row.created_by);
    } catch (err) {
      membershipError = err;
    }

    if (
      membership &&
      !(
        membership.active &&
        (membership.siteGrants.includes("*") || membership.siteGrants.includes(meta.databaseId)) &&
        (membership.isOrgAdmin ||
          isStillDirectOrInheritedOwnerSync(ctx.deps, row.created_by, membership.teams))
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
      const updatedRow = recordRunSync(ctx, row, run, { pauseSchedule: true });
      ctx.deps.broadcastInvalidation?.(["schedules", "audit"]);
      await notifyScheduleIssue(
        ctx.deps,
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
    resultPreview = await invokeScheduledBinding(ctx.deps, meta, serviceAuth, row);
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

  const updatedRow = recordRunSync(ctx, row, run, { pauseSchedule: false });
  const autoPaused =
    status === "error" &&
    updatedRow !== null &&
    !updatedRow.enabled &&
    Number(updatedRow.consecutive_failures ?? 0) >= MAX_CONSECUTIVE_FAILURES;

  ctx.deps.broadcastInvalidation?.(["schedules", "audit"]);

  if (status === "error") {
    const title = autoPaused
      ? `Scheduled job "${row.name}" paused after ${MAX_CONSECUTIVE_FAILURES} consecutive failures`
      : `Scheduled job "${row.name}" failed`;
    const bodyText = `env.${row.binding_name}.${row.method}() failed: ${errorMessage ?? "Unknown error"}`;
    await notifyScheduleIssue(
      ctx.deps,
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

export async function runScheduleNow(
  ctx: ScheduleStoreContext,
  auth: AuthContext,
  scheduleId: string,
): Promise<{ schedule: BindingSchedule; run: BindingScheduleRun }> {
  const meta = ctx.deps.assertOrg(auth);
  const hydrated = ctx.deps.assertOwner(auth, "run scheduled bindings");
  const row = getScheduleRowSync(ctx, scheduleId);
  if (!row) {
    throw new FlamingoError("NOT_FOUND", `Schedule '${scheduleId}' was not found.`, {
      details: { scheduleId },
    });
  }
  return executeSchedule(ctx, meta, row, "manual", hydrated.uid);
}

export async function runDueSchedules(
  ctx: ScheduleStoreContext,
  nowMs = Date.now(),
): Promise<{ executed: number }> {
  const meta = ctx.deps.getMetaSync();
  if (!meta) return { executed: 0 };
  ctx.ensureColumnsSync();
  const nowIso = new Date(nowMs).toISOString();

  // Claim due schedules and advance next_run_at BEFORE execution so a crash/timeout
  // can never trigger an infinite hot retry loop.
  let pausedForBadExpr = false;
  const runnableRows = ctx.deps.transactionSync(() => {
    const rows = ctx.deps.sql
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
        ctx.deps.sql.exec(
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
      ctx.deps.sql.exec(
        "UPDATE _binding_schedules SET next_run_at = ? WHERE id = ?",
        nextRunAt,
        row.id,
      );
      runnable.push(row);
    }

    return runnable;
  });

  if (pausedForBadExpr) {
    ctx.deps.broadcastInvalidation?.(["schedules", "audit"]);
  }

  try {
    for (const row of runnableRows) {
      await executeSchedule(ctx, meta, row, "alarm", null);
    }
  } finally {
    syncNextAlarmSync(ctx);
  }

  return { executed: runnableRows.length };
}
