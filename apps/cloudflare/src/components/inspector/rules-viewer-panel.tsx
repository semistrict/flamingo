import { useEffect, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { AlertTriangle, CheckCircle2, GitBranch, Loader2, ShieldCheck } from "lucide-react";
import type { ActiveRulesBundle, SecurityAuditReport } from "@flamingo/protocol";
import { CodeFile } from "@/components/code";
import { CopyButton } from "@/components/copy-button";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { runInspectorAudit } from "@/server/inspector-fns.ts";

interface RulesViewerPanelProps {
  databaseId: string;
  rules: ActiveRulesBundle;
}

export function RulesViewerPanel({ databaseId, rules }: RulesViewerPanelProps) {
  const auditFn = useServerFn(runInspectorAudit);
  const [audit, setAudit] = useState<SecurityAuditReport | null>(null);
  const [auditing, setAuditing] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setAuditing(true);
    setAuditError(null);
    void auditFn({ data: { databaseId } })
      .then((res) => {
        if (cancelled) return;
        if (res.ok) setAudit(res.report);
        else setAuditError(res.error);
      })
      .catch((err) => {
        if (!cancelled) setAuditError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setAuditing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [auditFn, databaseId, rules.version]);

  const warningChecks = audit?.checks.filter((c) => c.state === "warn" || c.state === "fail") ?? [];
  const warningCount = warningChecks.length;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <CardTitle className="flex flex-wrap items-center gap-2">
              <ShieldCheck className="size-4 text-primary" />
              <span>Security Rules</span>
              <Badge variant="secondary">v{rules.version}</Badge>
              {auditing ? (
                <Badge variant="outline">
                  <Loader2 className="size-3 animate-spin" />
                  <span>Auditing…</span>
                </Badge>
              ) : audit ? (
                warningCount > 0 ? (
                  <Badge variant="outline" className="border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-200">
                    <AlertTriangle className="size-3" />
                    <span>
                      {warningCount} audit {warningCount === 1 ? "warning" : "warnings"}
                    </span>
                  </Badge>
                ) : (
                  <Badge variant="success">
                    <CheckCircle2 className="size-3" />
                    <span>No audit warnings</span>
                  </Badge>
                )
              ) : null}
            </CardTitle>
            <CardDescription className="flex flex-wrap items-center gap-1.5">
              <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
              <span>
                Read-only view of the deployed <code className="font-mono text-xs">flamingo.rules</code>. Edit{" "}
                <code className="font-mono text-xs">flamingo.rules</code> (and index settings in{" "}
                <code className="font-mono text-xs">flamingo.jsonc</code>) in Git and push to activate changes.
              </span>
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <CopyButton value={rules.rules} label="Copy rules" copiedLabel="Copied" />
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={auditing}
              onClick={async () => {
                setAuditing(true);
                setAuditError(null);
                try {
                  const res = await auditFn({ data: { databaseId } });
                  if (res.ok) setAudit(res.report);
                  else setAuditError(res.error);
                } finally {
                  setAuditing(false);
                }
              }}
            >
              {auditing && <Loader2 className="size-3 animate-spin" />}
              <span>Re-run Audit</span>
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {auditError && (
            <p className="text-xs text-destructive">Security audit failed: {auditError}</p>
          )}
          {warningChecks.length > 0 && (
            <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-100">
              <ul className="space-y-1">
                {warningChecks.map((check, idx) => (
                  <li key={`${check.id}-${idx}`} className="flex items-start gap-2">
                    <span className="font-mono uppercase text-[10px] opacity-80">[{check.state}]</span>
                    <span>{check.warning ?? check.title}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="overflow-hidden rounded-lg border border-border">
            <CodeFile
              fallback={<pre className="overflow-x-auto p-4 font-mono text-xs leading-relaxed">{rules.rules}</pre>}
              path="flamingo.rules"
              text={rules.rules}
            />
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
