import { z } from "zod";
import {
  findProviderById,
  PROVIDER_CATALOG,
  type OAuthProviderId,
  type ProviderId,
  type ProviderOAuth,
  type ProviderResourceOption,
} from "./provider-catalog.ts";
import { SecretValueSchema } from "./secrets.ts";

/**
 * Outside APIs a database's hosted pages may call (`flamingo:apis`).
 *
 * Each document maps one or more hosts to how Flamingo authenticates requests to them. Pages
 * never see credentials: they call `site.fetch()`, and Flamingo forwards the request to the
 * host with the credential added (static headers / query parameters, or an OAuth token it
 * obtained and refreshes itself).
 */

const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const PUBLIC_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/;
const AWS_REGION_RE = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;
const AWS_IAM_ROLE_ARN_RE = /^arn:(aws|aws-cn|aws-us-gov):iam::(\d{12}):role\/([\w+=,.@/-]{1,512})$/;
const AWS_S3_BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const AWS_IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export const AWS_OIDC_SERVICE_IDS = [
  "sts",
  "s3",
  "monitoring",
  "logs",
  "ce",
  "dynamodb",
  "ec2",
  "lambda",
  "sqs",
  "ecs",
] as const;
export type AwsOidcServiceId = (typeof AWS_OIDC_SERVICE_IDS)[number];
export const AwsOidcServiceIdSchema = z.enum(AWS_OIDC_SERVICE_IDS);
export const AWS_OIDC_DEFAULT_AUDIENCE = "sts.amazonaws.com";
export const AWS_OIDC_DEFAULT_DURATION_SECONDS = 900;
export const AWS_OIDC_MIN_DURATION_SECONDS = 900;
export const AWS_OIDC_MAX_DURATION_SECONDS = 3600;

export function awsOidcPartitionForRegion(region: string): "aws" | "aws-cn" | "aws-us-gov" {
  if (region.startsWith("cn-")) return "aws-cn";
  if (region.startsWith("us-gov-")) return "aws-us-gov";
  return "aws";
}

function awsOidcEndpointSuffix(partition: "aws" | "aws-cn" | "aws-us-gov"): string {
  return partition === "aws-cn" ? "amazonaws.com.cn" : "amazonaws.com";
}

function parseAwsRoleArn(roleArn: string): { partition: "aws" | "aws-cn" | "aws-us-gov"; accountId: string } | null {
  const match = AWS_IAM_ROLE_ARN_RE.exec(roleArn);
  if (!match) return null;
  const rolePath = match[3]!;
  if (rolePath.startsWith("/") || rolePath.endsWith("/") || rolePath.includes("//")) return null;
  const leaf = rolePath.slice(rolePath.lastIndexOf("/") + 1);
  if (!leaf) return null;
  return { partition: match[1] as "aws" | "aws-cn" | "aws-us-gov", accountId: match[2]! };
}

export function isValidAwsIamRoleArn(roleArn: string): boolean {
  return parseAwsRoleArn(roleArn) !== null;
}

export function isValidAwsRegion(region: string): boolean {
  return AWS_REGION_RE.test(region);
}

/** Default canonical AWS endpoint hostname for a curated service in a validated region. */
export function awsOidcServiceHost(service: AwsOidcServiceId, region: string): string | null {
  if (!AWS_REGION_RE.test(region)) return null;
  const partition = awsOidcPartitionForRegion(region);
  const suffix = awsOidcEndpointSuffix(partition);
  if (service === "ce") {
    if (partition === "aws") return `ce.us-east-1.${suffix}`;
    if (partition === "aws-cn") return `ce.cn-northwest-1.${suffix}`;
    return null;
  }
  return `${service}.${region}.${suffix}`;
}

/** Derive deduplicated canonical AWS hostnames for a region and allowed service list. */
export function awsOidcDerivedHosts(region: string, services: readonly AwsOidcServiceId[]): string[] {
  const hosts: string[] = [];
  for (const service of services) {
    const host = awsOidcServiceHost(service, region);
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

export function isValidAwsS3Bucket(name: string): boolean {
  return (
    AWS_S3_BUCKET_RE.test(name) &&
    !name.includes("..") &&
    !name.includes(".-") &&
    !name.includes("-.") &&
    !AWS_IPV4_RE.test(name)
  );
}

/** Check whether `host` is strictly permitted for `(region, services)` under AWS OIDC rules. */
export function isAllowedAwsOidcHost(
  host: string,
  region: string,
  services: readonly AwsOidcServiceId[],
): boolean {
  const normalized = host.toLowerCase();
  if (!HOST_RE.test(normalized) || !AWS_REGION_RE.test(region) || services.length === 0) return false;
  const partition = awsOidcPartitionForRegion(region);
  const suffix = awsOidcEndpointSuffix(partition);
  for (const service of services) {
    if (service === "ce") {
      const expected = awsOidcServiceHost("ce", region);
      if (expected && normalized === expected) return true;
      continue;
    }
    if (service === "s3") {
      const bases = [
        `s3.${region}.${suffix}`,
        `s3.dualstack.${region}.${suffix}`,
        ...(partition === "aws" && region === "us-east-1" ? ["s3.amazonaws.com"] : []),
      ];
      for (const base of bases) {
        if (normalized === base) return true;
        const dotBase = `.${base}`;
        if (normalized.endsWith(dotBase) && isValidAwsS3Bucket(normalized.slice(0, -dotBase.length))) {
          return true;
        }
      }
      continue;
    }
    if (service === "sts") {
      if (normalized === `sts.${region}.${suffix}`) return true;
      if (partition === "aws" && region === "us-east-1" && normalized === "sts.amazonaws.com") return true;
      continue;
    }
    if (normalized === `${service}.${region}.${suffix}`) return true;
  }
  return false;
}

/** Check whether a hostname is a valid endpoint for any curated AWS service in any AWS region. */
export function isAwsServiceEndpointHost(host: string): boolean {
  const normalized = host.toLowerCase();
  if (!HOST_RE.test(normalized)) return false;
  if (normalized === "s3.amazonaws.com" || normalized === "sts.amazonaws.com") return true;
  if (normalized.endsWith(".s3.amazonaws.com")) {
    return isValidAwsS3Bucket(normalized.slice(0, -".s3.amazonaws.com".length));
  }
  const suffix = normalized.endsWith(".amazonaws.com.cn")
    ? "amazonaws.com.cn"
    : normalized.endsWith(".amazonaws.com")
      ? "amazonaws.com"
      : null;
  if (!suffix) return false;
  const rest = normalized.slice(0, -(suffix.length + 1));
  const parts = rest.split(".");
  if (parts.length < 2) return false;
  const region = parts.at(-1)!;
  if (!AWS_REGION_RE.test(region)) return false;
  const partition = awsOidcPartitionForRegion(region);
  if (awsOidcEndpointSuffix(partition) !== suffix) return false;
  return isAllowedAwsOidcHost(normalized, region, AWS_OIDC_SERVICE_IDS);
}
const PRIVATE_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".lan",
  ".home",
  ".corp",
  ".arpa",
] as const;

/** Request headers Flamingo always sets or strips itself; an API cannot inject them. */
export const RESERVED_PROXY_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "cookie",
  "content-length",
  "transfer-encoding",
  "connection",
  "origin",
  "referer",
]);

