import { CalendarClock, Clock, Plus } from "lucide-react";
import type { ConsoleBindingInfo } from "@/api/console-databases/bindings-code.ts";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ScheduleDialog } from "./schedule-dialog";
import { DeleteScheduleDialog } from "./schedules/delete-schedule-dialog";
import { ScheduleRow } from "./schedules/schedule-row";
import { useSchedules } from "./schedules/use-schedules";

export interface SchedulesSectionProps {
  databaseId: string;
  sessionId?: string | null;
  bindings: ConsoleBindingInfo[];
  bindingsLoading?: boolean;
  liveVersion?: number;
}

export function SchedulesSection({
  databaseId,
  sessionId,
  bindings,
  bindingsLoading = false,
  liveVersion,
}: SchedulesSectionProps) {
  const {
    schedules,
    loading,
    error,
    dialogOpen,
    setDialogOpen,
    editingSchedule,
    deleteTarget,
    setDeleteTarget,
    deleting,
    togglingIds,
    runningIds,
    expandedHistoryId,
    runsBySchedule,
    runsLoadingId,
    runsErrorBySchedule,
    loadSchedules,
    handleToggleHistory,
    handleToggleEnabled,
    handleRunNow,
    handleConfirmDelete,
    handleScheduleSaved,
    openCreateDialog,
    openEditDialog,
  } = useSchedules({ databaseId, sessionId, liveVersion });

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
              onClick={openCreateDialog}
            >
              <Plus className="size-3.5" />
              <span>New schedule</span>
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
                <Button type="button" size="sm" className="mt-1" onClick={openCreateDialog}>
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
                {schedules.map((schedule) => (
                  <ScheduleRow
                    key={schedule.id}
                    schedule={schedule}
                    isRunning={Boolean(runningIds[schedule.id])}
                    isToggling={Boolean(togglingIds[schedule.id])}
                    isExpanded={expandedHistoryId === schedule.id}
                    runs={runsBySchedule[schedule.id]}
                    runsError={runsErrorBySchedule[schedule.id]}
                    loadingRuns={runsLoadingId === schedule.id}
                    onToggleEnabled={(s, checked) => void handleToggleEnabled(s, checked)}
                    onRunNow={(s) => void handleRunNow(s)}
                    onToggleHistory={handleToggleHistory}
                    onEdit={openEditDialog}
                    onDelete={setDeleteTarget}
                  />
                ))}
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

      <DeleteScheduleDialog
        target={deleteTarget}
        deleting={deleting}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
        onConfirm={() => void handleConfirmDelete()}
      />
    </>
  );
}
