import {
  CheckCircle2,
  FlaskConical,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Trash2,
  XCircle,
} from "lucide-react";
import { findProviderById, type PersonalConnectionSummary } from "@flamingo/protocol";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { placementLabel, type TestResult } from "./helpers";

interface PersonalConnectionRowProps {
  connection: PersonalConnectionSummary;
  busy: boolean;
  testResult?: TestResult;
  isTesting: boolean;
  revokingKey: string | null;
  onTest: (conn: PersonalConnectionSummary) => void;
  onRotate: (conn: PersonalConnectionSummary) => void;
  onDelete: (conn: PersonalConnectionSummary) => void;
  onRevokeGrant: (connName: string, databaseId: string, apiAlias: string) => void;
}

export function PersonalConnectionRow({
  connection: conn,
  busy,
  testResult: test,
  isTesting,
  revokingKey,
  onTest,
  onRotate,
  onDelete,
  onRevokeGrant,
}: PersonalConnectionRowProps) {
  const provider = conn.preset ? findProviderById(conn.preset) : undefined;

  return (
    <div className="space-y-3 rounded-xl border border-border bg-background/60 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-foreground">{provider?.name ?? conn.name}</span>
            <Badge variant="secondary" className="font-mono text-[11px]">
              {conn.name}
            </Badge>
            {conn.label && (
              <Badge variant="outline" className="text-[11px]">
                {conn.label}
              </Badge>
            )}
            <Badge variant="outline" className="text-[11px] text-muted-foreground">
              {placementLabel(conn.placement)}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <ShieldCheck className="size-3.5 text-primary" />
            <span>Pinned hosts:</span>
            {conn.hosts.map((host) => (
              <code
                key={host}
                className="rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground"
              >
                {host}
              </code>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            disabled={busy || isTesting}
            onClick={() => onTest(conn)}
          >
            {isTesting ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <FlaskConical className="size-3.5" />
            )}
            <span>Test</span>
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => onRotate(conn)}>
            <RefreshCw className="size-3.5" />
            <span>Rotate</span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            className="text-destructive hover:text-destructive"
            onClick={() => onDelete(conn)}
          >
            <Trash2 className="size-3.5" />
            <span>Delete</span>
          </Button>
        </div>
      </div>

      {test && (
        <div
          className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
            test.ok
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : "border-destructive/35 bg-destructive/10 text-destructive"
          }`}
        >
          {test.ok ? (
            <CheckCircle2 className="size-3.5 shrink-0" />
          ) : (
            <XCircle className="size-3.5 shrink-0" />
          )}
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {test.ok
              ? `Verified${test.identity ? ` as ${test.identity}` : ""}${test.latencyMs !== undefined ? ` (${test.latencyMs}ms)` : ""}.`
              : (test.error ?? "Verification failed.")}
          </span>
        </div>
      )}

      <div className="space-y-1.5 border-t border-border/70 pt-2.5">
        <p className="text-xs font-medium text-muted-foreground">
          Approved databases ({conn.grants.length})
        </p>
        {conn.grants.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            Not approved for any database yet. You will be prompted before any app can use this
            token.
          </p>
        ) : (
          <div className="divide-y divide-border/60 rounded-lg border border-border/80 bg-card/50">
            {conn.grants.map((grant) => {
              const key = `${conn.name}:${grant.databaseId}:${grant.apiAlias}`;
              const isRevoking = revokingKey === key;
              return (
                <div
                  key={key}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-medium text-foreground">
                      {grant.databaseName ?? grant.databaseId}
                      {grant.apiAlias && grant.apiAlias !== conn.name && (
                        <>
                          {" "}
                          <span className="font-mono text-[11px] text-muted-foreground">
                            ({grant.apiAlias})
                          </span>
                        </>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                      <span>Host-pinned:</span>
                      <span className="font-mono [overflow-wrap:anywhere]">
                        {grant.hosts.join(", ")}
                      </span>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy || isRevoking}
                    onClick={() => onRevokeGrant(conn.name, grant.databaseId, grant.apiAlias)}
                  >
                    {isRevoking ? <Loader2 className="size-3 animate-spin" /> : <span>Revoke</span>}
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
