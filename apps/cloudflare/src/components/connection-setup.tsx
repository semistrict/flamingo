import { useEffect, useState } from "react";
import { ArrowLeft } from "lucide-react";
import {
  awsOidcDerivedHosts,
  matchProviderByHosts,
  type AwsOidcServiceId,
  type ConnectionChange,
  type ConnectionRegistration as Registration,
  type DiscoveredOAuthMetadata,
  type OAuthGrantType,
  type Provider,
} from "@flamingo/protocol";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { CopyButton } from "./copy-button";
import { ProviderIcon, ProviderPicker } from "./provider-picker";
import {
  buildAwsCliAgentInstructions,
  buildCloudflareCliAgentInstructions,
  type AwsCliAgentInstructionsInput,
  type CloudflareCliAgentInstructionsInput,
} from "./connections/agent-instructions";
import { AwsOidcFields } from "./connections/aws-oidc-fields";
import {
  AWS_REGION_OPTIONS,
  defaultKindForProvider,
  deriveConnectionSetupFields,
  inferAwsRegionFromHosts,
  inferAwsServicesFromHosts,
  isInteractiveOAuth,
  kinds,
  matchRequestBundles,
  oauth,
  providerForRegistration,
  registrationHosts,
  registrationKindLabel,
  requestSummary,
  suggestConnectionName,
  type AccessRequest,
} from "./connections/connection-helpers";
import { OAuthFields } from "./connections/oauth-fields";
import {
  BasicSecretInputs,
  CredentialFieldsSection,
  MultiHeaderSecretInputs,
  SecretInput,
} from "./connections/secret-inputs";
import {
  AuthModeSelector,
  GuidedSetupStepsPanel,
  RequestDraftSummary,
} from "./connections/setup-sections";
import {
  AwsTrustPolicyPanel,
  CloudflareAgentInstructionsBanner,
  HostChips,
  Permissions,
} from "./connections/shared-ui";

export {
  AWS_REGION_OPTIONS,
  AwsTrustPolicyPanel,
  BasicSecretInputs,
  buildAwsCliAgentInstructions,
  buildCloudflareCliAgentInstructions,
  CloudflareAgentInstructionsBanner,
  CopyButton,
  HostChips,
  isInteractiveOAuth,
  kinds,
  matchRequestBundles,
  MultiHeaderSecretInputs,
  oauth,
  Permissions,
  providerForRegistration,
  registrationHosts,
  registrationKindLabel,
  requestSummary,
  SecretInput,
  type AccessRequest,
  type AwsCliAgentInstructionsInput,
  type CloudflareCliAgentInstructionsInput,
};

export interface ConnectionSetupProps {
  request?: AccessRequest;
  draft?: ConnectionChange;
  origin: string;
  orgId?: string;
  workloadIssuer?: string;
  /** Controlled provider selection for the 2-step new-connection flow. */
  selectedProvider?: Provider | null;
  onSelectProvider?: (provider: Provider | null) => void;
  existingNames?: ReadonlySet<string>;
  onDiscoverIssuer?: (issuer: string) => Promise<DiscoveredOAuthMetadata>;
}

