import {
  Activity,
  CheckCircle2,
  ExternalLink,
  Info,
  Loader2,
  ShieldCheck,
  Trash2,
  Users,
  X,
  XCircle,
} from "lucide-react";
import {
  findProviderResourceType,
  type GrantedResource,
  type Provider,
} from "@flamingo/protocol";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { CopyButton } from "../copy-button";
import { ProviderIcon } from "../provider-picker";
import { buildCloudflareCliAgentInstructions } from "./agent-instructions";
import {
  isInteractiveOAuth,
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
  type ConnectionGrant,
  type ConnectionTestResult,
  type GrantResourceUpdateRequest,
  type Members,
} from "./panel-shared";

function resourceKindLabel(provider: Provider | undefined, kind: string): string {
  const catalogType = provider ? findProviderResourceType(provider.id, kind) : null;
  if (catalogType) return catalogType.label;
  const humanized = kind.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return humanized ? humanized.charAt(0).toUpperCase() + humanized.slice(1) : kind;
}

function groupResourcesByKind(
  resources: readonly GrantedResource[],
): Array<{ kind: string; items: GrantedResource[] }> {
  const grouped = new Map<string, GrantedResource[]>();
  for (const item of resources) {
    const bucket = grouped.get(item.kind);
    if (bucket) bucket.push(item);
    else grouped.set(item.kind, [item]);
  }
  return [...grouped.entries()].map(([kind, items]) => ({ kind, items }));
}

function GrantedResourcesList({
  connection,
  grant,
  provider,
  canEdit,
  isOrgCeiling,
  disabled,
  updatingKey,
  onUpdateGrantResources,
}: {
  connection: Connection;
  grant: ConnectionGrant;
  provider: Provider | undefined;
  canEdit: boolean;
  isOrgCeiling: boolean;
  disabled: boolean;
  updatingKey: string | null;
  onUpdateGrantResources?: (req: GrantResourceUpdateRequest) => void;
}) {
  const groups = groupResourcesByKind(grant.resources);
  if (groups.length === 0) return null;

  return (
    <div className="min-w-0 space-y-2 border-t border-border/60 pt-2.5">
      <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
        <ShieldCheck className="size-3.5 shrink-0 text-primary" />
        <span>Approved resources</span>
        {isOrgCeiling && (
          <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-normal">
            Org ceiling
          </Badge>
        )}
      </div>

      <div className="min-w-0 space-y-2">
        {groups.map(({ kind, items }) => {
          const kindLabel = resourceKindLabel(provider, kind);
          const groupKey = `${grant.grant_key}:${kind}`;
          const isUpdatingGroup = updatingKey === groupKey;
          const groupDisabled = disabled || Boolean(updatingKey);

          return (
            <div key={kind} className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {kindLabel}
                  <span className="ml-1 font-mono text-[10px] opacity-75">({items.length})</span>
                </span>
                {canEdit && onUpdateGrantResources && (
                  <button
                    type="button"
                    disabled={groupDisabled}
                    onClick={() =>
                      onUpdateGrantResources({
                        connection,
                        grant,
                        kind,
                        kindLabel,
                        resources: [],
                        clear: true,
                      })
                    }
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                  >
                    {isUpdatingGroup && <Loader2 className="size-3 animate-spin" />}
                    <span>Clear {kindLabel.toLowerCase()} limit</span>
                  </button>
                )}
              </div>

              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                {items.map((resource) => {
                  const displayLabel = resource.label?.trim() || resource.id;
                  const remaining = items.filter((item) => item.id !== resource.id);
                  return (
                    <span
                      key={resource.id}
                      title={resource.id}
                      className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border border-border/80 bg-background/80 px-2 py-0.5 text-xs text-foreground"
                    >
                      <span className="min-w-0 break-all font-mono text-[11px]">
                        {displayLabel}
                      </span>
                      {canEdit && onUpdateGrantResources && (
                        <button
                          type="button"
                          disabled={groupDisabled}
                          aria-label={`Remove ${displayLabel}`}
                          onClick={() =>
                            onUpdateGrantResources({
                              connection,
                              grant,
                              kind,
                              kindLabel,
                              resources: remaining,
                              clear: remaining.length === 0,
                              removedLabel: displayLabel,
                            })
                          }
                          className="ml-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive disabled:pointer-events-none disabled:opacity-50"
                        >
                          <X className="size-3" />
                        </button>
                      )}
                    </span>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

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
  updatingResourceKey?: string | null;
  onTest: (connection: Connection) => void;
  onAction: (action: ConnectionAction) => void;
  onDelete: (connection: Connection) => void;
  onUpdateGrantResources?: (req: GrantResourceUpdateRequest) => void;
}

export function ConnectionCard({
  connection: c,
  members,
  orgId,
  origin,
  busy,
  testingName,
  testResult,
  updatingResourceKey = null,
  onTest,
  onAction,
  onDelete,
  onUpdateGrantResources,
}: ConnectionCardProps) {
  const matchedProvider = providerForRegistration(c.registration);
  const hosts = registrationHosts(c.registration);
  const isTesting = testingName === c.name;
  const interactiveOAuth = isInteractiveOAuth(c.registration);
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
            const canEditGrantResources = Boolean(
              c.manages && g.current && !c.suspended && !interactiveOAuth && onUpdateGrantResources,
            );

            return (
              <div
                key={g.grant_key}
                className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5"
              >
                <div className={ROW_CLASS}>
                  <details className="min-w-0 flex-auto space-y-2.5 text-sm">
                    <summary className="cursor-pointer font-medium [overflow-wrap:anywhere]">
                      {g.title} · <span className="font-mono text-xs">{g.alias}</span>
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

                {g.resources.length > 0 && (
                  <GrantedResourcesList
                    connection={c}
                    grant={g}
                    provider={matchedProvider}
                    canEdit={canEditGrantResources}
                    isOrgCeiling={interactiveOAuth}
                    disabled={busy}
                    updatingKey={updatingResourceKey}
                    onUpdateGrantResources={onUpdateGrantResources}
                  />
                )}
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
