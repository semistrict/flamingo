import { useEffect, useState } from "react";
import { Zap } from "lucide-react";
import type { TriggerStatus } from "@flamingo/protocol";
import type { ConsoleDatabaseTriggersResponse } from "@/api/console-databases/bindings-code.ts";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { buildSessionHeaders } from "@/lib/session-headers.ts";
import { formatUtcShort } from "./schedules/helpers";

interface TriggersSectionProps {
  databaseId: string;
  sessionId?: string | null;
  liveVersion?: number;
}

async function fetchTriggers(databaseId: string, sessionId: string | null | undefined, signal: AbortSignal): Promise<TriggerStatus[]> {
  const res = await fetch(`/api/console/sites/${encodeURIComponent(databaseId)}/triggers`, {
    signal,
    headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
  });
  const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } } & Partial<ConsoleDatabaseTriggersResponse>;
  if (!res.ok) throw new Error(body.error?.message ?? `Failed to load triggers (${res.status})`);
  return body.triggers ?? [];
}

/** The triggers the site's Git repository declares, and how they are doing. Shown once there are any. */
export function TriggersSection({ databaseId, sessionId, liveVersion }: TriggersSectionProps) {
  const [triggers, setTriggers] = useState<TriggerStatus[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchTriggers(databaseId, sessionId, controller.signal).then(
      (next) => {
        if (controller.signal.aborted) return;
        setTriggers(next);
        setError(null);
      },
      (err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => controller.abort();
  }, [databaseId, sessionId, liveVersion]);

  if (triggers.length === 0 && !error) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <Zap className="size-4 text-primary" />
          <span>Triggers</span>
          <Badge variant="secondary">
            {triggers.length} {triggers.length === 1 ? "trigger" : "triggers"}
          </Badge>
        </CardTitle>
        <CardDescription>
          Call binding methods when documents are written, or when a time they hold comes. Declared in flamingo.jsonc.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {error && (
          <Alert variant="destructive">
            <p className="text-xs">Could not load triggers: {error}</p>
          </Alert>
        )}
        {triggers.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Trigger</TableHead>
                <TableHead>Documents</TableHead>
                <TableHead>Pending</TableHead>
                <TableHead>Last Run</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {triggers.map((trigger) => (
                <TriggerRow key={trigger.name} trigger={trigger} />
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

function TriggerRow({ trigger }: { trigger: TriggerStatus }) {
  return (
    <TableRow>
      <TableCell>
        <div className="min-w-0 space-y-1">
          <p className="font-medium text-foreground">{trigger.name}</p>
          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
            env.{trigger.bindingName}.{trigger.method}()
          </code>
        </div>
      </TableCell>
      <TableCell>
        <p className="font-mono text-xs text-foreground">{trigger.match}</p>
        <p className="text-[11px] text-muted-foreground">
          {"at" in trigger ? `At the time in ${trigger.at}` : `On ${trigger.on.join(", ")}`}
        </p>
      </TableCell>
      <TableCell>
        <p className="text-xs text-foreground">{trigger.pending}</p>
        {trigger.nextRunAt && <p className="text-[11px] text-muted-foreground">Next: {formatUtcShort(trigger.nextRunAt)}</p>}
      </TableCell>
      <TableCell>
        <div className="space-y-1">
          <Badge variant={trigger.lastStatus === "ok" ? "success" : trigger.lastStatus === "error" ? "destructive" : "outline"}>
            {trigger.lastStatus === "ok" ? "OK" : trigger.lastStatus === "error" ? "Failed" : "Never run"}
          </Badge>
          {trigger.lastRunAt && <p className="text-[11px] text-muted-foreground">{formatUtcShort(trigger.lastRunAt)}</p>}
          {trigger.lastError && (
            <p className="max-w-xs truncate text-[11px] text-destructive" title={trigger.lastError}>
              {trigger.lastError}
            </p>
          )}
        </div>
      </TableCell>
    </TableRow>
  );
}