const DISALLOWED_CREDENTIAL_HEADERS: ReadonlySet<string> = new Set([
  ...RESERVED_PROXY_HEADERS,
  "forwarded",
  "via",
  "x-real-ip",
  "true-client-ip",
  "x-http-method-override",
  "x-http-method",
  "x-method-override",
  "x-original-method",
  "x-original-url",
  "x-rewrite-url",
]);
const DISALLOWED_CREDENTIAL_PREFIXES = ["cf-", "x-forwarded-", "x-flamingo-", "sec-"] as const;

export function isDisallowedCredentialHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    DISALLOWED_CREDENTIAL_HEADERS.has(lower) ||
    DISALLOWED_CREDENTIAL_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

/** Reject loopback, private-use DNS suffixes, and IP literals (IPv4/IPv6/numeric) to prevent SSRF. */
export function isPublicHostname(host: string): boolean {
  const lower = host.toLowerCase();
  if (!HOST_RE.test(lower) || lower === "localhost" || lower === "metadata.goog") return false;
  if (PRIVATE_HOST_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return false;
  const tld = lower.slice(lower.lastIndexOf(".") + 1);
  return PUBLIC_TLD_RE.test(tld);
}

/** Strict HTTPS endpoint check: default port 443, public DNS host, no credentials, query or fragment. */
export function isPublicHttpsUrl(raw: string): boolean {
  if (!URL.canParse(raw)) return false;
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.search || url.hash) {
    return false;
  }
  return isPublicHostname(url.hostname);
}