export function ConnectionSetup({
  request,
  draft,
  origin,
  orgId,
  workloadIssuer,
  selectedProvider: controlledProvider,
  onSelectProvider,
  existingNames,
  onDiscoverIssuer,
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
  const awsDraft = registration?.kind === "aws_oidc" ? registration : undefined;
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
        ? request.scopes.length > 0 || (matchedProvider && !matchedProvider.service && !matchedProvider.awsOidc && !!matchedProvider.oauth)
        : matchedProvider && matchedProvider.id !== "custom" && !matchedProvider.service && !matchedProvider.awsOidc && !!matchedProvider.oauth,
  );

  const [kind, setKind] = useState<Registration["kind"]>(() =>
    registration?.kind ?? defaultKindForProvider(matchedProvider, requiresOAuth),
  );
  const [connectionName, setConnectionName] = useState(
    () =>
      draft?.name ??
      request?.name ??
      (matchedProvider ? suggestConnectionName(matchedProvider, existingNames) : ""),
  );
  const [awsRegion, setAwsRegion] = useState(
    () => awsDraft?.region ?? inferAwsRegionFromHosts(request?.api.hosts),
  );
  const [awsServices, setAwsServices] = useState<AwsOidcServiceId[]>(
    () => (awsDraft ? [...awsDraft.services] : inferAwsServicesFromHosts(request?.api.hosts)),
  );
  const [customPrefix, setCustomPrefix] = useState("");
  const [grantType, setGrantType] = useState<OAuthGrantType>(
    () => oauthApp?.grantType ?? "authorization_code",
  );
  const [resetToken, setResetToken] = useState(0);

  // Sync auth mode when switching selected provider in the 2-step flow.
  useEffect(() => {
    setConnectionName(
      draft?.name ??
        request?.name ??
        (matchedProvider ? suggestConnectionName(matchedProvider, existingNames) : ""),
    );
    if (registration) {
      setKind(registration.kind);
      if (registration.kind === "oauth2") {
        setGrantType(registration.grantType ?? "authorization_code");
      } else if (registration.kind === "aws_oidc") {
        setAwsRegion(registration.region);
        setAwsServices([...registration.services]);
      }
      return;
    }
    if (matchedProvider) {
      setKind(defaultKindForProvider(matchedProvider, requiresOAuth));
    }
    setAwsRegion(inferAwsRegionFromHosts(request?.api.hosts));
    setAwsServices(inferAwsServicesFromHosts(request?.api.hosts));
    setCustomPrefix("");
    setGrantType("authorization_code");
    setResetToken((prev) => prev + 1);
  }, [draft?.name, matchedProvider?.id, registration, request?.api.hosts, request?.name, requiresOAuth]);

  // Step 1: Provider Picker when starting a brand-new connection.
  if (isGuidedNewFlow && !pickedProvider) {
    return <ProviderPicker onSelect={(provider) => setPickedProvider(provider)} />;
  }

  const effectiveWorkloadIssuer = (workloadIssuer || origin).replace(/\/+$/, "");
  const isCustomProvider = !matchedProvider || matchedProvider.id === "custom";
  const isAwsOidcKind = kind === "aws_oidc";
  const preset = registration
    ? registration.preset ?? ""
    : matchedProvider && matchedProvider.id !== "custom"
      ? matchedProvider.id
      : "";

  const derivedAwsHosts = isAwsOidcKind ? awsOidcDerivedHosts(awsRegion, awsServices) : [];
  const effectiveHosts = isAwsOidcKind
    ? fixedHosts ?? derivedAwsHosts
    : fixedHosts ?? (matchedProvider && !isCustomProvider ? [...matchedProvider.hosts] : []);
  const callbackUrl = `${origin}/oauth/apis/callback`;

  const isOAuth = oauth(kind);
  const customOAuth = isOAuth && (!preset || preset === "custom");
  const isClientCreds = customOAuth && grantType === "client_credentials";
  const isInteractive = isOAuth && !isClientCreds;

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
  const fieldResetKey = `${matchedProvider?.id ?? "custom"}:${kind}:${grantType}`;

  const {
    presentation,
    draftValuePrefix,
    catalogValuePrefix,
    effectiveValuePrefix,
    draftDefaultHeaders,
    automaticHeaders,
    setupUrl,
    setupCtaLabel,
    setupSteps,
    defaultFieldValue,
    secretLabel,
  } = deriveConnectionSetupFields({
    registration,
    matchedProvider,
    kind,
    isCustomProvider,
    isAwsOidcKind,
    isOAuth,
    customPrefix,
  });

  return (
    <div className="min-w-0 space-y-4">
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
      {!isAwsOidcKind && effectiveHosts.map((host) => (
        <input key={host} type="hidden" name="hosts" value={host} />
      ))}
      {!isOAuth && !isAwsOidcKind && draftValuePrefix !== undefined && (
        <input type="hidden" name="valuePrefix" value={draftValuePrefix} />
      )}
      {!isOAuth && !isAwsOidcKind && draftValuePrefix === undefined && catalogValuePrefix !== undefined && (
        <input type="hidden" name="valuePrefix" value={catalogValuePrefix} />
      )}
      {!isOAuth && !isAwsOidcKind && !registration && isCustomProvider && kind === "header" && customPrefix.length > 0 && (
        <input type="hidden" name="valuePrefix" value={customPrefix} />
      )}
      {draftDefaultHeaders && Object.keys(draftDefaultHeaders).length > 0 && (
        <input
          type="hidden"
          name="defaultHeaders"
          value={JSON.stringify(draftDefaultHeaders)}
        />
      )}
      {registration && registration.kind !== "aws_oidc" && registration.probePath && (
        <input type="hidden" name="probePath" value={registration.probePath} />
      )}

      {/* Request or Draft Destination Summary */}
      {(request || draft) ? (
        <RequestDraftSummary
          request={request}
          draft={draft}
          registration={registration}
          matchedProvider={matchedProvider}
          kind={kind}
          effectiveHosts={effectiveHosts}
          draftValuePrefix={draftValuePrefix}
          draftDefaultHeaders={draftDefaultHeaders}
        />
      ) : (
        <div className="min-w-0 space-y-3">
          <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium">
            <span>Connection name</span>
            <Input
              key={matchedProvider?.id ?? "custom"}
              name="name"
              required
              pattern="[a-zA-Z0-9_\-]{1,64}"
              value={connectionName}
              onChange={(e) => setConnectionName(e.target.value)}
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
          {!isCustomProvider && !isAwsOidcKind && effectiveHosts.length > 0 && (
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
      <AuthModeSelector
        canSwitchCatalogMode={canSwitchCatalogMode}
        canSwitchCustomMode={canSwitchCustomMode}
        hasMatchedProvider={Boolean(matchedProvider)}
        kind={kind}
        onKindChange={setKind}
        isOAuth={isOAuth}
        allowCustomOAuthForRequest={allowCustomOAuthForRequest}
      />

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
              ? "Lowercase hostname without https://. Endpoints must share this origin or your discovered OIDC issuer."
              : "Lowercase hostname(s) without https://. Separate multiple hosts with spaces or commas."}
          </span>
        </label>
      )}

      {/* Custom OAuth 2.0 / OIDC Configuration */}
      {customOAuth && (
        <OAuthFields
          oauthApp={oauthApp}
          readOnly={Boolean(registration)}
          grantType={grantType}
          onGrantTypeChange={setGrantType}
          onDiscoverIssuer={onDiscoverIssuer}
          resetToken={resetToken}
        />
      )}

      {/* Provider-Specific Guided Setup Steps, External Deep-Link, & Copyable Redirect URI */}
      <GuidedSetupStepsPanel
        isInteractive={isInteractive}
        setupSteps={setupSteps}
        setupUrl={setupUrl}
        setupCtaLabel={setupCtaLabel}
        effectiveHosts={effectiveHosts}
        callbackUrl={callbackUrl}
      />

      {/* Cloudflare CLI / OAuth Agent Instructions Toolbar */}
      {matchedProvider?.id === "cloudflare" && (
        <CloudflareAgentInstructionsBanner
          connectionName={draft?.name ?? request?.name ?? connectionName}
          mode={isOAuth ? "oauth" : "service"}
          origin={origin}
          scopes={request?.scopes}
        />
      )}

      {/* Keyless AWS OIDC Configuration */}
      {isAwsOidcKind && (
        <AwsOidcFields
          awsDraft={awsDraft}
          readOnly={Boolean(registration)}
          region={awsRegion}
          onRegionChange={setAwsRegion}
          services={awsServices}
          onServicesChange={setAwsServices}
          derivedAwsHosts={derivedAwsHosts}
          effectiveWorkloadIssuer={effectiveWorkloadIssuer}
          orgId={orgId}
          connectionName={draft?.name ?? request?.name ?? connectionName}
          resetToken={resetToken}
        />
      )}

      {/* Credential Identifier, Prefix Banner, Default Headers, & Secret Inputs */}
      <CredentialFieldsSection
        registration={registration}
        matchedProvider={matchedProvider}
        isCustomProvider={isCustomProvider}
        isOAuth={isOAuth}
        isAwsOidcKind={isAwsOidcKind}
        kind={kind}
        fieldResetKey={fieldResetKey}
        defaultFieldValue={defaultFieldValue}
        customPrefix={customPrefix}
        onCustomPrefixChange={setCustomPrefix}
        effectiveValuePrefix={effectiveValuePrefix}
        hasDraft={Boolean(draft)}
        automaticHeaders={automaticHeaders}
        secretLabel={secretLabel}
      />

      {/* Optional Host-Pinned Test Probe Path for Custom Connections */}
      {!registration && isCustomProvider && (
        <label className="grid gap-1.5 text-sm font-medium">
          <span>Test probe path (optional)</span>
          <Input
            name="probePath"
            placeholder="/v1/me or /health"
            autoComplete="off"
            className="font-mono text-xs sm:text-sm"
          />
          <span className="text-xs font-normal text-muted-foreground">
            Relative GET path on the primary API host used when clicking Test.
          </span>
        </label>
      )}

      <p className="text-xs text-muted-foreground">
        Only you can manage this connection until you add another maintainer.
        {isInteractive && " Each viewer connects their own account."}
        {isClientCreds && " Machine tokens are cached per org and refreshed automatically."}
        {isAwsOidcKind && " Ephemeral STS credentials are cached per org and auto-refreshed before expiry."}
      </p>
    </div>
  );
}
