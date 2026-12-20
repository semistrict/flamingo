import type { BindingSchedule, BindingScheduleRun } from "@flamingo/protocol";
import type {
  ConsoleDatabaseSchedulesResponse,
  ConsoleScheduleMutationResponse,
  ConsoleScheduleRunNowResponse,
  ConsoleScheduleRunsResponse,
} from "@/api/console-databases/bindings-code.ts";
import { consoleApiError } from "@/lib/api-error.ts";
import { buildSessionHeaders } from "@/lib/session-headers.ts";

export function formatUtcShort(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toISOString().replace("T", " ").slice(0, 16)} UTC`;
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function buildRunToast(
  schedule: BindingSchedule,
  run: BindingScheduleRun,
): { title: string; description: string; type: "success" | "error" } {
  if (run.status === "ok") {
    return {
      title: `Ran "${schedule.name}" (${formatDuration(run.durationMs)})`,
      description: run.resultPreview
        ? `Result: ${run.resultPreview.slice(0, 120)}`
        : `env.${schedule.bindingName}.${schedule.method}() completed.`,
      type: "success",
    };
  }
  return {
    title: `"${schedule.name}" failed (${formatDuration(run.durationMs)})`,
    description: run.errorMessage ?? "Binding threw an error.",
    type: "error",
  };
}

export async function fetchDatabaseSchedules(
  databaseId: string,
  sessionId: string | null | undefined,
  signal: AbortSignal,
): Promise<BindingSchedule[]> {
  const res = await fetch(`/api/console/databases/${encodeURIComponent(databaseId)}/schedules`, {
    signal,
    headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    error?: { message?: string };
  } & Partial<ConsoleDatabaseSchedulesResponse>;
  if (!res.ok) {
    throw new Error(body.error?.message ?? `Failed to load schedules (${res.status})`);
  }
  return Array.isArray(body.schedules) ? body.schedules : [];
}

export async function fetchScheduleRuns(
  databaseId: string,
  scheduleId: string,
  sessionId: string | null | undefined,
): Promise<BindingScheduleRun[]> {
  const res = await fetch(
    `/api/console/databases/${encodeURIComponent(databaseId)}/schedules/${encodeURIComponent(scheduleId)}/runs?limit=20`,
    {
      headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
    },
  );
  const body = (await res.json().catch(() => ({}))) as {
    error?: { message?: string };
  } & Partial<ConsoleScheduleRunsResponse>;
  if (!res.ok) {
    throw new Error(body.error?.message ?? `Failed to load run history (${res.status})`);
  }
  return Array.isArray(body.runs) ? body.runs : [];
}

export async function patchScheduleEnabled(
  databaseId: string,
  scheduleId: string,
  enabled: boolean,
  sessionId: string | null | undefined,
): Promise<{ ok: true; schedule?: BindingSchedule } | { ok: false; message: string }> {
  const res = await fetch(
    `/api/console/databases/${encodeURIComponent(databaseId)}/schedules/${encodeURIComponent(scheduleId)}`,
    {
      method: "PATCH",
      headers: buildSessionHeaders(sessionId, {
        "Content-Type": "application/json",
        Accept: "application/json",
      }),
      body: JSON.stringify({ enabled }),
    },
  );
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { ok: false, message: consoleApiError(body, res.status).message };
  }
  return {
    ok: true,
    schedule: (body as Partial<ConsoleScheduleMutationResponse>).schedule,
  };
}

export async function triggerScheduleRunNow(
  databaseId: string,
  scheduleId: string,
  sessionId: string | null | undefined,
): Promise<
  { ok: true; payload: Partial<ConsoleScheduleRunNowResponse> } | { ok: false; message: string }
> {
  const res = await fetch(
    `/api/console/databases/${encodeURIComponent(databaseId)}/schedules/${encodeURIComponent(scheduleId)}/run`,
    {
      method: "POST",
      headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
    },
  );
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { ok: false, message: consoleApiError(body, res.status).message };
  }
  return { ok: true, payload: body as Partial<ConsoleScheduleRunNowResponse> };
}

export async function deleteDatabaseSchedule(
  databaseId: string,
  scheduleId: string,
  sessionId: string | null | undefined,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const res = await fetch(
    `/api/console/databases/${encodeURIComponent(databaseId)}/schedules/${encodeURIComponent(scheduleId)}`,
    {
      method: "DELETE",
      headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
    },
  );
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { ok: false, message: consoleApiError(body, res.status).message };
  }
  return { ok: true };
}