/** Host-pinned relative GET probe path (e.g. `/v1/me` or `/client/v4/accounts?per_page=1`). */
export function isSafeProbePath(path: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//") || path.length > 512) return false;
  if (!/^\/[^\s\\#\x00-\x1f\x7f]*$/.test(path)) return false;
  const pathname = path.split("?", 1)[0]!;
  if (/\.\.|\/\/|\\|%(?:2f|5c|2e|25)|\/\.(?:\/|$)/i.test(pathname)) return false;
  try {
    return new URL(path, "https://example.invalid").origin === "https://example.invalid";
  } catch {
    return false;
  }
}

export const PAGE_API_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type PageApiMethod = (typeof PAGE_API_METHODS)[number];

const httpsUrl = z
  .string()
  .url()
  .refine((u) => u.startsWith("https://"), "Must be an https:// URL.");

const probePathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(isSafeProbePath, "Probe path must be a relative path starting with / on the API host.");

export const OAuthGrantTypeSchema = z.enum(["authorization_code", "client_credentials"]);
export type OAuthGrantType = z.infer<typeof OAuthGrantTypeSchema>;

export const OAuthTokenAuthMethodSchema = z.enum(["client_secret_post", "client_secret_basic"]);
export type OAuthTokenAuthMethod = z.infer<typeof OAuthTokenAuthMethodSchema>;

export interface DiscoveredOAuthMetadata {
  issuer: string;
  authorizeUrl: string | null;
  tokenUrl: string;
  revocationUrl: string | null;
  userInfoUrl?: string | null;
  scopesSupported: string[];
  pkceSupported: boolean;
  tokenAuthMethodsSupported?: string[];
  grantTypesSupported?: string[];
}

/** A header or query parameter value: plain text, a `$secret`, or `null` until set (e.g. after copying a template). */
const CredentialValueSchema = z.union([z.string().max(8192), SecretValueSchema, z.null()]);

const oauthProviders = Object.fromEntries(
  PROVIDER_CATALOG.flatMap(provider => provider.oauth ? [[provider.id, provider.oauth]] : []),
) as Record<OAuthProviderId, ProviderOAuth>;
export const OAUTH_PRESETS = { ...oauthProviders, google: oauthProviders["google-workspace"] };
export type OAuthPreset = keyof typeof OAUTH_PRESETS;
export const OAuthPresetSchema = z.enum(Object.keys(OAUTH_PRESETS) as OAuthPreset[]);
export const ProviderPresetSchema = z.enum([...PROVIDER_CATALOG.map(provider => provider.id), "google"] as const);

/** Portable request for a maintainer-approved org connection. No credentials or grant IDs on disk. */
export const ConnectionNameSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export const API_ID_RE = /^(?!\.{1,2}$)[a-zA-Z0-9._-]{1,128}$/;

export function isValidApiId(id: string): boolean {
  return API_ID_RE.test(id) && !id.includes("..");
}
const hostname = z.string().regex(HOST_RE);
const headerValue = z.string().max(8192).regex(/^[^\r\n\0]*$/);
const destination = {
  host: hostname.optional(),
  hosts: z.array(hostname).min(1).max(16).optional(),
  defaultHeaders: z.record(z.string().regex(HEADER_NAME_RE), headerValue).optional(),
  probePath: probePathSchema.optional().describe("Optional relative GET path on the primary host used to test credentials."),
};

const serviceRegistration = z.object({
  ...destination,
  kind: z.enum(["header", "query"]),
  preset: ProviderPresetSchema.optional(),
  field: z.string().min(1).max(512).regex(/^[\w.-]+$/).describe("Header or query parameter name."),
  valuePrefix: headerValue.optional(),
}).strict();

const bearerRegistration = z.object({
  ...destination,
  kind: z.literal("bearer"),
  preset: ProviderPresetSchema.optional(),
}).strict();

const basicRegistration = z.object({
  ...destination,
  kind: z.literal("basic"),
  preset: ProviderPresetSchema.optional(),
}).strict();

const headersRegistration = z.object({
  ...destination,
  kind: z.literal("headers"),
  preset: ProviderPresetSchema.optional(),
  fields: z.array(z.string().regex(HEADER_NAME_RE)).min(1).max(16).describe("Header names whose values are sealed as a JSON object in the secret."),
}).strict();

const oauthRegistration = z.object({
  ...destination,
  kind: z.literal("oauth2"),
  clientId: z.string().trim().min(1).max(512),
  preset: z.enum([...OAuthPresetSchema.options, "custom"] as const).optional(),
  grantType: OAuthGrantTypeSchema.optional(),
  authorizeUrl: httpsUrl.optional(),
  tokenUrl: httpsUrl.optional(),
  refreshUrl: httpsUrl.optional(),
  userInfoUrl: httpsUrl.optional(),
  issuer: httpsUrl.optional(),
  pkce: z.boolean().optional(),
  tokenAuthMethod: OAuthTokenAuthMethodSchema.optional(),
  tokenBodyFormat: z.enum(["form", "json"]).optional(),
  scopeSeparator: z.string().max(4).optional(),
  defaultScopes: z.array(z.string().regex(/^[^\s,]+$/).max(256)).max(32).optional(),
  subjectField: z.string().regex(/^[\w-]{1,64}$/).optional(),
  labelField: z.string().regex(/^[\w-]{1,64}$/).optional(),
}).strict();

const awsOidcRegistration = z.object({
  host: hostname.optional(),
  hosts: z.array(hostname).min(1).max(16).optional(),
  defaultHeaders: z.record(z.string().regex(HEADER_NAME_RE), headerValue).optional(),
  kind: z.literal("aws_oidc"),
  preset: z.literal("aws").optional(),
  roleArn: z.string().trim().min(1).max(1024).describe("AWS IAM Role ARN (arn:aws:iam::<account-id>:role/<name>)."),
  region: z.string().trim().regex(AWS_REGION_RE, "Supply a valid AWS region (e.g. us-east-1)."),
  services: z.array(AwsOidcServiceIdSchema).min(1).max(AWS_OIDC_SERVICE_IDS.length),
  durationSeconds: z.number().int().min(AWS_OIDC_MIN_DURATION_SECONDS).max(AWS_OIDC_MAX_DURATION_SECONDS).default(AWS_OIDC_DEFAULT_DURATION_SECONDS),
  audience: z.string().trim().min(1).max(256).regex(/^[^\s]+$/).default(AWS_OIDC_DEFAULT_AUDIENCE),
}).strict();

export const ConnectionRegistrationSchema = z.discriminatedUnion("kind", [
  serviceRegistration, bearerRegistration, basicRegistration, headersRegistration, oauthRegistration, awsOidcRegistration,
]).transform((input, ctx) => {
  if (input.kind === "aws_oidc") {
    const services = [...new Set(input.services)];
    const derived = awsOidcDerivedHosts(input.region, services);
    const rawHosts = input.hosts ?? (input.host ? [input.host] : derived);
    const host = input.host ?? rawHosts[0];
    if (!host) {
      ctx.addIssue({
        code: "custom",
        message: `Selected AWS services [${services.join(", ")}] have no supported endpoints in region '${input.region}'.`,
      });
      return z.NEVER;
    }
    const hosts = [...new Set([host, ...rawHosts])];
    return { ...input, services, host, hosts };
  }
  // Preserve single-host documents verbatim. Older consumers still use the primary host.
  const host = input.host ?? input.hosts?.[0];
  if (!host) {
    ctx.addIssue({ code: "custom", message: "Supply host or hosts." });
    return z.NEVER;
  }
  const hosts = input.hosts && [...new Set([host, ...input.hosts])];
  return { ...input, host, ...(hosts && { hosts }) };
}).superRefine((r, ctx) => {
  const error = (message: string) => ctx.addIssue({ code: "custom", message });
  const hosts = r.hosts ?? [r.host];
  if (hosts.length > 16) error("Supply at most 16 hosts.");
  const provider = r.preset && r.preset !== "custom" ? findProviderById(r.preset) : undefined;
  if (r.kind === "aws_oidc") {
    const parsedRole = parseAwsRoleArn(r.roleArn);
    if (!parsedRole) {
      error("Supply a valid AWS IAM Role ARN (arn:aws:iam::<12-digit-account-id>:role/<role-name>).");
    } else {
      const regionPartition = awsOidcPartitionForRegion(r.region);
      if (parsedRole.partition !== regionPartition) {
        error(`IAM role partition '${parsedRole.partition}' does not match AWS region '${r.region}' (${regionPartition}).`);
      }
    }
    for (const svc of r.services) {
      if (!awsOidcServiceHost(svc, r.region)) {
        error(`AWS service '${svc}' is not supported in region '${r.region}'.`);
      }
    }
    for (const host of hosts) {
      if (!isAllowedAwsOidcHost(host, r.region, r.services)) {
        error(`Host '${host}' is not an allowed AWS endpoint for region '${r.region}' and services [${r.services.join(", ")}].`);
      }
    }
    const awsReserved = new Set(["authorization", "x-amz-date", "x-amz-security-token", "x-amz-content-sha256"]);
    for (const header of Object.keys(r.defaultHeaders ?? {})) {
      const key = header.toLowerCase();
      if (RESERVED_PROXY_HEADERS.has(key) || awsReserved.has(key)) {
        error("Default headers cannot override proxy or AWS SigV4 headers.");
      }
    }
    return;
  }
  if (provider && hosts.some(host => !provider.hosts.includes(host) &&
      !(r.preset === "google" && host.endsWith(".googleapis.com")))) {
    error("Use an API hostname for " + provider.name + ".");
  }
  const credentialHeaders = new Set<string>();
  if (r.kind === "oauth2" || r.kind === "bearer" || r.kind === "basic") {
    credentialHeaders.add("authorization");
  } else if (r.kind === "header") {
    credentialHeaders.add(r.field.toLowerCase());
  } else if (r.kind === "headers") {
    for (const field of r.fields) {
      const lower = field.toLowerCase();
      if (isDisallowedCredentialHeader(field)) {
        error(`Header '${field}' cannot be used as a credential header.`);
      }
      if (credentialHeaders.has(lower)) {
        error(`Duplicate credential header '${field}'.`);
      }
      credentialHeaders.add(lower);
    }
  }
  for (const header of Object.keys(r.defaultHeaders ?? {})) {
    const key = header.toLowerCase();
    if (RESERVED_PROXY_HEADERS.has(key) || credentialHeaders.has(key) || key === "authorization") {
      error("Default headers cannot override proxy or credential headers.");
    }
  }
  if (r.kind !== "oauth2") {
    if (provider && !provider.service) {
      error(provider.awsOidc ? "AWS connections require kind 'aws_oidc' (keyless OIDC)." : "This provider requires OAuth.");
    }
    if (r.kind === "header" && !/^(authorization|x-[a-z0-9-]+|api-key|apikey)$/i.test(r.field)) {
      error("Use Authorization, API-Key or an X- header.");
    }
    return;
  }
  if (provider) {
    if (
      r.authorizeUrl || r.tokenUrl || r.refreshUrl || r.userInfoUrl || r.issuer ||
      r.subjectField || r.labelField || r.grantType || r.pkce !== undefined ||
      r.tokenAuthMethod || r.tokenBodyFormat || r.scopeSeparator || r.defaultScopes
    ) {
      error("A provider preset fixes its endpoints and identity fields.");
    }
  } else {
    const grantType = r.grantType ?? "authorization_code";
    if (hosts.length !== 1) error("Custom OAuth endpoints must use a single API origin.");
    if (grantType === "client_credentials") {
      if (!r.tokenUrl) error("Supply a token URL for client_credentials OAuth.");
      if (r.userInfoUrl || r.subjectField || r.labelField) {
        error("client_credentials OAuth does not use user info identity fields.");
      }
    } else {
      if (!r.authorizeUrl || !r.tokenUrl) error("Supply both OAuth authorization and token URLs.");
      if (!r.userInfoUrl && (r.subjectField || r.labelField)) error("Supply the user info URL for identity lookup.");
    }
    if (r.issuer && !isPublicHttpsUrl(r.issuer)) {
      error("Issuer must be a public HTTPS URL without credentials, query parameters or fragments.");
    }
    const allowedOrigins = new Set<string>(["https://" + r.host]);
    if (r.issuer && URL.canParse(r.issuer)) allowedOrigins.add(new URL(r.issuer).origin);
    for (const endpoint of [r.authorizeUrl, r.tokenUrl, r.refreshUrl, r.userInfoUrl]) {
      if (!endpoint || !URL.canParse(endpoint)) continue;
      if (!isPublicHttpsUrl(endpoint)) {
        error("Use public HTTPS endpoints without credentials, query parameters or fragments.");
        continue;
      }
      const url = new URL(endpoint);
      // An arbitrary service must never receive a bearer token issued for another API.
      if (!allowedOrigins.has(url.origin)) {
        error(r.issuer ? "Custom OAuth endpoints must use the API or issuer origin." : "Custom OAuth endpoints must use the API origin.");
      }
    }
  }
});
export type ConnectionRegistration = z.infer<typeof ConnectionRegistrationSchema>;

export const ConnectionChangeSchema = z.object({
  action: z.enum(["create", "rotate", "maintainers", "grant", "revoke", "suspend", "resume", "delete", "test", "disconnect", "disconnect_here", "discover"]),
  name: ConnectionNameSchema.optional(),
  issuer: httpsUrl.optional().describe("For discover. Standard HTTPS OIDC or OAuth 2.0 issuer URL."),
  registration: ConnectionRegistrationSchema.optional().describe("For create. Set kind, host or hosts, and either service credentials (bearer, basic, header, headers, query), OAuth 2.0 settings, or keyless AWS OIDC (aws_oidc)."),
  secret: z.string().trim().min(1).max(8192).regex(/^[^\r\n]+$/).optional().describe("Write-only. Omit to enter privately in Settings. CLI supports --secret-stdin. Not accepted for keyless aws_oidc."),
  revision: z.string().min(1).optional().describe("Current revision from connections_inspect for an existing registration."),
  members: z.array(z.string().min(1)).min(1).max(32).optional().describe("Complete maintainer list, using member IDs from connections_inspect members."),
  databaseId: z.string().min(1).optional().describe("Database for grant or disconnect_here."),
  api: ConnectionNameSchema.optional().describe("Local API alias for grant or disconnect_here."),
  generation: z.string().min(1).optional().describe("Request generation from connections_inspect for grant."),
  automated: z.boolean().optional().describe("Grant service-key, client_credentials, or aws_oidc access to automation. Defaults to false."),
  grant: z.string().min(1).optional().describe("Grant key to revoke from connections_inspect."),
}).strict().superRefine((input, ctx) => {
  const { action } = input;
  const required: Record<typeof action, string[]> = {
    create: ["name", "registration"], rotate: ["name", "revision"], maintainers: ["name", "revision", "members"],
    grant: ["name", "revision", "databaseId", "api", "generation"], revoke: ["name", "revision", "grant"],
    suspend: ["name", "revision"], resume: ["name", "revision"], delete: ["name", "revision"],
    test: ["name"], disconnect: ["name"], disconnect_here: ["name", "databaseId", "api"],
    discover: ["issuer"],
  };
  const fields = required[action];
  for (const field of fields) {
    if (!(field in input) || input[field as keyof typeof input] === undefined) {
      ctx.addIssue({ code: "custom", path: [field], message: "Required for " + action });
    }
  }
  const allowed = new Set(["action", ...fields]);
  if (action === "create" || action === "rotate") allowed.add("secret");
  if (action === "test") allowed.add("revision");
  if (action === "grant") allowed.add("automated");
  for (const field of Object.keys(input)) {
    if (!allowed.has(field)) ctx.addIssue({ code: "custom", path: [field], message: "Unexpected for " + action });
  }
  if (action === "create" && input.registration?.kind === "aws_oidc" && input.secret !== undefined) {
    ctx.addIssue({ code: "custom", path: ["secret"], message: "Keyless AWS OIDC connections do not accept a static secret." });
  }
});
export type ConnectionChange = z.infer<typeof ConnectionChangeSchema>;

export const AllowedOperationRuleSchema = z.object({
  /** Optional hostnames this rule applies to; when omitted, applies to all hosts in the API. */
  hosts: z.array(hostname).min(1).max(16).optional(),
  /** Request header carrying the RPC operation name (e.g. `X-Amz-Target`). */
  header: z.string().regex(HEADER_NAME_RE).optional(),
  /** Form-encoded body parameter carrying the RPC operation name (e.g. `Action`). */
  bodyFormParam: z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/).optional(),
  /** Exact operation names allowed when matched by `header` or `bodyFormParam`. */
  values: z.array(z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/)).min(1).max(128),
}).strict().refine(
  (rule) => Boolean(rule.header || rule.bodyFormParam),
  "Specify at least one of header or bodyFormParam.",
);
export type AllowedOperationRule = z.infer<typeof AllowedOperationRuleSchema>;

