import {
  findProviderById,
  matchProviderByHosts,
  type AwsOidcServiceId,
  type ConnectionRegistration as Registration,
  type Provider,
  type ProviderBundle,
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

export const AWS_PICKER_SERVICES: readonly AwsOidcServiceId[] = [
  "s3",
  "monitoring",
  "logs",
  "ce",
  "lambda",
  "dynamodb",
  "ec2",
  "ecs",
  "sqs",
  "sts",
];

export const DEFAULT_AWS_OIDC_SERVICES: readonly AwsOidcServiceId[] = [
  "s3",
  "monitoring",
  "logs",
  "ce",
  "lambda",
  "ec2",
];

export function inferAwsRegionFromHosts(hosts?: readonly string[]): string {
  for (const host of hosts ?? []) {
    const match = /\.([a-z]{2}(?:-[a-z]+)+-\d+)\.amazonaws\.com(?:\.cn)?$/i.exec(host);
    if (match?.[1]) return match[1].toLowerCase();
  }
  return "us-east-1";
}

export function inferAwsServicesFromHosts(hosts?: readonly string[]): AwsOidcServiceId[] {
  const found = new Set<AwsOidcServiceId>();
  for (const host of hosts ?? []) {
    const lower = host.toLowerCase();
    if (lower === "s3.amazonaws.com" || /(?:^|\.)s3\.(?:dualstack\.)?[a-z]{2}-/.test(lower)) {
      found.add("s3");
      continue;
    }
    const prefix = lower.split(".")[0];
    if (prefix && (AWS_PICKER_SERVICES as readonly string[]).includes(prefix)) {
      found.add(prefix as AwsOidcServiceId);
    }
  }
  return found.size > 0 ? [...found] : [...DEFAULT_AWS_OIDC_SERVICES];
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
  if (registration.kind === "aws_oidc") {
    return findProviderById("aws");
  }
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
  if (bundle.awsService) {
    const hasServiceHost = request.api.hosts.some((h) => {
      const lower = h.toLowerCase();
      if (bundle.awsService === "s3") {
        return lower === "s3.amazonaws.com" || /(?:^|\.)s3\.(?:dualstack\.)?[a-z]{2}-/.test(lower);
      }
      return lower.startsWith(`${bundle.awsService}.`);
    });
    if (!hasServiceHost) return false;
  } else if (!host || !request.api.hosts.includes(host)) {
    return false;
  }
  if (!bundle.paths.every((path) => request.api.paths.includes(path))) return false;
  if (!bundle.methods.every((method) => request.api.methods.includes(method))) return false;
  const bundleTools = bundle.tools ?? [];
  if (bundleTools.length > 0) {
    if (!bundleTools.every((tool) => request.tools.includes(tool))) return false;
  } else if (request.tools.length > 0) {
    return false;
  }
  if (bundle.allowedOperations && request.api.auth.type === "connection") {
    const reqOps = request.api.auth.allowedOperations ?? [];
    const expected = bundle.allowedOperations;
    const matchedOp = reqOps.some(
      (rule) =>
        rule.header === expected.header &&
        rule.bodyFormParam === expected.bodyFormParam &&
        expected.values.every((val) => rule.values.includes(val)),
    );
    if (!matchedOp) return false;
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

export function defaultKindForProvider(
  provider: Provider | undefined,
  requireOAuth: boolean,
): Registration["kind"] {
  if (requireOAuth) return "oauth2";
  if (provider?.awsOidc) return "aws_oidc";
  if (provider?.id === "custom" || !provider) return "bearer";
  if (provider.oauth) return "oauth2";
  return "header";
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
  isAwsOidcKind,
  isOAuth,
  customPrefix,
}: {
  registration?: Registration;
  matchedProvider?: Provider;
  kind: Registration["kind"];
  isCustomProvider: boolean;
  isAwsOidcKind: boolean;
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

  const setupUrl =
    !isCustomProvider && matchedProvider
      ? isAwsOidcKind
        ? matchedProvider.setup.awsOidc
        : isOAuth
          ? matchedProvider.setup.oauth
          : matchedProvider.setup.service
      : undefined;

  const setupCtaLabel =
    !isCustomProvider && matchedProvider
      ? isAwsOidcKind
        ? presentation.awsOidcCtaLabel ?? "Open AWS IAM Roles"
        : isOAuth
          ? presentation.oauthCtaLabel ?? `Open ${matchedProvider.name} OAuth setup`
          : presentation.serviceCtaLabel ?? `Open ${matchedProvider.name} credentials`
      : undefined;

  const setupSteps =
    !isCustomProvider && matchedProvider
      ? isAwsOidcKind
        ? presentation.awsOidcSteps
        : isOAuth
          ? presentation.oauthSteps
          : presentation.serviceSteps
      : undefined;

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
    setupUrl,
    setupCtaLabel,
    setupSteps,
    defaultFieldValue,
    secretLabel,
  };
}
