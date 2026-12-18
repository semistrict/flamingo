import { useEffect, useState } from "react";
import {
  ArrowLeft,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  Info,
  KeyRound,
  Link2,
  ShieldCheck,
} from "lucide-react";
import {
  findProviderById,
  matchProviderByHosts,
  type ConnectionChange,
  type ConnectionRegistration as Registration,
  type Provider,
  type ProviderBundle,
} from "@flamingo/protocol";
import type { ConnectionsDashboard } from "@/sites/connections";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import { CopyButton } from "./copy-button";
import {
  getProviderPresentation,
  ProviderIcon,
  ProviderPicker,
} from "./provider-picker";

export type AccessRequest = ConnectionsDashboard["requests"][number];

export const kinds: Record<Registration["kind"], string> = {
  oauth2: "OAuth 2.0",
  header: "Header",
  query: "Query parameter",
};

export const oauth = (kind: Registration["kind"]) => kind === "oauth2";

const CALENDAR_MCP_HOST = "calendarmcp.googleapis.com";
const CALENDAR_MCP_GUIDE_URL =
  "https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server";

export function registrationHosts(registration: Pick<Registration, "host" | "hosts">): string[] {
  return registration.hosts?.length ? [...registration.hosts] : [registration.host];
}

export function providerForRegistration(registration: Registration): Provider | undefined {
  if (registration.preset && registration.preset !== "custom") {
    return findProviderById(registration.preset);
  }
  if (registration.kind === "oauth2") return undefined;
  return matchProviderByHosts(registrationHosts(registration));
}

function humanizeBundleId(id: string): string {
  return id
    .split("-")
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : ""))
    .join(" ");
}

function bundleMatchesRequest(
  bundle: ProviderBundle,
  provider: Provider,
  request: AccessRequest,
): boolean {
  const host = bundle.host ?? provider.hosts[0];
  if (!host || !request.api.hosts.includes(host)) return false;
  if (!bundle.paths.every((path) => request.api.paths.includes(path))) return false;
  if (!bundle.methods.every((method) => request.api.methods.includes(method))) return false;
  const bundleTools = bundle.tools ?? [];
  if (bundleTools.length > 0) {
    if (!bundleTools.every((tool) => request.tools.includes(tool))) return false;
  } else if (request.tools.length > 0) {
    return false;
  }
  if (request.scopes.length > 0 && bundle.scopes.length > 0) {
    if (!bundle.scopes.every((scope) => request.scopes.includes(scope))) return false;
  }
  return true;
}

export function matchRequestBundles(
  request: AccessRequest,
  provider?: Provider,
): Array<{ id: string; label: string }> {
  const matched = provider ?? matchProviderByHosts(request.api.hosts);
  if (!matched || matched.bundles.length === 0) return [];
  const presentation = getProviderPresentation(matched.id);
  return matched.bundles
    .filter((bundle) => bundleMatchesRequest(bundle, matched, request))
    .map((bundle) => ({
      id: bundle.id,
      label: presentation.bundleLabels?.[bundle.id] ?? humanizeBundleId(bundle.id),
    }));
}

export function requestSummary(request: AccessRequest): string {
  const provider = matchProviderByHosts(request.api.hosts);
  const bundles = matchRequestBundles(request, provider);
  if (bundles.length > 0) {
    return bundles.map((b) => b.label).join(" · ");
  }
  return `${request.api.methods.join(", ")} · ${request.api.hosts.join(", ")}`;
}

export function HostChips({ hosts }: { hosts: readonly string[] }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {hosts.map((host) => (
        <code
          key={host}
          className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-background/85 px-2 py-0.5 font-mono text-[11px] text-foreground"
        >
          <Globe className="size-3 shrink-0 text-muted-foreground" />
          <span className="break-all">{host}</span>
        </code>
      ))}
    </div>
  );
}

function classifyPath(path: string): { kind: "exact" | "prefix" | "wildcard"; label: string } {
  if (!path.includes("*")) {
    return { kind: "exact", label: "Exact path" };
  }
  if (path.endsWith("/*") || path === "/*") {
    return { kind: "prefix", label: "Wildcard prefix (*)" };
  }
  return { kind: "wildcard", label: "Wildcard (*)" };
}

