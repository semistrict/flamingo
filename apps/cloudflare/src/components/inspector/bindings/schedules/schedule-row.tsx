import { Fragment } from "react";
import { ChevronDown, ChevronRight, History, Loader2, Pencil, Play, Trash2 } from "lucide-react";
import type { BindingSchedule, BindingScheduleRun } from "@flamingo/protocol";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { TableCell, TableRow } from "@/components/ui/table";
import { formatDuration, formatUtcShort } from "./helpers";
import { ScheduleRunsList } from "./schedule-runs-list";

interface ScheduleRowProps {
  schedule: BindingSchedule;
  isRunning: boolean;
  isToggling: boolean;
  isExpanded: boolean;
  runs?: BindingScheduleRun[];
  runsError?: string;
  loadingRuns: boolean;
  onToggleEnabled: (schedule: BindingSchedule, nextEnabled: boolean) => void;
  onRunNow: (schedule: BindingSchedule) => void;
  onToggleHistory: (scheduleId: string) => void;
  onEdit: (schedule: BindingSchedule) => void;
  onDelete: (schedule: BindingSchedule) => void;
}

export function ScheduleRow({
  schedule,
  isRunning,
  isToggling,
  isExpanded,
  runs,
  runsError,
  loadingRuns,
  onToggleEnabled,
  onRunNow,
  onToggleHistory,
  onEdit,
  onDelete,
}: ScheduleRowProps) {
  return (
    <Fragment>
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
                  {schedule.args.length} {schedule.args.length === 1 ? "arg" : "args"}
                </Badge>
              )}
            </div>
          </div>
        </TableCell>

        <TableCell>
          <div className="space-y-0.5">
            <p className="text-xs font-medium text-foreground">{schedule.scheduleLabel}</p>
            <p className="font-mono text-[11px] text-muted-foreground">{schedule.schedule}</p>
            <p className="text-[11px] text-muted-foreground">
              {schedule.enabled ? `Next: ${formatUtcShort(schedule.nextRunAt)}` : "Paused"}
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
              <p className="max-w-xs truncate text-[11px] text-destructive" title={schedule.lastError}>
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
            onCheckedChange={(checked) => onToggleEnabled(schedule, checked)}
          />
        </TableCell>

        <TableCell className="text-right">
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={isRunning}
              onClick={() => onRunNow(schedule)}
            >
              {isRunning ? <Loader2 className="size-3 animate-spin" /> : <Play className="size-3" />}
              <span>{isRunning ? "Running…" : "Run now"}</span>
            </Button>
            <Button
              type="button"
              size="xs"
              variant={isExpanded ? "secondary" : "ghost"}
              onClick={() => onToggleHistory(schedule.id)}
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
              onClick={() => onEdit(schedule)}
            >
              <Pencil className="size-3" />
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={`Delete ${schedule.name}`}
              onClick={() => onDelete(schedule)}
            >
              <Trash2 className="size-3 text-destructive" />
            </Button>
          </div>
        </TableCell>
      </TableRow>

      {isExpanded && (
        <ScheduleRunsList
          scheduleName={schedule.name}
          runs={runs}
          loading={loadingRuns}
          error={runsError}
        />
      )}
    </Fragment>
  );
}
