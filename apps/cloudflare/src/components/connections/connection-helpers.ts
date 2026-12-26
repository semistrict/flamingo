import {
  findProviderById,
  isAwsRegistration,
  matchProviderByHosts,
  type ConnectionRegistration as Registration,
  type Provider,
} from "@flamingo/protocol";
import type { ConnectionsDashboard } from "@/sites/connections";
import { getProviderPresentation } from "../provider-picker";

export type AccessRequest = ConnectionsDashboard["requests"][number];

export const kinds: Record<Registration["kind"], string> = {
  oauth2: "OAuth 2.0",
  bearer: "Bearer token",
  basic: "HTTP Basic",
  header: "Header",
  headers: "Multiple headers",
  query: "Query parameter",
  aws_oidc: "AWS OIDC (Keyless)",
  aws_access_key: "AWS access key",
};

export const AWS_REGION_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "us-east-1", label: "us-east-1 (N. Virginia)" },
  { value: "us-east-2", label: "us-east-2 (Ohio)" },
  { value: "us-west-1", label: "us-west-1 (N. California)" },
  { value: "us-west-2", label: "us-west-2 (Oregon)" },
  { value: "eu-west-1", label: "eu-west-1 (Ireland)" },
  { value: "eu-west-2", label: "eu-west-2 (London)" },
  { value: "eu-central-1", label: "eu-central-1 (Frankfurt)" },
  { value: "eu-north-1", label: "eu-north-1 (Stockholm)" },
  { value: "ap-southeast-1", label: "ap-southeast-1 (Singapore)" },
  { value: "ap-southeast-2", label: "ap-southeast-2 (Sydney)" },
  { value: "ap-northeast-1", label: "ap-northeast-1 (Tokyo)" },
  { value: "ca-central-1", label: "ca-central-1 (Canada)" },
  { value: "sa-east-1", label: "sa-east-1 (Sao Paulo)" },
  { value: "us-gov-west-1", label: "us-gov-west-1 (GovCloud West)" },
  { value: "us-gov-east-1", label: "us-gov-east-1 (GovCloud East)" },
  { value: "cn-north-1", label: "cn-north-1 (Beijing)" },
  { value: "cn-northwest-1", label: "cn-northwest-1 (Ningxia)" },
];

export function inferAwsRegionFromHosts(hosts?: readonly string[]): string {
  for (const host of hosts ?? []) {
    const match = /\.([a-z]{2}(?:-[a-z]+)+-\d+)\.amazonaws\.com(?:\.cn)?$/i.exec(host);
    if (match?.[1]) return match[1].toLowerCase();
  }
  return "us-east-1";
}

export const oauth = (kind: Registration["kind"]) => kind === "oauth2";

export function isInteractiveOAuth(registration: Registration): boolean {
  return registration.kind === "oauth2" && registration.grantType !== "client_credentials";
}

export function registrationKindLabel(registration: Registration): string {
  if (registration.kind === "oauth2" && registration.grantType === "client_credentials") {
    return "OAuth 2.0 (Client Credentials)";
  }
  return kinds[registration.kind];
}

export function registrationHosts(registration: Pick<Registration, "host" | "hosts">): string[] {
  return registration.hosts?.length ? [...registration.hosts] : [registration.host];
}

export function providerForRegistration(registration: Registration): Provider | undefined {
  if (isAwsRegistration(registration)) {
    return findProviderById("aws");
  }
  if (registration.preset && registration.preset !== "custom") {
    return findProviderById(registration.preset);
  }
  if (registration.kind === "oauth2") return undefined;
  return matchProviderByHosts(registrationHosts(registration));
}

export function requestSummary(request: AccessRequest): string {
  return request.api.hosts.join(", ");
}

export function defaultKindForProvider(
  provider: Provider | undefined,
  requireOAuth: boolean,
): Registration["kind"] {
  if (requireOAuth) return "oauth2";
  if (provider?.aws) return "aws_oidc";
  if (provider?.id === "custom" || !provider) return "bearer";
  if (provider.oauth) return "oauth2";
  return "header";
}

/** The ways of authenticating the form offers for a provider, or none when there is nothing to choose. */
export function authKindsFor(provider: Provider | undefined, requiresOAuth: boolean): Registration["kind"][] {
  if (requiresOAuth) return [];
  if (!provider || provider.id === "custom") return ["bearer", "basic", "header", "headers", "query", "oauth2"];
  if (provider.aws) return ["aws_oidc", "aws_access_key"];
  return provider.oauth && provider.service ? ["oauth2", "header"] : [];
}

