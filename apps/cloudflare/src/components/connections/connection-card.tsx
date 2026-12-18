import {
  Activity,
  CheckCircle2,
  ExternalLink,
  Info,
  Loader2,
  Trash2,
  Users,
  XCircle,
} from "lucide-react";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { CopyButton } from "../copy-button";
import { ProviderIcon } from "../provider-picker";
import { buildCloudflareCliAgentInstructions } from "./agent-instructions";
import {
  providerForRegistration,
  registrationHosts,
  registrationKindLabel,
} from "./connection-helpers";
import { AwsTrustPolicyPanel, HostChips, Permissions } from "./shared-ui";
import {
  ROW_CLASS,
  SUBTLE_CLASS,
  type Connection,
  type ConnectionAction,
  type ConnectionTestResult,
  type Members,
} from "./panel-shared";

function TestStatusPill({ result }: { result: ConnectionTestResult }) {
  if (result.ok && result.needsUserSignIn) {
    return (
      <div className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
        <Info className="mt-0.5 size-3.5 shrink-0" />
        <span>
          {result.message ??
            "OAuth app saved — connect an account from any granted site to test live calls."}
        </span>
      </div>
    );
  }

  if (result.ok) {
    const latency = typeof result.latencyMs === "number" ? ` · ${result.latencyMs}ms` : "";
    const account = result.account ? ` (Account ${result.account})` : "";
    const text = result.identity
      ? `Connected as ${result.identity}${account}${latency}`
      : result.message
        ? `${result.message}${latency}`
        : `Connected${latency}`;
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="success" className="gap-1.5 py-0.5">
          <CheckCircle2 className="size-3" />
          <span>{text}</span>
        </Badge>
      </div>
    );
  }

  const statusText = result.status ? ` (HTTP ${result.status})` : "";
  const latency = typeof result.latencyMs === "number" ? ` · ${result.latencyMs}ms` : "";
  return (
    <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-200">
      <XCircle className="mt-0.5 size-3.5 shrink-0" />
      <span>
        {result.error ?? "Connection test failed"}
        {statusText}
        {latency}
      </span>
    </div>
  );
}

export interface ConnectionCardProps {
  connection: Connection;
  members: Members;
  orgId: string;
  origin: string;
  busy: boolean;
  testingName: string | null;
  testResult?: ConnectionTestResult;
  onTest: (connection: Connection) => void;
  onAction: (action: ConnectionAction) => void;
  onDelete: (connection: Connection) => void;
}

