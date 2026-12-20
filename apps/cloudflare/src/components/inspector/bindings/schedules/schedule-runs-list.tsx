import { Loader2 } from "lucide-react";
import type { BindingScheduleRun } from "@flamingo/protocol";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatDuration, formatUtcShort } from "./helpers";

interface ScheduleRunsListProps {
  scheduleName: string;
  runs?: BindingScheduleRun[];
  loading: boolean;
  error?: string;
}

export function ScheduleRunsList({ scheduleName, runs, loading, error }: ScheduleRunsListProps) {
  return (
    <TableRow className="bg-muted/20 hover:bg-muted/20">
      <TableCell colSpan={5} className="p-3">
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-foreground">Recent runs for {scheduleName}</p>
          </div>

          {error && (
            <Alert variant="destructive">
              <p className="text-xs">{error}</p>
            </Alert>
          )}

          {loading && !runs ? (
            <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              <span>Loading run history…</span>
            </div>
          ) : !runs || runs.length === 0 ? (
            <p className="py-2 text-xs text-muted-foreground">
              No runs recorded yet. Click <strong>Run now</strong> to test this schedule
              immediately.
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
                          <span className="text-xs text-muted-foreground">(no return value)</span>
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
  );
}
