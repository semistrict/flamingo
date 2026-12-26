import {
  ExternalLink,
  KeyRound,
  Layers,
  Link2,
  Lock,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";
import {
  isAwsRegistration,
  type ConnectionChange,
  type ConnectionRegistration as Registration,
  type Provider,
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
          {!isAwsRegistration(registration) && registration.probePath && (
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

const AUTH_MODES: Record<Registration["kind"], { label: string; icon: LucideIcon; note?: string }> = {
  oauth2: { label: "OAuth 2.0", icon: ShieldCheck, note: "Each signed-in viewer authorizes their own account." },
  bearer: { label: "Bearer", icon: KeyRound },
  basic: { label: "Basic", icon: Lock },
  header: { label: "Header", icon: KeyRound, note: "Shared organization key that you can approve per database." },
  headers: { label: "Multi-header", icon: Layers },
  query: { label: "Query", icon: Link2 },
  aws_oidc: {
    label: "Keyless (OIDC)",
    icon: ShieldCheck,
    note: "Recommended. Flamingo assumes your IAM role for a few minutes at a time, so there is no key to store or leak.",
  },
  aws_access_key: {
    label: "Access key",
    icon: KeyRound,
    note: "Flamingo stores the key encrypted. It works until you deactivate it in AWS, so replace it regularly.",
  },
};

/** Tabs to pick how a connection authenticates, from the `kinds` its provider supports. */
export function AuthModeSelector({
  kinds: offered,
  isCustomProvider,
  kind,
  onKindChange,
  allowCustomOAuthForRequest,
}: {
  kinds: readonly Registration["kind"][];
  isCustomProvider: boolean;
  kind: Registration["kind"];
  onKindChange: (next: Registration["kind"]) => void;
  allowCustomOAuthForRequest: boolean;
}) {
  if (!offered.length) return null;
  const oauthUnavailable = isCustomProvider && !allowCustomOAuthForRequest;
  const note = isCustomProvider
    ? oauthUnavailable
      ? "Custom OAuth endpoints require a single API hostname. Use Bearer, Basic, Header(s), or Query for multi-host APIs."
      : undefined
    : AUTH_MODES[kind].note;

  return (
    <div className="space-y-1.5">
      <span className="text-sm font-medium">Authentication method</span>
      <Tabs
        value={kind}
        onValueChange={(next) => {
          const picked = offered.find((candidate) => candidate === next);
          if (picked) onKindChange(picked);
        }}
        className="gap-0"
      >
        <TabsList
          className={isCustomProvider ? "flex h-auto w-full flex-wrap justify-start gap-1" : "w-full sm:w-fit"}
        >
          {offered.map((mode) => {
            const { label, icon: Icon } = AUTH_MODES[mode];
            return (
              <TabsTrigger
                key={mode}
                value={mode}
                disabled={mode === "oauth2" && oauthUnavailable}
                className={isCustomProvider ? "px-2.5 py-1 text-xs" : "flex-1 sm:flex-initial"}
              >
                <Icon className="size-3.5" />
                <span>{mode === "header" && !isCustomProvider ? "API Key / Token" : label}</span>
              </TabsTrigger>
            );
          })}
        </TabsList>
      </Tabs>
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
    </div>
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