function collectCaseInsensitiveParams(params: URLSearchParams, name: string): string[] {
  const targetLower = name.toLowerCase();
  const values: string[] = [];
  for (const [key, value] of params.entries()) {
    if (key.toLowerCase() === targetLower) values.push(value);
  }
  return values;
}

/**
 * Enforce RPC operation allowlists (such as AWS `X-Amz-Target` JSON RPC headers or Query RPC
 * `Action=` parameters) on an outgoing proxied request.
 */
export function checkAllowedApiOperation(
  rules: readonly AllowedOperationRule[] | undefined,
  req: {
    host: string;
    headers: Headers;
    searchParams: URLSearchParams;
    bodyText?: string;
  },
): { allowed: true } | { allowed: false; reason: string } {
  if (!rules || rules.length === 0) return { allowed: true };
  const hostLower = req.host.toLowerCase();
  const matching = rules.filter(
    (rule) => !rule.hosts || rule.hosts.some((h) => h.toLowerCase() === hostLower),
  );
  if (matching.length === 0) return { allowed: true };

  let lastReason = "This operation is outside the approved API grant.";
  for (const rule of matching) {
    const headerVal = rule.header ? req.headers.get(rule.header)?.trim() ?? "" : "";
    const hasHeader = Boolean(rule.header && headerVal);

    let paramValues: string[] = [];
    let bodyContentTypeError: string | null = null;
    if (rule.bodyFormParam) {
      const queryValues = collectCaseInsensitiveParams(req.searchParams, rule.bodyFormParam);
      let bodyValues: string[] = [];
      if (req.bodyText) {
        const contentType = req.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
        if (contentType && contentType !== "application/x-www-form-urlencoded") {
          bodyContentTypeError = `Expected application/x-www-form-urlencoded body for '${rule.bodyFormParam}' operation.`;
        } else {
          bodyValues = collectCaseInsensitiveParams(new URLSearchParams(req.bodyText), rule.bodyFormParam);
        }
      }
      paramValues = [...queryValues, ...bodyValues];
    }
    const hasParam = Boolean(rule.bodyFormParam && paramValues.length > 0);

    if (rule.header && rule.bodyFormParam) {
      if (hasHeader && hasParam) {
        lastReason = `Ambiguous request: specify only one of '${rule.header}' or '${rule.bodyFormParam}'.`;
        continue;
      }
      if (hasHeader) {
        if (rule.values.includes(headerVal)) return { allowed: true };
        lastReason = `Operation '${headerVal}' is not allowed by this API grant.`;
        continue;
      }
      if (bodyContentTypeError) {
        lastReason = bodyContentTypeError;
        continue;
      }
      if (paramValues.length > 1) {
        lastReason = `Multiple '${rule.bodyFormParam}' parameters are not allowed.`;
        continue;
      }
      if (paramValues.length === 1) {
        if (rule.values.includes(paramValues[0]!)) return { allowed: true };
        lastReason = `Operation '${paramValues[0]}' is not allowed by this API grant.`;
        continue;
      }
      lastReason = `Missing required '${rule.header}' header or '${rule.bodyFormParam}' parameter.`;
      continue;
    }

    if (rule.header) {
      if (!hasHeader) {
        lastReason = `Missing required '${rule.header}' header.`;
        continue;
      }
      if (rule.values.includes(headerVal)) return { allowed: true };
      lastReason = `Operation '${headerVal}' is not allowed by this API grant.`;
      continue;
    }

    if (rule.bodyFormParam) {
      // Prevent protocol-switching from Query RPC to JSON RPC on Action-restricted endpoints.
      if (req.headers.has("x-amz-target")) {
        lastReason = `Unexpected 'X-Amz-Target' header on a '${rule.bodyFormParam}' operation grant.`;
        continue;
      }
      if (bodyContentTypeError) {
        lastReason = bodyContentTypeError;
        continue;
      }
      if (paramValues.length === 0) {
        lastReason = `Missing required '${rule.bodyFormParam}' parameter.`;
        continue;
      }
      if (paramValues.length > 1) {
        lastReason = `Multiple '${rule.bodyFormParam}' parameters are not allowed.`;
        continue;
      }
      if (rule.values.includes(paramValues[0]!)) return { allowed: true };
      lastReason = `Operation '${paramValues[0]}' is not allowed by this API grant.`;
    }
  }
  return { allowed: false, reason: lastReason };
}