export function ConnectionCard({
  connection: c,
  members,
  orgId,
  origin,
  busy,
  testingName,
  testResult,
  onTest,
  onAction,
  onDelete,
}: ConnectionCardProps) {
  const matchedProvider = providerForRegistration(c.registration);
  const hosts = registrationHosts(c.registration);
  const isTesting = testingName === c.name;
  const maintainerLabels = members
    .filter((m) => c.maintainers.includes(m.id))
    .map((m) => m.label)
    .join(", ");

  return (
    <Card>
      <CardHeader className="min-w-0 space-y-2.5">
        <div className={ROW_CLASS}>
          <div className="flex min-w-0 items-center gap-2.5">
            <ProviderIcon provider={matchedProvider} size="md" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle className="font-mono text-base [overflow-wrap:anywhere]">
                  {c.name}
                </CardTitle>
                {matchedProvider && (
                  <Badge variant="secondary" className="text-[11px]">
                    {matchedProvider.name}
                  </Badge>
                )}
                <Badge variant="outline" className="text-[11px]">
                  {registrationKindLabel(c.registration)}
                </Badge>
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Maintained by {maintainerLabels || "Organization member"}
              </p>
            </div>
          </div>
          <Badge variant={c.suspended ? "destructive" : "success"}>
            {c.suspended ? "Suspended" : "Active"}
          </Badge>
        </div>

        <HostChips hosts={hosts} />

        {c.registration.kind === "aws_oidc" && (
          <div className="min-w-0 space-y-2.5 pt-1">
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <Badge variant="outline" className="font-mono text-[10px]">
                {c.registration.region}
              </Badge>
              {c.registration.services.map((svc) => (
                <Badge key={svc} variant="secondary" className="font-mono text-[10px]">
                  {svc}
                </Badge>
              ))}
              <code className="break-all rounded border border-border/70 bg-muted/35 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                {c.registration.roleArn}
              </code>
            </div>
            {c.awsOidc && (
              <details className="min-w-0 text-sm">
                <summary className="cursor-pointer text-xs font-medium text-primary hover:underline">
                  View IAM Role Trust Policy &amp; AWS CLI instructions
                </summary>
                <div className="min-w-0 pt-2">
                  <AwsTrustPolicyPanel
                    issuer={c.awsOidc.issuer}
                    subject={c.awsOidc.subject}
                    audience={c.awsOidc.audience}
                    trustPolicyJson={c.awsOidc.trustPolicyJson}
                    roleArn={c.registration.roleArn}
                    connectionName={c.name}
                    region={c.registration.region}
                    services={c.registration.services}
                  />
                </div>
              </details>
            )}
          </div>
        )}
      </CardHeader>

      {testResult && <TestStatusPill result={testResult} />}

      {!c.grants.length ? (
        <p className={SUBTLE_CLASS}>No databases approved yet.</p>
      ) : (
        <div className="space-y-2.5 border-t border-border/75 pt-3">
          {c.grants.map((g) => {
            const siteHref =
              g.siteUrl ?? `/sites/${encodeURIComponent(orgId)}/${encodeURIComponent(g.db)}/`;

            return (
              <div
                key={g.grant_key}
                className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5"
              >
                <div className={ROW_CLASS}>
                  <details className="min-w-0 flex-auto space-y-2.5 text-sm">
                    <summary className="cursor-pointer font-medium [overflow-wrap:anywhere]">
                      {g.title} · <span className="font-mono text-xs">{g.alias}</span>
                      {g.automated && (
                        <Badge variant="outline" className="ml-2 px-1.5 py-0 text-[10px] font-normal">
                          Automation
                        </Badge>
                      )}
                      {!g.current && (
                        <span className="ml-2 text-xs text-muted-foreground">
                          Request unavailable
                        </span>
                      )}
                    </summary>
                    <Permissions api={g.api} />
                    <p className={SUBTLE_CLASS}>
                      {g.automated ? "Automation allowed" : "Personal sessions only"}
                    </p>
                  </details>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {g.hasSite && g.current && !c.suspended && (
                      <Button
                        size="sm"
                        variant="outline"
                        nativeButton={false}
                        render={<a href={siteHref} />}
                      >
                        <span>Open site</span>
                        <ExternalLink className="size-3.5" />
                      </Button>
                    )}
                    {c.manages && (
                      <Button
                        disabled={busy}
                        size="sm"
                        variant="ghost"
                        onClick={() => onAction({ action: "revoke", connection: c, grant: g })}
                      >
                        Revoke
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/75 pt-3">
        <div className="flex flex-wrap items-center gap-2">
          {c.manages && !c.suspended && (
            <Button
              disabled={busy || Boolean(testingName)}
              size="sm"
              variant="outline"
              onClick={() => onTest(c)}
            >
              {isTesting ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Activity className="size-3.5" />
              )}
              <span>{isTesting ? "Testing…" : "Test"}</span>
            </Button>
          )}
          {c.manages && (
            <>
              <Button
                disabled={busy}
                size="sm"
                variant="outline"
                onClick={() => onAction({ action: "maintainers", connection: c })}
              >
                <Users className="size-3.5" />
                <span>Maintainers</span>
              </Button>
              {c.registration.kind !== "aws_oidc" && (
                <Button
                  disabled={busy}
                  size="sm"
                  variant="outline"
                  onClick={() => onAction({ action: "rotate", connection: c })}
                >
                  Replace secret
                </Button>
              )}
              {matchedProvider?.id === "cloudflare" && (
                <CopyButton
                  size="sm"
                  value={buildCloudflareCliAgentInstructions({
                    connectionName: c.name,
                    mode: c.registration.kind === "oauth2" ? "oauth" : "service",
                    origin,
                    accountHint: testResult?.account,
                    isRotation: true,
                  })}
                  label="Copy agent instructions"
                  copiedLabel="Copied instructions"
                />
              )}
            </>
          )}
          {(!c.suspended || c.manages) && (
            <Button
              disabled={busy}
              size="sm"
              variant="ghost"
              onClick={() =>
                onAction({ action: c.suspended ? "resume" : "suspend", connection: c })
              }
            >
              {c.suspended ? "Resume" : "Suspend"}
            </Button>
          )}
        </div>

        {c.manages && (
          <Button
            disabled={busy}
            size="sm"
            variant="ghost"
            className="text-rose-700 hover:bg-destructive/15 hover:text-rose-700 dark:text-rose-300 dark:hover:text-rose-200"
            onClick={() => onDelete(c)}
          >
            <Trash2 className="size-3.5" />
            <span>Delete</span>
          </Button>
        )}
      </div>
    </Card>
  );
}