export function Permissions({ api }: Pick<AccessRequest, "api">) {
  const { auth } = api;
  if (auth.type !== "connection") return null;
  const matchedProvider = matchProviderByHosts(api.hosts);
  const hasWildcard = api.paths.some((path) => path.includes("*"));

  return (
    <div className="space-y-3 rounded-xl border border-border/85 bg-muted/30 p-3.5 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {matchedProvider && (
            <Badge variant="secondary" className="gap-1.5 py-0.5">
              <ProviderIcon provider={matchedProvider} size="sm" className="size-4 rounded text-[9px]" />
              <span>{matchedProvider.name}</span>
            </Badge>
          )}
          {api.methods.map((method) => (
            <Badge key={method} variant="outline" className="font-mono text-[10px]">
              {method}
            </Badge>
          ))}
        </div>
      </div>

      <div className="space-y-1.5">
        <p className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
          Allowed {api.hosts.length === 1 ? "host" : `hosts (${api.hosts.length})`}
        </p>
        <HostChips hosts={api.hosts} />
      </div>

      <div className="space-y-1.5">
        <p className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
          Allowed paths
        </p>
        <div className="space-y-1.5">
          {api.paths.map((path) => {
            const classification = classifyPath(path);
            return (
              <div
                key={path}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/75 px-2.5 py-1.5"
              >
                <code className="font-mono text-xs text-foreground">{path}</code>
                {classification.kind === "exact" ? (
                  <Badge variant="secondary" className="px-2 py-0 text-[10px]">
                    {classification.label}
                  </Badge>
                ) : (
                  <Badge
                    variant="outline"
                    className="border-amber-500/45 bg-amber-500/12 px-2 py-0 text-[10px] text-amber-800 dark:text-amber-200"
                  >
                    {classification.label}
                  </Badge>
                )}
              </div>
            );
          })}
        </div>
        {hasWildcard && (
          <p className="text-xs text-muted-foreground">
            <code>*</code> matches one path segment. A trailing <code>/*</code> includes the parent path and all subpaths.
          </p>
        )}
      </div>

      <p className="text-xs text-muted-foreground">
        {auth.tools.length
          ? `MCP tools limited to: ${auth.tools.join(", ")} (any arguments).`
          : "Allows any query parameters and request body on the permitted methods and paths."}
      </p>

      {auth.scopes.length > 0 && (
        <div className="space-y-1">
          <p className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
            Requested OAuth scopes
          </p>
          <div className="flex flex-wrap gap-1.5">
            {auth.scopes.map((scope) => (
              <code
                key={scope}
                className="rounded border border-border/75 bg-background/80 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
              >
                {scope}
              </code>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function SecretInput({
  label,
  helperText,
  placeholder,
}: {
  label: string;
  helperText?: string;
  placeholder?: string;
}) {
  const [revealed, setRevealed] = useState(false);

  return (
    <div className="grid gap-1.5">
      <label className="grid gap-1.5 text-sm font-medium">
        <span>{label}</span>
        <div className="relative">
          <Input
            type={revealed ? "text" : "password"}
            name="secret"
            required
            autoComplete="new-password"
            maxLength={8192}
            placeholder={placeholder}
            className="pr-9 font-mono text-xs sm:text-sm"
          />
          <button
            type="button"
            onClick={() => setRevealed((prev) => !prev)}
            aria-label={revealed ? "Hide secret" : "Reveal secret"}
            title={revealed ? "Hide secret" : "Reveal secret"}
            className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {revealed ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
          </button>
        </div>
      </label>
      {helperText && <p className="text-xs text-muted-foreground">{helperText}</p>}
    </div>
  );
}

export interface ConnectionSetupProps {
  request?: AccessRequest;
  draft?: ConnectionChange;
  origin: string;
  /** Controlled provider selection for the 2-step new-connection flow. */
  selectedProvider?: Provider | null;
  onSelectProvider?: (provider: Provider | null) => void;
  existingNames?: ReadonlySet<string>;
}

function defaultKindForProvider(provider: Provider | undefined, requireOAuth: boolean): Registration["kind"] {
  if (requireOAuth) return "oauth2";
  if (provider?.oauth) return "oauth2";
  return "header";
}

function suggestConnectionName(provider: Provider, existingNames?: ReadonlySet<string>): string {
  if (provider.id === "custom") return "";
  if (!existingNames || !existingNames.has(provider.id)) return provider.id;
  for (let i = 2; i < 100; i++) {
    const candidate = `${provider.id}-${i}`;
    if (!existingNames.has(candidate)) return candidate;
  }
  return `${provider.id}-connection`;
}

export function ConnectionSetup({
  request,
  draft,
  origin,
  selectedProvider: controlledProvider,
  onSelectProvider,
  existingNames,
}: ConnectionSetupProps) {
  const [internalProvider, setInternalProvider] = useState<Provider | null>(null);
  const isControlled = controlledProvider !== undefined;
  const pickedProvider = isControlled ? controlledProvider : internalProvider;

  const setPickedProvider = (next: Provider | null) => {
    if (!isControlled) setInternalProvider(next);
    onSelectProvider?.(next);
  };

  const registration = draft?.registration;
  const oauthApp = registration?.kind === "oauth2" ? registration : undefined;
  const fixedHosts = registration
    ? registrationHosts(registration)
    : request
      ? [...request.api.hosts]
      : undefined;

  const matchedProvider = registration
    ? providerForRegistration(registration)
    : request
      ? matchProviderByHosts(request.api.hosts)
      : pickedProvider ?? undefined;

  const isGuidedNewFlow = !request && !draft;

  const requiresOAuth = Boolean(
    registration
      ? registration.kind === "oauth2"
      : request
        ? request.scopes.length > 0 || (matchedProvider && !matchedProvider.service && !!matchedProvider.oauth)
        : matchedProvider && matchedProvider.id !== "custom" && !matchedProvider.service && !!matchedProvider.oauth,
  );

  const [kind, setKind] = useState<Registration["kind"]>(() =>
    registration?.kind ?? defaultKindForProvider(matchedProvider, requiresOAuth),
  );
  const [customPrefix, setCustomPrefix] = useState("");

  // Sync auth mode when switching selected provider in the 2-step flow.
  useEffect(() => {
    if (registration) {
      setKind(registration.kind);
      return;
    }
    if (matchedProvider) {
      setKind(defaultKindForProvider(matchedProvider, requiresOAuth));
    }
    setCustomPrefix("");
  }, [matchedProvider?.id, registration, requiresOAuth]);

  // Step 1: Provider Picker when starting a brand-new connection.
  if (isGuidedNewFlow && !pickedProvider) {
    return <ProviderPicker onSelect={(provider) => setPickedProvider(provider)} />;
  }

  const isCustomProvider = !matchedProvider || matchedProvider.id === "custom";
  const preset = registration
    ? registration.preset ?? ""
    : matchedProvider && matchedProvider.id !== "custom"
      ? matchedProvider.id
      : "";

  const effectiveHosts = fixedHosts ?? (matchedProvider && !isCustomProvider ? [...matchedProvider.hosts] : []);
  const callbackUrl = `${origin}/oauth/apis/callback`;
  const presentation = getProviderPresentation(matchedProvider?.id);

  const isOAuth = oauth(kind);
  const customOAuth = isOAuth && (!preset || preset === "custom");

  // Determine whether the user can switch auth modes.
  const canSwitchCatalogMode = Boolean(
    !registration &&
      matchedProvider &&
      !isCustomProvider &&
      matchedProvider.oauth &&
      matchedProvider.service &&
      !requiresOAuth,
  );
  const canSwitchCustomMode = Boolean(!registration && isCustomProvider && !requiresOAuth);
  const allowCustomOAuthForRequest = !request || request.api.hosts.length === 1;

  // Determine effective valuePrefix (preserving draft registration valuePrefix verbatim!).
  const draftValuePrefix =
    registration && registration.kind !== "oauth2" ? registration.valuePrefix : undefined;
  const inheritedDraftPrefix =
    registration &&
    registration.kind === "header" &&
    registration.valuePrefix === undefined &&
    registration.preset
      ? matchedProvider?.service?.valuePrefix
      : undefined;
  const catalogValuePrefix =
    !registration && !isCustomProvider && kind === "header"
      ? matchedProvider.service?.valuePrefix
      : undefined;
  const effectiveValuePrefix =
    draftValuePrefix ?? inheritedDraftPrefix ?? catalogValuePrefix ?? (customPrefix || undefined);

  const draftDefaultHeaders = registration?.defaultHeaders;
  const automaticHeaders =
    draftDefaultHeaders && Object.keys(draftDefaultHeaders).length > 0
      ? draftDefaultHeaders
      : !isCustomProvider
        ? matchedProvider.defaultHeaders
        : undefined;

  const setupUrl = !isCustomProvider
    ? isOAuth
      ? matchedProvider.setup.oauth
      : matchedProvider.setup.service
    : undefined;

  const setupCtaLabel = !isCustomProvider
    ? isOAuth
      ? presentation.oauthCtaLabel ?? `Open ${matchedProvider.name} OAuth setup`
      : presentation.serviceCtaLabel ?? `Open ${matchedProvider.name} credentials`
    : undefined;

  const setupSteps = !isCustomProvider
    ? isOAuth
      ? presentation.oauthSteps
      : presentation.serviceSteps
    : undefined;

  const includesCalendarMcp = effectiveHosts.includes(CALENDAR_MCP_HOST);
  const fieldResetKey = `${matchedProvider?.id ?? "custom"}:${kind}`;

  const defaultFieldValue = registration
    ? registration.kind === "oauth2"
      ? registration.clientId
      : registration.field
    : !isOAuth && !isCustomProvider && matchedProvider.service
      ? matchedProvider.service.field
      : kind === "header"
        ? "Authorization"
        : "";

  const secretLabel = isOAuth
    ? "Client secret"
    : !isCustomProvider && matchedProvider.service
      ? matchedProvider.service.label
      : kind === "header"
        ? effectiveValuePrefix
          ? "Token / API key"
          : "Header value"
        : "API key";

  return (
    <div className="space-y-4">
      {/* Step 2 Back Navigation & Selected Provider Header */}
      {isGuidedNewFlow && matchedProvider && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/25 px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <ProviderIcon provider={matchedProvider} size="md" />
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold text-foreground">
                {matchedProvider.name}
              </div>
              <p className="truncate text-xs text-muted-foreground">{presentation.tagline}</p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setPickedProvider(null)}
          >
            <ArrowLeft className="size-3.5" />
            <span>Back to providers</span>
          </Button>
        </div>
      )}

      {/* Hidden fields preserving validated registration & multi-host targets */}
      <input type="hidden" name="kind" value={kind} />
      {preset && <input type="hidden" name="preset" value={preset} />}
      {effectiveHosts.map((host) => (
        <input key={host} type="hidden" name="hosts" value={host} />
      ))}
      {!isOAuth && draftValuePrefix !== undefined && (
        <input type="hidden" name="valuePrefix" value={draftValuePrefix} />
      )}
      {!isOAuth && draftValuePrefix === undefined && catalogValuePrefix !== undefined && (
        <input type="hidden" name="valuePrefix" value={catalogValuePrefix} />
      )}
      {!isOAuth && !registration && isCustomProvider && kind === "header" && customPrefix.length > 0 && (
        <input type="hidden" name="valuePrefix" value={customPrefix} />
      )}
      {draftDefaultHeaders && Object.keys(draftDefaultHeaders).length > 0 && (
        <input
          type="hidden"
          name="defaultHeaders"
          value={JSON.stringify(draftDefaultHeaders)}
        />
      )}

      {/* Request or Draft Destination Summary */}
      {(request || draft) ? (
        <div className="space-y-3 rounded-xl border border-border/85 bg-muted/25 p-3.5">
          <input type="hidden" name="name" value={draft?.name ?? request?.name} />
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
                    {kinds[kind]}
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
              {registration.kind !== "oauth2" && (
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
      ) : (
        <div className="space-y-3">
          <label className="grid gap-1.5 text-sm font-medium">
            <span>Connection name</span>
            <Input
              key={matchedProvider?.id ?? "custom"}
              name="name"
              required
              pattern="[a-zA-Z0-9_\-]{1,64}"
              defaultValue={
                matchedProvider ? suggestConnectionName(matchedProvider, existingNames) : ""
              }
              placeholder={
                matchedProvider && !isCustomProvider
                  ? matchedProvider.id
                  : "e.g. billing-api"
              }
            />
            <span className="text-xs font-normal text-muted-foreground">
              Letters, numbers, dashes, and underscores. Databases reference this name in API requests.
            </span>
          </label>

          {/* Show fixed hosts for catalog providers */}
          {!isCustomProvider && effectiveHosts.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-muted-foreground">
                {effectiveHosts.length === 1
                  ? "API hostname"
                  : `Included API hostnames (${effectiveHosts.length})`}
              </p>
              <HostChips hosts={effectiveHosts} />
            </div>
          )}
        </div>
      )}

      {/* Auth Mode Selector (Base UI Tabs) */}
      {canSwitchCatalogMode && matchedProvider && (
        <div className="space-y-1.5">
          <span className="text-sm font-medium">Authentication method</span>
          <Tabs
            value={kind}
            onValueChange={(next) => {
              if (next === "oauth2" || next === "header") setKind(next);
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
              if (next === "oauth2" || next === "header" || next === "query") setKind(next);
            }}
            className="gap-0"
          >
            <TabsList className="w-full sm:w-fit">
              <TabsTrigger
                value="oauth2"
                disabled={!allowCustomOAuthForRequest}
                className="flex-1 sm:flex-initial"
              >
                <ShieldCheck className="size-3.5" />
                <span>OAuth 2.0</span>
              </TabsTrigger>
              <TabsTrigger value="header" className="flex-1 sm:flex-initial">
                <KeyRound className="size-3.5" />
                <span>Header</span>
              </TabsTrigger>
              <TabsTrigger value="query" className="flex-1 sm:flex-initial">
                <Link2 className="size-3.5" />
                <span>Query param</span>
              </TabsTrigger>
            </TabsList>
          </Tabs>
          {!allowCustomOAuthForRequest && (
            <p className="text-xs text-muted-foreground">
              Custom OAuth endpoints require a single API hostname. Use Header or Query param for multi-host custom APIs.
            </p>
          )}
        </div>
      )}

      {/* Custom API Hostname Input */}
      {isGuidedNewFlow && isCustomProvider && (
        <label className="grid gap-1.5 text-sm font-medium">
          <span>{isOAuth ? "API hostname" : "API hostname(s)"}</span>
          <Input
            key={`host:${kind}`}
            name="hosts"
            required
            placeholder={isOAuth ? "api.example.com" : "api.example.com, uploads.example.com"}
            autoComplete="off"
          />
          <span className="text-xs font-normal text-muted-foreground">
            {isOAuth
              ? "Lowercase hostname without https://. Custom OAuth endpoints must share this origin."
              : "Lowercase hostname(s) without https://. Separate multiple hosts with spaces or commas."}
          </span>
        </label>
      )}

      {/* Custom OAuth Endpoints */}
      {customOAuth && (
        <div className="space-y-3 rounded-xl border border-border/80 bg-muted/20 p-3.5">
          <p className="text-xs text-muted-foreground">
            Use HTTPS endpoints on the API host. Without a user info URL, viewers must disconnect before authorizing another account or adding scopes.
          </p>
          {(
            [
              ["authorizeUrl", "Authorization URL", true],
              ["tokenUrl", "Token URL", true],
              ["userInfoUrl", "User info URL (optional)", false],
            ] as const
          ).map(([key, label, required]) => (
            <label key={key} className="grid gap-1.5 text-sm font-medium">
              <span>{label}</span>
              <Input
                type="url"
                name={key}
                required={required}
                defaultValue={oauthApp?.[key]}
                readOnly={!!registration}
                placeholder={`https://api.example.com/oauth/${key === "authorizeUrl" ? "authorize" : key === "tokenUrl" ? "token" : "userinfo"}`}
              />
            </label>
          ))}
          <details className="space-y-2.5 text-sm">
            <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
              User info identity fields (optional)
            </summary>
            <div className="grid gap-2.5 pt-1 sm:grid-cols-2">
              <label className="grid gap-1.5 text-xs font-medium">
                <span>Account identifier field</span>
                <Input
                  name="subjectField"
                  placeholder="sub"
                  defaultValue={oauthApp?.subjectField}
                  readOnly={!!registration}
                />
              </label>
              <label className="grid gap-1.5 text-xs font-medium">
                <span>Display label field</span>
                <Input
                  name="labelField"
                  placeholder="email"
                  defaultValue={oauthApp?.labelField}
                  readOnly={!!registration}
                />
              </label>
            </div>
          </details>
        </div>
      )}

      {/* Provider-Specific Guided Setup Steps, External Deep-Link, & Copyable Redirect URI */}
      {(isOAuth || setupSteps || setupUrl) && (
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

          {isOAuth && (
            <div className="space-y-1.5 rounded-lg border border-primary/25 bg-background/90 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                  Redirect URI
                </span>
                <CopyButton value={callbackUrl} label="Copy URI" copiedLabel="Copied URI" />
              </div>
              <code className="block font-mono text-xs text-foreground [overflow-wrap:anywhere]">
                {callbackUrl}
              </code>
            </div>
          )}
        </div>
      )}

      {/* Credential Identifier (Client ID / Header Name / Query Param Name) */}
      <label className="grid gap-1.5 text-sm font-medium">
        <span>
          {isOAuth ? "Client ID" : kind === "header" ? "Header name" : "Query parameter name"}
        </span>
        <Input
          key={fieldResetKey}
          name={isOAuth ? "clientId" : "field"}
          required
          defaultValue={defaultFieldValue}
          readOnly={Boolean(registration || (!isOAuth && !isCustomProvider && matchedProvider.service))}
          autoComplete="off"
          placeholder={
            isOAuth
              ? "Paste OAuth Client ID"
              : kind === "header"
                ? "Authorization"
                : "api_key"
          }
          className="font-mono text-xs sm:text-sm"
        />
      </label>

      {/* Optional Value Prefix Input for Custom Header Connections */}
      {!registration && isCustomProvider && kind === "header" && (
        <label className="grid gap-1.5 text-sm font-medium">
          <span>Value prefix (optional)</span>
          <Input
            value={customPrefix}
            onChange={(e) => setCustomPrefix(e.target.value)}
            placeholder='e.g. "Bearer " (include trailing space)'
            autoComplete="off"
            className="font-mono text-xs sm:text-sm"
          />
          <span className="text-xs font-normal text-muted-foreground">
            Leave empty to send the secret verbatim, or enter a prefix like <code>Bearer </code>.
          </span>
        </label>
      )}

      {/* Clear Raw-Token UX Banner When valuePrefix Is Active */}
      {!isOAuth && effectiveValuePrefix && (
        <div className="flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
          <Info className="mt-0.5 size-3.5 shrink-0" />
          <span>
            Paste your raw token — Flamingo adds{" "}
            <code className="rounded bg-background/80 px-1 py-0.5 font-mono text-[11px] text-foreground">
              {effectiveValuePrefix}
            </code>{" "}
            automatically.
          </span>
        </div>
      )}

      {/* Automatic Provider Default Headers Note */}
      {!draft && automaticHeaders && Object.keys(automaticHeaders).length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span>Automatic headers:</span>
          {Object.entries(automaticHeaders).map(([k, v]) => (
            <code
              key={k}
              className="rounded border border-border/75 bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] text-foreground/85"
            >
              {k}: {v}
            </code>
          ))}
        </div>
      )}

      {/* Secret Input */}
      <SecretInput
        key={`secret:${fieldResetKey}`}
        label={secretLabel}
        placeholder={
          isOAuth
            ? "Paste OAuth Client Secret"
            : effectiveValuePrefix
              ? "Paste raw token (without prefix)"
              : "Paste secret value"
        }
        helperText={
          !isOAuth && !effectiveValuePrefix && !isCustomProvider && matchedProvider.service
            ? `Sent directly in the ${matchedProvider.service.field} header.`
            : undefined
        }
      />

      <p className="text-xs text-muted-foreground">
        Only you can manage this connection until you add another maintainer.
        {isOAuth && " Each viewer connects their own account."}
      </p>
    </div>
  );
}