export const ConnectionAuthSchema = z.object({
  type: z.literal("connection"),
  name: ConnectionNameSchema,
  scopes: z.array(z.string().regex(/^[^\s,]+$/).max(256)).max(32).default([]),
  /** Restrict a JSON-RPC endpoint to individual MCP tools. */
  tools: z.array(z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/)).max(32).default([]),
  /** Optional RPC operation allowlists (e.g. AWS X-Amz-Target or Action= read-only operations). */
  allowedOperations: z.array(AllowedOperationRuleSchema).min(1).max(32).optional(),
}).strict();

export const PageApiAuthSchema = z.discriminatedUnion("type", [
  ConnectionAuthSchema,
  z.object({ type: z.literal("none") }).strict(),
  z
    .object({
      type: z.literal("headers"),
      headers: z
        .record(z.string().regex(HEADER_NAME_RE), CredentialValueSchema)
        .default({})
        .refine(
          (h) => Object.keys(h).every((name) => !RESERVED_PROXY_HEADERS.has(name.toLowerCase())),
          `Headers may not include ${[...RESERVED_PROXY_HEADERS].join(", ")}.`,
        ),
      query: z.record(z.string().min(1).max(128), CredentialValueSchema).default({}),
    })
    .strict(),
  z
    .object({
      type: z.literal("oauth2"),
      /** Fills in the provider URLs and parameters; any field below overrides it. */
      preset: OAuthPresetSchema.optional(),
      authorizeUrl: httpsUrl.optional(),
      tokenUrl: httpsUrl.optional(),
      scopes: z.array(z.string().min(1).max(256)).max(64).default([]),
      scopeParam: z.string().min(1).max(64).optional(),
      scopeSeparator: z.string().max(4).optional(),
      authorizeParams: z.record(z.string(), z.string()).optional(),
      /** Dotted path of the token object in the token response (Slack user tokens: `authed_user`). */
      tokenResponsePath: z.string().max(128).nullable().optional(),
      clientId: z.string().min(1).max(512),
      /** `null` until the owner sets it (e.g. after copying a template). */
      clientSecret: SecretValueSchema.nullable(),
      /** `viewer`: every signed-in viewer connects their own account. `installer`: one shared connection. */
      tokens: z.enum(["viewer", "installer"]).default("viewer"),
    })
    .strict()
    .refine((a) => a.preset !== undefined || (a.authorizeUrl && a.tokenUrl), {
      message: "Set `preset`, or both `authorizeUrl` and `tokenUrl`.",
    }),
]);
export type PageApiAuth = z.infer<typeof PageApiAuthSchema>;
export type PageApiOAuth = Extract<PageApiAuth, { type: "oauth2" }>;

