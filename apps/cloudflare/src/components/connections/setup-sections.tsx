import {
  ExternalLink,
  KeyRound,
  Layers,
  Link2,
  Lock,
  ShieldCheck,
} from "lucide-react";
import type {
  ConnectionChange,
  ConnectionRegistration as Registration,
  Provider,
} from "@flamingo/protocol";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs";
import { CopyButton } from "../copy-button";
import { ProviderIcon } from "../provider-picker";
import {
  kinds,
  registrationKindLabel,
  requestSummary,
  type AccessRequest,
} from "./connection-helpers";
import { HostChips } from "./shared-ui";

const CALENDAR_MCP_HOST = "calendarmcp.googleapis.com";
const CALENDAR_MCP_GUIDE_URL =
  "https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server";

export function RequestDraftSummary({
  request,
  draft,
  registration,
  matchedProvider,
  kind,
  effectiveHosts,
  draftValuePrefix,
  draftDefaultHeaders,
}: {
  request?: AccessRequest;
  draft?: ConnectionChange;
  registration?: Registration;
  matchedProvider?: Provider;
  kind: Registration["kind"];
  effectiveHosts: readonly string[];
  draftValuePrefix?: string;
  draftDefaultHeaders?: Record<string, string>;
}) {
  return (
    <div className="space-y-3 rounded-xl border border-border/85 bg-muted/25 p-3.5">
      <input type="hidden" name="name" value={draft?.name ?? request?.name ?? ""} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <ProviderIcon provider={matchedProvider} size="md" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono text-sm font-semibold text-foreground">
                {draft?.name ?? request?.name}
              </span>
              {matchedProvider && (
                <Badge variant="secondary" className="text-[11px]">
                  {matchedProvider.name}
                </Badge>
              )}
              <Badge variant="outline" className="text-[11px]">
                {registration ? registrationKindLabel(registration) : kinds[kind]}
              </Badge>
            </div>
            {request && (
              <p className="mt-0.5 text-xs text-muted-foreground">{requestSummary(request)}</p>
            )}
          </div>
        </div>
      </div>

      <div className="space-y-1.5">
        <p className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
          Destination {effectiveHosts.length === 1 ? "host" : `hosts (${effectiveHosts.length})`}
        </p>
        <HostChips hosts={effectiveHosts} />
      </div>

      {draft && registration && (
        <div className="space-y-2 border-t border-border/70 pt-2.5 text-xs text-muted-foreground">
          <p className="text-foreground/90">
            Confirm these validated setup link settings before entering your secret.
          </p>
          {(registration.kind === "header" || registration.kind === "query") && (
            <div className="flex flex-wrap items-center gap-2">
              <span>
                {registration.kind === "header" ? "Header" : "Query param"}:{" "}
                <code className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-foreground">
                  {registration.field}
                </code>
              </span>
              {draftValuePrefix && (
                <span>
                  Prefix:{" "}
                  <code className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-foreground">
                    {draftValuePrefix}
                  </code>
                </span>
              )}
            </div>
          )}
          {registration.kind === "headers" && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span>Headers:</span>
              {registration.fields.map((f) => (
                <code
                  key={f}
                  className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-foreground"
                >
                  {f}
                </code>
              ))}
            </div>
          )}
          {registration.kind !== "aws_oidc" && registration.probePath && (
            <div>
              Test probe:{" "}
              <code className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-foreground">
                GET {registration.probePath}
              </code>
            </div>
          )}
          {draftDefaultHeaders && Object.keys(draftDefaultHeaders).length > 0 && (
            <div className="space-y-1">
              <p className="font-medium text-foreground/80">Default headers:</p>
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(draftDefaultHeaders).map(([k, v]) => (
                  <code
                    key={k}
                    className="rounded border border-border/70 bg-background/80 px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                  >
                    {k}: {v}
                  </code>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function AuthModeSelector({
  canSwitchCatalogMode,
  canSwitchCustomMode,
  hasMatchedProvider,
  kind,
  onKindChange,
  isOAuth,
  allowCustomOAuthForRequest,
}: {
  canSwitchCatalogMode: boolean;
  canSwitchCustomMode: boolean;
  hasMatchedProvider: boolean;
  kind: Registration["kind"];
  onKindChange: (next: Registration["kind"]) => void;
  isOAuth: boolean;
  allowCustomOAuthForRequest: boolean;
}) {
  return (
    <>
      {canSwitchCatalogMode && hasMatchedProvider && (
        <div className="space-y-1.5">
          <span className="text-sm font-medium">Authentication method</span>
          <Tabs
            value={kind}
            onValueChange={(next) => {
              if (next === "oauth2" || next === "header") onKindChange(next);
            }}
            className="gap-0"
          >
            <TabsList className="w-full sm:w-fit">
              <TabsTrigger value="oauth2" className="flex-1 sm:flex-initial">
                <ShieldCheck className="size-3.5" />
                <span>OAuth 2.0</span>
              </TabsTrigger>
              <TabsTrigger value="header" className="flex-1 sm:flex-initial">
                <KeyRound className="size-3.5" />
                <span>API Key / Token</span>
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <p className="text-xs text-muted-foreground">
            {isOAuth
              ? "Each signed-in viewer authorizes their own account."
              : "Shared organization key that you can approve per database."}
          </p>
        </div>
      )}

      {canSwitchCustomMode && (
        <div className="space-y-1.5">
          <span className="text-sm font-medium">Authentication method</span>
          <Tabs
            value={kind}
            onValueChange={(next) => {
              if (
                next === "bearer" ||
                next === "basic" ||
                next === "header" ||
                next === "headers" ||
                next === "query" ||
                next === "oauth2"
              ) {
                onKindChange(next);
              }
            }}
            className="gap-0"
          >
            <TabsList className="flex h-auto w-full flex-wrap justify-start gap-1">
              <TabsTrigger value="bearer" className="px-2.5 py-1 text-xs">
                <KeyRound className="size-3.5" />
                <span>Bearer</span>
              </TabsTrigger>
              <TabsTrigger value="basic" className="px-2.5 py-1 text-xs">
                <Lock className="size-3.5" />
                <span>Basic</span>
              </TabsTrigger>
              <TabsTrigger value="header" className="px-2.5 py-1 text-xs">
                <KeyRound className="size-3.5" />
                <span>Header</span>
              </TabsTrigger>
              <TabsTrigger value="headers" className="px-2.5 py-1 text-xs">
                <Layers className="size-3.5" />
                <span>Multi-header</span>
              </TabsTrigger>
              <TabsTrigger value="query" className="px-2.5 py-1 text-xs">
                <Link2 className="size-3.5" />
                <span>Query</span>
              </TabsTrigger>
              <TabsTrigger
                value="oauth2"
                disabled={!allowCustomOAuthForRequest}
                className="px-2.5 py-1 text-xs"
              >
                <ShieldCheck className="size-3.5" />
                <span>OAuth 2.0</span>
              </TabsTrigger>
            </TabsList>
          </Tabs>
          {!allowCustomOAuthForRequest && (
            <p className="text-xs text-muted-foreground">
              Custom OAuth endpoints require a single API hostname. Use Bearer, Basic, Header(s), or Query for multi-host APIs.
            </p>
          )}
        </div>
      )}
    </>
  );
}

export function GuidedSetupStepsPanel({
  isInteractive,
  setupSteps,
  setupUrl,
  setupCtaLabel,
  effectiveHosts,
  callbackUrl,
}: {
  isInteractive: boolean;
  setupSteps?: readonly string[];
  setupUrl?: string;
  setupCtaLabel?: string;
  effectiveHosts: readonly string[];
  callbackUrl: string;
}) {
  if (!isInteractive && !setupSteps && !setupUrl) return null;

  const includesCalendarMcp = effectiveHosts.includes(CALENDAR_MCP_HOST);

  return (
    <div className="space-y-3 rounded-xl border border-border/85 bg-muted/30 p-3.5 text-sm">
      {setupSteps && setupSteps.length > 0 && (
        <ol className="space-y-1.5 text-xs leading-relaxed text-foreground/90">
          {setupSteps.map((step, index) => (
            <li key={step} className="flex items-start gap-2">
              <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-primary/15 font-mono text-[10px] font-semibold text-primary">
                {index + 1}
              </span>
              <span>{step}</span>
            </li>
          ))}
        </ol>
      )}

      {(setupUrl || includesCalendarMcp) && (
        <div className="flex flex-wrap items-center gap-2">
          {setupUrl && (
            <Button
              size="sm"
              variant="outline"
              nativeButton={false}
              render={<a href={setupUrl} target="_blank" rel="noopener noreferrer" />}
            >
              <span>{setupCtaLabel}</span>
              <ExternalLink className="size-3.5" />
            </Button>
          )}
          {includesCalendarMcp && (
            <Button
              size="sm"
              variant="ghost"
              nativeButton={false}
              render={
                <a href={CALENDAR_MCP_GUIDE_URL} target="_blank" rel="noopener noreferrer" />
              }
            >
              <span>Calendar MCP setup guide</span>
              <ExternalLink className="size-3.5" />
            </Button>
          )}
        </div>
      )}

      {isInteractive && (
        <div className="min-w-0 space-y-1.5 rounded-lg border border-primary/25 bg-background/90 p-2.5">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
              Redirect URI
            </span>
            <CopyButton value={callbackUrl} label="Copy URI" copiedLabel="Copied URI" className="shrink-0" />
          </div>
          <code className="block break-all font-mono text-xs text-foreground">
            {callbackUrl}
          </code>
        </div>
      )}
    </div>
  );
}