/** Where to get the credentials of one kind from a provider, and how. */
function setupGuide(provider: Provider, kind: Registration["kind"]) {
  const presentation = getProviderPresentation(provider.id);
  switch (kind) {
    case "aws_oidc":
      return {
        setupUrl: provider.setup.awsOidc,
        setupCtaLabel: presentation.awsOidcCtaLabel ?? "Open AWS IAM Roles",
        setupSteps: presentation.awsOidcSteps,
      };
    case "aws_access_key":
      return {
        setupUrl: provider.setup.awsAccessKey,
        setupCtaLabel: presentation.awsAccessKeyCtaLabel ?? "Open AWS IAM Users",
        setupSteps: presentation.awsAccessKeySteps,
      };
    case "oauth2":
      return {
        setupUrl: provider.setup.oauth,
        setupCtaLabel: presentation.oauthCtaLabel ?? `Open ${provider.name} OAuth setup`,
        setupSteps: presentation.oauthSteps,
      };
    default:
      return {
        setupUrl: provider.setup.service,
        setupCtaLabel: presentation.serviceCtaLabel ?? `Open ${provider.name} credentials`,
        setupSteps: presentation.serviceSteps,
      };
  }
}

export function suggestConnectionName(
  provider: Provider,
  existingNames?: ReadonlySet<string>,
): string {
  if (provider.id === "custom") return "";
  if (!existingNames || !existingNames.has(provider.id)) return provider.id;
  for (let i = 2; i < 100; i++) {
    const candidate = `${provider.id}-${i}`;
    if (!existingNames.has(candidate)) return candidate;
  }
  return `${provider.id}-connection`;
}

export function deriveConnectionSetupFields({
  registration,
  matchedProvider,
  kind,
  isCustomProvider,
  isOAuth,
  customPrefix,
}: {
  registration?: Registration;
  matchedProvider?: Provider;
  kind: Registration["kind"];
  isCustomProvider: boolean;
  isOAuth: boolean;
  customPrefix: string;
}) {
  const presentation = getProviderPresentation(matchedProvider?.id);

  // Determine effective valuePrefix (preserving draft registration valuePrefix verbatim!).
  const draftValuePrefix =
    registration && (registration.kind === "header" || registration.kind === "query")
      ? registration.valuePrefix
      : undefined;
  const inheritedDraftPrefix =
    registration &&
    registration.kind === "header" &&
    registration.valuePrefix === undefined &&
    registration.preset
      ? matchedProvider?.service?.valuePrefix
      : undefined;
  const catalogValuePrefix =
    !registration && !isCustomProvider && matchedProvider && kind === "header"
      ? matchedProvider.service?.valuePrefix
      : undefined;
  const effectiveValuePrefix =
    kind === "bearer"
      ? "Bearer "
      : draftValuePrefix ?? inheritedDraftPrefix ?? catalogValuePrefix ?? (customPrefix || undefined);

  const draftDefaultHeaders = registration?.defaultHeaders;
  const automaticHeaders =
    draftDefaultHeaders && Object.keys(draftDefaultHeaders).length > 0
      ? draftDefaultHeaders
      : !isCustomProvider && matchedProvider
        ? matchedProvider.defaultHeaders
        : undefined;

  const guide = !isCustomProvider && matchedProvider ? setupGuide(matchedProvider, kind) : undefined;

  const defaultFieldValue = registration
    ? registration.kind === "oauth2"
      ? registration.clientId
      : registration.kind === "header" || registration.kind === "query"
        ? registration.field
        : ""
    : !isOAuth && !isCustomProvider && matchedProvider?.service
      ? matchedProvider.service.field
      : kind === "header"
        ? "Authorization"
        : "";

  const secretLabel = isOAuth
    ? "Client secret"
    : kind === "bearer"
      ? "Bearer token"
      : !isCustomProvider && matchedProvider?.service
        ? matchedProvider.service.label
        : kind === "header"
          ? effectiveValuePrefix
            ? "Token / API key"
            : "Header value"
          : "API key";

  return {
    presentation,
    draftValuePrefix,
    catalogValuePrefix,
    effectiveValuePrefix,
    draftDefaultHeaders,
    automaticHeaders,
    setupUrl: guide?.setupUrl,
    setupCtaLabel: guide?.setupCtaLabel,
    setupSteps: guide?.setupSteps,
    defaultFieldValue,
    secretLabel,
  };
}
