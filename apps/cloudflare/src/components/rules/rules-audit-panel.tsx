import { useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { CheckCircle2, Loader2, ShieldAlert, ShieldCheck } from "lucide-react";
import type { SecurityAuditReport, SecurityCheckItem } from "@flamingo/protocol";
import { runInspectorAudit } from "@/server/inspector-fns.ts";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { toastManager } from "@/components/ui/toast";
import type { JumpToLine } from "./rules-helpers";

const AUDIT_STATE: Record<
  SecurityAuditReport["state"],
  { toast: string; summary: string; alert: "success" | "default" | "destructive" }
> = {
  pass: { toast: "Passed", summary: "All security checks passed", alert: "success" },
  warn: { toast: "Warnings", summary: "Security audit passed with warnings", alert: "default" },
  fail: {
    toast: "Issues found",
    summary: "Security audit flagged potential exposure",
    alert: "destructive",
  },
};

const CHECK_BADGE: Record<SecurityCheckItem["state"], "success" | "secondary" | "destructive"> = {
  pass: "success",
  warn: "secondary",
  fail: "destructive",
};

export interface SecurityAuditPanelProps {
  databaseId: string;
  onJump: JumpToLine;
}

export function SecurityAuditPanel({ databaseId, onJump }: SecurityAuditPanelProps) {
  const runAuditFn = useServerFn(runInspectorAudit);
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<SecurityAuditReport | null>(null);

  async function handleRun() {
    if (running) return;
    setRunning(true);
    try {
      const res = await runAuditFn({ data: { databaseId } });
      if (!res.ok) {
        toastManager.add({ title: "Security audit failed", description: res.error, type: "error" });
        return;
      }
      setReport(res.report);
      toastManager.add({
        title: `Security audit: ${AUDIT_STATE[res.report.state].toast}`,
        type: res.report.state === "fail" ? "error" : "success",
      });
    } finally {
      setRunning(false);
    }
  }

  return (
    <Card className="h-fit">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ShieldCheck className="size-4 text-primary" />
          Security Audit
        </CardTitle>
        <CardDescription>
          Checks the published rules for public writes, public reads, and other risky conditions.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Button variant="outline" onClick={handleRun} disabled={running}>
          {running ? (
            <>
              <Loader2 className="size-4 animate-spin" />
              <span>Auditing…</span>
            </>
          ) : (
            <>
              <ShieldCheck className="size-4" />
              <span>Run Security Audit</span>
            </>
          )}
        </Button>

        {report && (
          <div className="space-y-2.5 pt-1">
            <Alert variant={AUDIT_STATE[report.state].alert}>
              <div className="font-medium">{AUDIT_STATE[report.state].summary}</div>
            </Alert>
            <div className="space-y-2">
              {report.checks.map((check) => (
                <AuditCheck key={check.id} check={check} onJump={onJump} />
              ))}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function AuditCheck({ check, onJump }: { check: SecurityCheckItem; onJump: JumpToLine }) {
  const { line, target } = check;
  return (
    <div className="rounded-lg border border-border bg-background/70 p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-medium text-foreground">
          {check.state === "pass" ? (
            <CheckCircle2 className="size-3.5 text-primary" />
          ) : (
            <ShieldAlert className="size-3.5 text-destructive" />
          )}
          {check.title}
        </span>
        <Badge variant={CHECK_BADGE[check.state]}>{check.state}</Badge>
      </div>
      {(line !== undefined || target) && (
        <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
          {line !== undefined && (
            <button
              type="button"
              onClick={() => onJump(line)}
              className="text-primary hover:underline"
            >
              Line {line}
            </button>
          )}
          {target && <span>Target: {target}</span>}
        </div>
      )}
      {check.warning && <p className="mt-1 text-muted-foreground">{check.warning}</p>}
      {check.solution && (
        <p className="mt-1 font-mono text-[11px] text-primary">Fix: {check.solution}</p>
      )}
    </div>
  );
}