const MAX_CUSTOM_RESOURCE_ID_PATTERN_LENGTH = 128;

function parseRegexQuantifier(pattern: string, index: number): { end: number; repeating: boolean } | null {
  const ch = pattern[index];
  if (ch === "*" || ch === "+") {
    const end = pattern[index + 1] === "?" ? index + 2 : index + 1;
    return { end, repeating: true };
  }
  if (ch === "?") {
    const end = pattern[index + 1] === "?" ? index + 2 : index + 1;
    return { end, repeating: false };
  }
  if (ch === "{") {
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(index));
    if (!match) return null;
    const min = Number(match[1]);
    const hasComma = match[0].includes(",");
    const max = hasComma ? (match[2] ? Number(match[2]) : Infinity) : min;
    const after = index + match[0].length;
    const end = pattern[after] === "?" ? after + 1 : after;
    return { end, repeating: max > 1 };
  }
  return null;
}

/**
 * Reject invalid regexes, backreferences, and catastrophic-backtracking patterns (nested
 * quantifiers, repeated quantified groups, and quantified alternations) on user-supplied
 * custom resource `idPattern` values.
 */
export function isSafeCustomResourceIdPattern(pattern: string): boolean {
  if (pattern.length > MAX_CUSTOM_RESOURCE_ID_PATTERN_LENGTH) return false;
  try {
    new RegExp(pattern);
  } catch {
    return false;
  }

  let inCharClass = false;
  const groupStack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (!inCharClass && next !== undefined && ((next >= "1" && next <= "9") || next === "k")) {
        return false;
      }
      i++;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "(") {
      groupStack.push({ hasQuantifier: false, hasAlternation: false });
      if (pattern[i + 1] === "?") {
        i++;
        if (pattern[i + 1] === "<") {
          i++;
          if (pattern[i + 1] === "=" || pattern[i + 1] === "!") {
            i++;
          } else {
            const close = pattern.indexOf(">", i + 1);
            if (close !== -1) i = close;
          }
        }
      }
      continue;
    }
    if (ch === "|") {
      const top = groupStack.at(-1);
      if (top) top.hasAlternation = true;
      continue;
    }
    if (ch === ")") {
      const closed = groupStack.pop();
      const quant = parseRegexQuantifier(pattern, i + 1);
      if (closed && quant) {
        if (quant.repeating && (closed.hasQuantifier || closed.hasAlternation)) {
          return false;
        }
        i = quant.end - 1;
        if (parseRegexQuantifier(pattern, i + 1)) return false;
      }
      const parent = groupStack.at(-1);
      if (parent && (closed?.hasQuantifier || quant)) {
        parent.hasQuantifier = true;
      }
      continue;
    }
    const quant = parseRegexQuantifier(pattern, i);
    if (quant) {
      const top = groupStack.at(-1);
      if (top) top.hasQuantifier = true;
      i = quant.end - 1;
      if (parseRegexQuantifier(pattern, i + 1)) return false;
    }
  }
  return true;
}

