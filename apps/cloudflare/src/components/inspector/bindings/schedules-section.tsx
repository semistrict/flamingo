import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Clock,
  History,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import type { BindingSchedule, BindingScheduleRun } from "@flamingo/protocol";
import type {
  ConsoleBindingInfo,
  ConsoleDatabaseSchedulesResponse,
  ConsoleScheduleMutationResponse,
  ConsoleScheduleRunNowResponse,
  ConsoleScheduleRunsResponse,
} from "@/api/console-databases/bindings-code.ts";
import { Alert } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { toastManager } from "@/components/ui/toast";
import { consoleApiError } from "@/lib/api-error.ts";
import { buildSessionHeaders } from "@/lib/session-headers.ts";
import { ScheduleDialog } from "./schedule-dialog";

export interface SchedulesSectionProps {
  databaseId: string;
  sessionId?: string | null;
  bindings: ConsoleBindingInfo[];
  bindingsLoading?: boolean;
}

function formatUtcShort(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toISOString().replace("T", " ").slice(0, 16)} UTC`;
}

function formatDuration(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function SchedulesSection({
  databaseId,
  sessionId,
  bindings,
  bindingsLoading = false,
}: SchedulesSectionProps) {
  const [schedules, setSchedules] = useState<BindingSchedule[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState<BindingSchedule | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<BindingSchedule | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [togglingIds, setTogglingIds] = useState<Record<string, boolean>>({});
  const [runningIds, setRunningIds] = useState<Record<string, boolean>>({});

  const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(null);
  const [runsBySchedule, setRunsBySchedule] = useState<Record<string, BindingScheduleRun[]>>({});
  const [runsLoadingId, setRunsLoadingId] = useState<string | null>(null);
  const [runsErrorBySchedule, setRunsErrorBySchedule] = useState<Record<string, string>>({});

  const requestAbortRef = useRef<AbortController | null>(null);
  const activeDbRef = useRef(databaseId);
  activeDbRef.current = databaseId;

  const loadSchedules = useCallback(
    async (opts?: { isRefresh?: boolean }) => {
      requestAbortRef.current?.abort();
      const controller = new AbortController();
      requestAbortRef.current = controller;
      const { signal } = controller;

      if (opts?.isRefresh) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await fetch(
          `/api/console/databases/${encodeURIComponent(databaseId)}/schedules`,
          {
            signal,
            headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
          },
        );
        const body = (await res.json().catch(() => ({}))) as {
          error?: { message?: string };
        } & Partial<ConsoleDatabaseSchedulesResponse>;
        if (signal.aborted) return;
        if (!res.ok) {
          throw new Error(body.error?.message ?? `Failed to load schedules (${res.status})`);
        }
        setSchedules(Array.isArray(body.schedules) ? body.schedules : []);
      } catch (err) {
        if (!signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (requestAbortRef.current === controller) {
          requestAbortRef.current = null;
        }
        if (!signal.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [databaseId, sessionId],
  );

  useEffect(() => {
    setSchedules([]);
    setDialogOpen(false);
    setEditingSchedule(null);
    setDeleteTarget(null);
    setExpandedHistoryId(null);
    setRunsBySchedule({});
    setRunsErrorBySchedule({});
    void loadSchedules();
    return () => {
      requestAbortRef.current?.abort();
      requestAbortRef.current = null;
    };
  }, [loadSchedules]);

  const loadRunsForSchedule = useCallback(
    async (scheduleId: string) => {
      const targetDb = databaseId;
      setRunsLoadingId(scheduleId);
      setRunsErrorBySchedule((prev) => {
        const next = { ...prev };
        delete next[scheduleId];
        return next;
      });
      try {
        const res = await fetch(
          `/api/console/databases/${encodeURIComponent(targetDb)}/schedules/${encodeURIComponent(scheduleId)}/runs?limit=20`,
          {
            headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
          },
        );
        const body = (await res.json().catch(() => ({}))) as {
          error?: { message?: string };
        } & Partial<ConsoleScheduleRunsResponse>;
        if (activeDbRef.current !== targetDb) return;
        if (!res.ok) {
          throw new Error(body.error?.message ?? `Failed to load run history (${res.status})`);
        }
        setRunsBySchedule((prev) => ({
          ...prev,
          [scheduleId]: Array.isArray(body.runs) ? body.runs : [],
        }));
      } catch (err) {
        if (activeDbRef.current !== targetDb) return;
        setRunsErrorBySchedule((prev) => ({
          ...prev,
          [scheduleId]: err instanceof Error ? err.message : String(err),
        }));
      } finally {
        if (activeDbRef.current === targetDb) {
          setRunsLoadingId((cur) => (cur === scheduleId ? null : cur));
        }
      }
    },
    [databaseId, sessionId],
  );

  const handleToggleHistory = useCallback(
    (scheduleId: string) => {
      if (expandedHistoryId === scheduleId) {
        setExpandedHistoryId(null);
        return;
      }
      setExpandedHistoryId(scheduleId);
      void loadRunsForSchedule(scheduleId);
    },
    [expandedHistoryId, loadRunsForSchedule],
  );

  const handleToggleEnabled = useCallback(
    async (schedule: BindingSchedule, nextEnabled: boolean) => {
      const targetDb = databaseId;
      setTogglingIds((prev) => ({ ...prev, [schedule.id]: true }));
      try {
        const res = await fetch(
          `/api/console/databases/${encodeURIComponent(targetDb)}/schedules/${encodeURIComponent(schedule.id)}`,
          {
            method: "PATCH",
            headers: buildSessionHeaders(sessionId, {
              "Content-Type": "application/json",
              Accept: "application/json",
            }),
            body: JSON.stringify({ enabled: nextEnabled }),
          },
        );
        const body = await res.json().catch(() => ({}));
        if (activeDbRef.current !== targetDb) return;
        if (!res.ok) {
          const apiErr = consoleApiError(body, res.status);
          toastManager.add({
            title: `Could not ${nextEnabled ? "resume" : "pause"} "${schedule.name}"`,
            description: apiErr.message,
            type: "error",
          });
          return;
        }
        const updated = (body as Partial<ConsoleScheduleMutationResponse>).schedule;
        if (updated) {
          setSchedules((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        }
        toastManager.add({
          title: nextEnabled ? `Resumed "${schedule.name}"` : `Paused "${schedule.name}"`,
          description: nextEnabled && updated?.nextRunAt
            ? `Next run: ${formatUtcShort(updated.nextRunAt)}`
            : "Automatic runs are paused until re-enabled.",
          type: "success",
        });
      } catch (err) {
        if (activeDbRef.current !== targetDb) return;
        toastManager.add({
          title: `Could not update "${schedule.name}"`,
          description: err instanceof Error ? err.message : "Network error.",
          type: "error",
        });
      } finally {
        setTogglingIds((prev) => {
          const next = { ...prev };
          delete next[schedule.id];
          return next;
        });
      }
    },
    [databaseId, sessionId],
  );

  const handleRunNow = useCallback(
    async (schedule: BindingSchedule) => {
      const targetDb = databaseId;
      setRunningIds((prev) => ({ ...prev, [schedule.id]: true }));
      try {
        const res = await fetch(
          `/api/console/databases/${encodeURIComponent(targetDb)}/schedules/${encodeURIComponent(schedule.id)}/run`,
          {
            method: "POST",
            headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
          },
        );
        const body = await res.json().catch(() => ({}));
        if (activeDbRef.current !== targetDb) return;
        if (!res.ok) {
          const apiErr = consoleApiError(body, res.status);
          toastManager.add({
            title: `Could not run "${schedule.name}"`,
            description: apiErr.message,
            type: "error",
          });
          return;
        }
        const payload = body as Partial<ConsoleScheduleRunNowResponse>;
        if (payload.schedule) {
          const updated = payload.schedule;
          setSchedules((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        }
        if (payload.run) {
          const run = payload.run;
          setRunsBySchedule((prev) => ({
            ...prev,
            [schedule.id]: [run, ...(prev[schedule.id] ?? []).filter((r) => r.id !== run.id)].slice(
              0,
              20,
            ),
          }));
          if (run.status === "ok") {
            toastManager.add({
              title: `Ran "${schedule.name}" (${formatDuration(run.durationMs)})`,
              description: run.resultPreview
                ? `Result: ${run.resultPreview.slice(0, 120)}`
                : `env.${schedule.bindingName}.${schedule.method}() completed.`,
              type: "success",
            });
          } else {
            toastManager.add({
              title: `"${schedule.name}" failed (${formatDuration(run.durationMs)})`,
              description: run.errorMessage ?? "Binding threw an error.",
              type: "error",
            });
          }
        }
      } catch (err) {
        if (activeDbRef.current !== targetDb) return;
        toastManager.add({
          title: `Could not run "${schedule.name}"`,
          description: err instanceof Error ? err.message : "Network error.",
          type: "error",
        });
      } finally {
        setRunningIds((prev) => {
          const next = { ...prev };
          delete next[schedule.id];
          return next;
        });
      }
    },
    [databaseId, sessionId],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget || deleting) return;
    const target = deleteTarget;
    const targetDb = databaseId;
    setDeleting(true);
    try {
      const res = await fetch(
        `/api/console/databases/${encodeURIComponent(targetDb)}/schedules/${encodeURIComponent(target.id)}`,
        {
          method: "DELETE",
          headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
        },
      );
      const body = await res.json().catch(() => ({}));
      if (activeDbRef.current !== targetDb) return;
      if (!res.ok) {
        const apiErr = consoleApiError(body, res.status);
        toastManager.add({
          title: `Could not delete "${target.name}"`,
          description: apiErr.message,
          type: "error",
        });
        return;
      }
      setSchedules((prev) => prev.filter((s) => s.id !== target.id));
      if (expandedHistoryId === target.id) setExpandedHistoryId(null);
      setDeleteTarget(null);
      toastManager.add({
        title: `Deleted "${target.name}"`,
        description: "Removed schedule and its run history.",
        type: "success",
      });
    } catch (err) {
      if (activeDbRef.current !== targetDb) return;
      toastManager.add({
        title: `Could not delete "${target.name}"`,
        description: err instanceof Error ? err.message : "Network error.",
        type: "error",
      });
    } finally {
      setDeleting(false);
    }
  }, [databaseId, deleteTarget, deleting, expandedHistoryId, sessionId]);

  const handleScheduleSaved = useCallback((saved: BindingSchedule, created: boolean) => {
    setSchedules((prev) =>
      created ? [saved, ...prev] : prev.map((s) => (s.id === saved.id ? saved : s)),
    );
  }, []);

  return (
    <>
      <Card>
        <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <CardTitle className="flex flex-wrap items-center gap-2">
              <CalendarClock className="size-4 text-primary" />
              <span>Scheduled Automations</span>
              {!loading && (
                <Badge variant="secondary">
                  {schedules.length} {schedules.length === 1 ? "schedule" : "schedules"}
                </Badge>
              )}
            </CardTitle>
            <CardDescription>
              Run stored binding methods on an interval or UTC cron schedule inside isolated workers.
              Failures notify database owners in Inbox.
            </CardDescription>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              disabled={bindingsLoading || bindings.length === 0}
              onClick={() => {
                setEditingSchedule(null);
                setDialogOpen(true);
              }}
            >
              <Plus className="size-3.5" />
              <span>New schedule</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loading || refreshing}
              onClick={() => void loadSchedules({ isRefresh: true })}
            >
              <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
              <span>Refresh</span>
            </Button>
          </div>
        </CardHeader>

        <CardContent className="space-y-3">
          {error && (
            <Alert variant="destructive">
              <div className="min-w-0 space-y-1">
                <p className="font-medium">Could not load scheduled automations</p>
                <p className="text-xs opacity-90">{error}</p>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => void loadSchedules({ isRefresh: true })}
              >
                Retry
              </Button>
            </Alert>
          )}

          {loading ? (
            <div className="space-y-2 py-2">
              <div className="h-10 w-full animate-pulse rounded-lg bg-muted/60" />
              <div className="h-10 w-full animate-pulse rounded-lg bg-muted/40" />
            </div>
          ) : schedules.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-muted/20 px-6 py-8 text-center">
              <Clock className="size-7 text-muted-foreground/70" />
              <div className="max-w-md space-y-1">
                <p className="text-sm font-medium text-foreground">No scheduled automations yet</p>
                <p className="text-xs text-muted-foreground">
                  {bindings.length === 0
                    ? "Create a stored binding above first, then schedule any of its public methods to run automatically on a UTC cadence."
                    : "Schedule any stored binding method to run automatically every 5 minutes, hourly, daily, or on a custom UTC cron expression."}
                </p>
              </div>
              {bindings.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  className="mt-1"
                  onClick={() => {
                    setEditingSchedule(null);
                    setDialogOpen(true);
                  }}
                >
                  <Plus className="size-3.5" />
                  <span>Schedule a binding method</span>
                </Button>
              )}
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Automation</TableHead>
                  <TableHead>Cadence &amp; Next Run</TableHead>
                  <TableHead>Last Run</TableHead>
                  <TableHead className="w-24">Enabled</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {schedules.map((schedule) => {
                  const isRunning = Boolean(runningIds[schedule.id]);
                  const isToggling = Boolean(togglingIds[schedule.id]);
                  const isExpanded = expandedHistoryId === schedule.id;
                  const runs = runsBySchedule[schedule.id];
                  const runsError = runsErrorBySchedule[schedule.id];
                  const loadingRuns = runsLoadingId === schedule.id;

                  return (
                    <Fragment key={schedule.id}>
                      <TableRow>
                        <TableCell>
                          <div className="min-w-0 space-y-1">
                            <p className="font-medium text-foreground">{schedule.name}</p>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                                env.{schedule.bindingName}.{schedule.method}()
                              </code>
                              {schedule.args.length > 0 && (
                                <Badge variant="outline" className="text-[10px]">
                                  {schedule.args.length}{" "}
                                  {schedule.args.length === 1 ? "arg" : "args"}
                                </Badge>
                              )}
                            </div>
                          </div>
                        </TableCell>

                        <TableCell>
                          <div className="space-y-0.5">
                            <p className="text-xs font-medium text-foreground">
                              {schedule.scheduleLabel}
                            </p>
                            <p className="font-mono text-[11px] text-muted-foreground">
                              {schedule.schedule}
                            </p>
                            <p className="text-[11px] text-muted-foreground">
                              {schedule.enabled
                                ? `Next: ${formatUtcShort(schedule.nextRunAt)}`
                                : "Paused"}
                            </p>
                          </div>
                        </TableCell>

                        <TableCell>
                          <div className="space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {schedule.lastStatus === "ok" ? (
                                <Badge variant="success">OK</Badge>
                              ) : schedule.lastStatus === "error" ? (
                                <Badge variant="destructive">Failed</Badge>
                              ) : (
                                <Badge variant="outline">Never run</Badge>
                              )}
                              {schedule.lastDurationMs !== null && (
                                <span className="font-mono text-[11px] text-muted-foreground">
                                  {formatDuration(schedule.lastDurationMs)}
                                </span>
                              )}
                            </div>
                            {schedule.lastRunAt && (
                              <p className="text-[11px] text-muted-foreground">
                                {formatUtcShort(schedule.lastRunAt)}
                              </p>
                            )}
                            {schedule.lastError && (
                              <p
                                className="max-w-xs truncate text-[11px] text-destructive"
                                title={schedule.lastError}
                              >
                                {schedule.lastError}
                              </p>
                            )}
                          </div>
                        </TableCell>

                        <TableCell>
                          <Switch
                            size="sm"
                            checked={schedule.enabled}
                            disabled={isToggling}
                            aria-label={`Toggle ${schedule.name}`}
                            onCheckedChange={(checked) => void handleToggleEnabled(schedule, checked)}
                          />
                        </TableCell>

                        <TableCell className="text-right">
                          <div className="flex flex-wrap items-center justify-end gap-1.5">
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={isRunning}
                              onClick={() => void handleRunNow(schedule)}
                            >
                              {isRunning ? (
                                <Loader2 className="size-3 animate-spin" />
                              ) : (
                                <Play className="size-3" />
                              )}
                              <span>{isRunning ? "Running…" : "Run now"}</span>
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant={isExpanded ? "secondary" : "ghost"}
                              onClick={() => handleToggleHistory(schedule.id)}
                            >
                              {isExpanded ? (
                                <ChevronDown className="size-3" />
                              ) : (
                                <ChevronRight className="size-3" />
                              )}
                              <History className="size-3" />
                              <span>History</span>
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              aria-label={`Edit ${schedule.name}`}
                              onClick={() => {
                                setEditingSchedule(schedule);
                                setDialogOpen(true);
                              }}
                            >
                              <Pencil className="size-3" />
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              aria-label={`Delete ${schedule.name}`}
                              onClick={() => setDeleteTarget(schedule)}
                            >
                              <Trash2 className="size-3 text-destructive" />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>

                      {isExpanded && (
                        <TableRow className="bg-muted/20 hover:bg-muted/20">
                          <TableCell colSpan={5} className="p-3">
                            <div className="space-y-2">
                              <div className="flex items-center justify-between gap-2">
                                <p className="text-xs font-medium text-foreground">
                                  Recent runs for {schedule.name}
                                </p>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  disabled={loadingRuns}
                                  onClick={() => void loadRunsForSchedule(schedule.id)}
                                >
                                  <RefreshCw
                                    className={`size-3 ${loadingRuns ? "animate-spin" : ""}`}
                                  />
                                  <span>Refresh history</span>
                                </Button>
                              </div>

                              {runsError && (
                                <Alert variant="destructive">
                                  <p className="text-xs">{runsError}</p>
                                </Alert>
                              )}

                              {loadingRuns && !runs ? (
                                <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                                  <Loader2 className="size-3.5 animate-spin" />
                                  <span>Loading run history…</span>
                                </div>
                              ) : !runs || runs.length === 0 ? (
                                <p className="py-2 text-xs text-muted-foreground">
                                  No runs recorded yet. Click <strong>Run now</strong> to test this
                                  schedule immediately.
                                </p>
                              ) : (
                                <div className="overflow-x-auto rounded-lg border border-border bg-background">
                                  <Table>
                                    <TableHeader>
                                      <TableRow>
                                        <TableHead>Trigger</TableHead>
                                        <TableHead>Status</TableHead>
                                        <TableHead>Started (UTC)</TableHead>
                                        <TableHead>Duration</TableHead>
                                        <TableHead>Output / Error</TableHead>
                                      </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                      {runs.map((run) => (
                                        <TableRow key={run.id}>
                                          <TableCell>
                                            <Badge variant="outline" className="text-[11px]">
                                              {run.trigger === "manual" ? "Manual" : "Scheduled"}
                                            </Badge>
                                          </TableCell>
                                          <TableCell>
                                            {run.status === "ok" ? (
                                              <Badge variant="success">OK</Badge>
                                            ) : (
                                              <Badge variant="destructive">Failed</Badge>
                                            )}
                                          </TableCell>
                                          <TableCell className="font-mono text-xs text-muted-foreground">
                                            {formatUtcShort(run.startedAt)}
                                          </TableCell>
                                          <TableCell className="font-mono text-xs text-muted-foreground">
                                            {formatDuration(run.durationMs)}
                                          </TableCell>
                                          <TableCell className="max-w-md">
                                            {run.status === "error" ? (
                                              <span className="block break-words font-mono text-xs text-destructive">
                                                {run.errorMessage ?? "Execution failed."}
                                              </span>
                                            ) : run.resultPreview !== null ? (
                                              <span className="block break-words font-mono text-xs text-foreground">
                                                {run.resultPreview}
                                              </span>
                                            ) : (
                                              <span className="text-xs text-muted-foreground">
                                                (no return value)
                                              </span>
                                            )}
                                          </TableCell>
                                        </TableRow>
                                      ))}
                                    </TableBody>
                                  </Table>
                                </div>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      )}
                    </Fragment>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <ScheduleDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        databaseId={databaseId}
        sessionId={sessionId}
        bindings={bindings}
        schedule={editingSchedule}
        onSaved={handleScheduleSaved}
      />

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete scheduled automation?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes <strong>{deleteTarget?.name}</strong> (
              <code className="font-mono text-xs">
                env.{deleteTarget?.bindingName}.{deleteTarget?.method}()
              </code>
              ) and its recorded run history. The stored binding itself is not modified.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={deleting} onClick={() => void handleConfirmDelete()}>
              {deleting ? "Deleting…" : "Delete Schedule"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