export const CustomResourceTypeSchema = z
  .object({
    kind: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9_-]*$/),
    label: z.string().min(1).max(64),
    pluralLabel: z.string().min(1).max(64).optional(),
    description: z.string().max(240).optional(),
    /** Optional regex to validate selected resource IDs before storing. */
    idPattern: z
      .string()
      .max(MAX_CUSTOM_RESOURCE_ID_PATTERN_LENGTH)
      .refine(
        isSafeCustomResourceIdPattern,
        "Must be a valid regular expression without nested quantifiers, quantified alternations, or backreferences.",
      )
      .optional(),
  })
  .strict();
export type CustomResourceType = z.infer<typeof CustomResourceTypeSchema>;

export const PageApiSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    description: z.string().max(2000).optional(),
    /** Exact hostnames requests may go to, e.g. `api.github.com`. */
    hosts: z
      .array(z.string().regex(HOST_RE, "Must be a lowercase hostname such as api.github.com."))
      .min(1)
      .max(16),
    /** Allowed path prefixes (default: everything). */
    paths: z.array(z.string().startsWith("/").max(512)).min(1).max(64).default(["/"]),
    methods: z.array(z.enum(PAGE_API_METHODS)).min(1).default([...PAGE_API_METHODS]),
    auth: PageApiAuthSchema,
    /** Optional stored binding (`flamingo:bindings`) implementing `listResources(kind)` for custom resource discovery. */
    gatekeeperBinding: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
      .refine((name) => name !== "DB" && name !== "CALLER", "'DB' and 'CALLER' are reserved env names.")
      .optional(),
    /** Optional custom selectable resource kinds advertised by this API / Gatekeeper binding. */
    resourceTypes: z.array(CustomResourceTypeSchema).max(16).optional(),
  })
  .strict();
export type PageApi = z.infer<typeof PageApiSchema>;

export interface ResolvedOAuthConfig {
  authorizeUrl: string;
  tokenUrl: string;
  scopeParam: string;
  scopeSeparator: string;
  authorizeParams: Readonly<Record<string, string>>;
  tokenResponsePath: string | null;
  pkce?: boolean;
  tokenAuthMethod?: "body" | "basic" | "client_secret_post" | "client_secret_basic";
  tokenBodyFormat?: "form" | "json";
  refreshUrl?: string;
  grantType?: OAuthGrantType;
  issuer?: string;
  scopesHandledByProvider?: boolean;
  scopeImplications?: Record<string, string[]>;
  extraIdentityScopes?: string[];
  identity?: ProviderOAuth["identity"];
}

/** The provider endpoints and parameters an OAuth API uses, after applying its preset. */
export function resolveOAuthConfig(
  auth: Omit<PageApiOAuth, "clientId" | "clientSecret" | "tokens" | "type" | "scopes" | "preset"> & {
    preset?: OAuthPreset | "custom";
    pkce?: boolean;
    tokenAuthMethod?: "body" | "basic" | "client_secret_post" | "client_secret_basic";
    tokenBodyFormat?: "form" | "json";
    refreshUrl?: string;
    grantType?: OAuthGrantType;
    issuer?: string;
  },
): ResolvedOAuthConfig {
  const preset = auth.preset && auth.preset !== "custom" ? OAUTH_PRESETS[auth.preset] : null;
  const grantType = auth.grantType ?? preset?.grantType;
  const authorizeUrl = auth.authorizeUrl ?? preset?.authorizeUrl ?? (grantType === "client_credentials" ? "" : undefined);
  const tokenUrl = auth.tokenUrl ?? preset?.tokenUrl;
  if (authorizeUrl === undefined || !tokenUrl) {
    throw new Error("OAuth API needs a preset or both authorizeUrl and tokenUrl.");
  }
  return {
    ...preset,
    authorizeUrl,
    tokenUrl,
    scopeParam: auth.scopeParam ?? preset?.scopeParam ?? "scope",
    scopeSeparator: auth.scopeSeparator ?? preset?.scopeSeparator ?? " ",
    authorizeParams: { ...(preset?.authorizeParams ?? {}), ...(auth.authorizeParams ?? {}) },
    tokenResponsePath:
      auth.tokenResponsePath !== undefined ? auth.tokenResponsePath : (preset?.tokenResponsePath ?? null),
    ...(auth.pkce !== undefined ? { pkce: auth.pkce } : {}),
    ...(auth.tokenAuthMethod !== undefined ? { tokenAuthMethod: auth.tokenAuthMethod } : {}),
    ...(auth.tokenBodyFormat !== undefined ? { tokenBodyFormat: auth.tokenBodyFormat } : {}),
    ...(auth.refreshUrl !== undefined ? { refreshUrl: auth.refreshUrl } : {}),
    ...(grantType !== undefined ? { grantType } : {}),
    ...(auth.issuer !== undefined ? { issuer: auth.issuer } : {}),
  };
}

export const GrantedResourceSchema = z.object({
  kind: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9_-]*$/),
  id: z.string().min(1).max(256),
  label: z.string().min(1).max(256),
  subtitle: z.string().max(256).optional(),
  meta: z.record(z.string(), z.string().max(256)).optional(),
});
export type GrantedResource = z.infer<typeof GrantedResourceSchema>;

export const ApiResourceRequestSchema = z.object({
  kind: z.string().min(1).max(64),
  multiple: z.boolean().optional(),
  label: z.string().max(80).optional(),
  required: z.boolean().optional(),
});
export type ApiResourceRequest = z.infer<typeof ApiResourceRequestSchema>;

export const ApiAccessRequestOptionsSchema = z.object({
  reason: z.string().max(240).optional(),
  resource: ApiResourceRequestSchema.optional(),
});
export type ApiAccessRequestOptions = z.infer<typeof ApiAccessRequestOptionsSchema>;

export const PAGE_API_GRANT_STATES = [
  "ready",
  "needs_setup",
  "needs_grant",
  "needs_connect",
  "needs_resource",
] as const;
export type PageApiGrantState = (typeof PAGE_API_GRANT_STATES)[number];
export const PageApiGrantStateSchema = z.enum(PAGE_API_GRANT_STATES);

export const ApiApproveBodySchema = z
  .object({
    automation: z.boolean().optional(),
    resources: z.array(GrantedResourceSchema).max(50).optional(),
  })
  .strict();
export type ApiApproveBody = z.infer<typeof ApiApproveBodySchema>;

export const ApiResourcesPutBodySchema = z.union([
  z
    .object({
      kind: z.string().min(1).max(64).optional(),
      resources: z.array(GrantedResourceSchema).min(1).max(50),
    })
    .strict(),
  z
    .object({
      kind: z.string().min(1).max(64),
      clear: z.literal(true),
    })
    .strict(),
  z
    .object({
      kind: z.string().trim().min(1).max(64),
      removeId: z.string().trim().min(1).max(256),
    })
    .strict(),
]);
export type ApiResourcesPutBody = z.infer<typeof ApiResourcesPutBodySchema>;

export const ApiRequestAdminBodySchema = z
  .object({
    reason: z.string().max(240).optional(),
  })
  .strict();
export type ApiRequestAdminBody = z.infer<typeof ApiRequestAdminBodySchema>;

export interface ApiAccessResourceTypeInfo {
  kind: string;
  label: string;
  pluralLabel: string;
  description: string;
  enforced: boolean;
}

export interface ApiAccessContext {
  apiId: string;
  apiName: string | null;
  provider: ProviderId | null;
  providerName: string | null;
  hosts: string[];
  auth: PageApi["auth"]["type"];
  tokens: "viewer" | "installer" | null;
  connectionName: string | null;
  grantState: PageApiGrantState;
  connected: boolean | null;
  connectUrl: string | null;
  canSetup: boolean;
  canApprove: boolean;
  canEditResources: boolean;
  setupUrl: string;
  databaseTitle: string;
  requestedScopes: string[];
  requestedAutomation: boolean;
  availableResourceTypes: ApiAccessResourceTypeInfo[];
  resources: GrantedResource[];
}

export interface ApiResourcesDiscoveryResponse {
  kind: string;
  label: string;
  pluralLabel: string;
  enforced: boolean;
  items: ProviderResourceOption[];
  selected: GrantedResource[];
  error?: string;
}

/** What a page sees about an installed API. */
export interface PageApiStatus {
  id: string;
  /** Provider preset matching the installed hosts, when known. */
  provider?: ProviderId;
  name: string | null;
  hosts: string[];
  auth: PageApi["auth"]["type"];
  /** OAuth APIs: whose connection is used. */
  tokens: "viewer" | "installer" | null;
  /** OAuth APIs: whether a usable connection exists for this viewer; `null` for other APIs. */
  connected: boolean | null;
  /** OAuth APIs: URL that starts the sign-in (open it in a popup from a click handler). */
  connectUrl: string | null;
  /** An org connection was requested but is unavailable to this caller. */
  needsGrant?: boolean;
  /** Org connection name when backed by a connection. */
  connectionName?: string | null;
  /** Optional stored binding (`flamingo:bindings`) linked as Gatekeeper for this API. */
  gatekeeperBinding?: string;
  /** High-level readiness/action state for this API. */
  grantState?: PageApiGrantState;
  /** Sub-account resources approved for this database/viewer. */
  resources?: GrantedResource[];
  /** Resource kinds supported by the matched provider catalog entry. */
  availableResourceTypes?: string[];
}
