import { z } from "zod";
import {
  AWS_REGION_PATTERN,
  awsEndpointSuffix,
  isAllowedAwsHost,
  isAwsServiceEndpointHost,
  isValidAwsIamRoleArn,
  isValidAwsRegion,
  parseAwsIamRoleArn,
  partitionForAwsRegion,
} from "./aws-hosts.ts";
import {
  findProviderById,
  PROVIDER_CATALOG,
  type OAuthProviderId,
  type ProviderId,
  type ProviderOAuth,
} from "./provider-catalog.ts";
import { SecretValueSchema } from "./secrets.ts";
import { ApiWebhookSchema } from "./webhooks.ts";

export * from "./api-ids.ts";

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

export const AWS_OIDC_DEFAULT_AUDIENCE = "sts.amazonaws.com";
export const AWS_OIDC_DEFAULT_DURATION_SECONDS = 900;
export const AWS_OIDC_MIN_DURATION_SECONDS = 900;
export const AWS_OIDC_MAX_DURATION_SECONDS = 3600;

export { isAllowedAwsHost, isAwsServiceEndpointHost, isValidAwsIamRoleArn, isValidAwsRegion };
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

const UNSAFE_API_PATH_RE = /\/\/|\\|[?#\x00-\x1f\x7f]|%(?:2f|5c|2e|25|0[0-9a-f]|1[0-9a-f]|7f)|(?:^|\/)\.\.?(?:\/|$)/i;

/** Check an unnormalized API path before matching (rejects traversal, empty segments, control bytes, and nested/path escapes). */
export function isSafeApiPath(path: string): boolean {
  return path.startsWith("/") && !UNSAFE_API_PATH_RE.test(path);
}

// Segment-aware API path allowlist matcher:
// - `/` matches any safe path; trailing `/` (e.g. `/v1/`) matches paths beneath that segment boundary.
// - Literal paths without `*` or trailing `/` (e.g. `/mcp/v1`) require an exact match.
// - Terminal `/*` (e.g. `/v1/customers/*`) matches both the parent (`/v1/customers`) and deeper segments.
// - Interior `*` segments (e.g. `/repos/*/*/pulls/*`) match any single non-empty segment.
export function matchApiPath(allowedPattern: string, requestPath: string): boolean {
  if (!isSafeApiPath(allowedPattern) || !isSafeApiPath(requestPath)) return false;
  if (!allowedPattern.includes("*")) {
    return allowedPattern.endsWith("/") ? requestPath.startsWith(allowedPattern) : allowedPattern === requestPath;
  }
  const pattern = allowedPattern.split("/");
  const path = requestPath.split("/");
  const trailingSlash = allowedPattern.endsWith("/");
  const prefix = pattern.at(-1) === "*" || trailingSlash;
  if (prefix) pattern.pop();
  if (trailingSlash ? path.length <= pattern.length : prefix ? path.length < pattern.length : path.length !== pattern.length) {
    return false;
  }
  return pattern.every((part, i) => (part === "*" ? !!path[i] : !part.includes("*") && part === path[i]));
}

export const SITE_API_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type SiteApiMethod = (typeof SITE_API_METHODS)[number];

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

/** What every AWS connection has: requests are signed for one region, however Flamingo gets the credentials. */
const awsDestination = {
  host: destination.host,
  hosts: destination.hosts,
  defaultHeaders: destination.defaultHeaders,
  preset: z.literal("aws").optional(),
  region: z.string().trim().regex(AWS_REGION_PATTERN, "Supply a valid AWS region (e.g. us-east-1)."),
};

const awsOidcRegistration = z.object({
  ...awsDestination,
  kind: z.literal("aws_oidc"),
  roleArn: z.string().trim().min(1).max(1024).describe("AWS IAM Role ARN (arn:aws:iam::<account-id>:role/<name>)."),
  durationSeconds: z.number().int().min(AWS_OIDC_MIN_DURATION_SECONDS).max(AWS_OIDC_MAX_DURATION_SECONDS).default(AWS_OIDC_DEFAULT_DURATION_SECONDS),
  audience: z.string().trim().min(1).max(256).regex(/^[^\s]+$/).default(AWS_OIDC_DEFAULT_AUDIENCE),
}).strict();

/** An IAM access key. Both of its halves are in the sealed secret, so replacing the key replaces both. */
const awsAccessKeyRegistration = z.object({
  ...awsDestination,
  kind: z.literal("aws_access_key"),
}).strict();

const AWS_RESERVED_HEADERS = new Set(["authorization", "x-amz-date", "x-amz-security-token", "x-amz-content-sha256"]);

/** Whether requests on a connection are signed for AWS, with a role's temporary credentials or an access key. */
export function isAwsRegistration<T extends { kind: string }>(
  registration: T,
): registration is Extract<T, { kind: "aws_oidc" | "aws_access_key" }> {
  return registration.kind === "aws_oidc" || registration.kind === "aws_access_key";
}

export const ConnectionRegistrationSchema = z.discriminatedUnion("kind", [
  serviceRegistration, bearerRegistration, basicRegistration, headersRegistration, oauthRegistration, awsOidcRegistration, awsAccessKeyRegistration,
]).transform((input, ctx) => {
  if (isAwsRegistration(input)) {
    const defaultHost = `sts.${input.region}.${awsEndpointSuffix(partitionForAwsRegion(input.region))}`;
    const rawHosts = input.hosts ?? (input.host ? [input.host] : [defaultHost]);
    const host = input.host ?? rawHosts[0] ?? defaultHost;
    const hosts = [...new Set([host, ...rawHosts])];
    return { ...input, host, hosts };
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
  if (isAwsRegistration(r)) {
    if (r.kind === "aws_oidc") {
      const parsedRole = parseAwsIamRoleArn(r.roleArn);
      const regionPartition = partitionForAwsRegion(r.region);
      if (!parsedRole) {
        error("Supply a valid AWS IAM Role ARN (arn:aws:iam::<12-digit-account-id>:role/<role-name>).");
      } else if (parsedRole.partition !== regionPartition) {
        error(`IAM role partition '${parsedRole.partition}' does not match AWS region '${r.region}' (${regionPartition}).`);
      }
    }
    for (const host of hosts) {
      if (!isAllowedAwsHost(host, r.region)) {
        error(`Host '${host}' is not a valid AWS service endpoint for region '${r.region}'.`);
      }
    }
    for (const header of Object.keys(r.defaultHeaders ?? {})) {
      const key = header.toLowerCase();
      if (RESERVED_PROXY_HEADERS.has(key) || AWS_RESERVED_HEADERS.has(key)) {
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
      error(provider.aws
        ? "AWS connections require kind 'aws_oidc' (keyless OIDC) or 'aws_access_key' (IAM access key)."
        : "This provider requires OAuth.");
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
  registration: ConnectionRegistrationSchema.optional().describe("For create. Set kind, host or hosts, and either service credentials (bearer, basic, header, headers, query), OAuth 2.0 settings, or AWS access through a keyless role (aws_oidc, preferred) or an IAM access key (aws_access_key)."),
  secret: z.string().trim().min(1).max(8192).regex(/^[^\r\n]+$/).optional().describe("Write-only. Omit to enter privately in Settings. CLI supports --secret-stdin. For aws_access_key: ACCESS_KEY_ID:SECRET_ACCESS_KEY. Not accepted for keyless aws_oidc."),
  revision: z.string().min(1).optional().describe("Current revision from connections_inspect for an existing registration."),
  members: z.array(z.string().min(1)).min(1).max(32).optional().describe("Complete maintainer list, using member IDs from connections_inspect members."),
  siteId: z.string().min(1).optional().describe("Site for grant or disconnect_here."),
  api: ConnectionNameSchema.optional().describe("Local API alias for grant or disconnect_here."),
  generation: z.string().min(1).optional().describe("Request generation from connections_inspect for grant."),
  automated: z.boolean().optional().describe("Grant service-key, client_credentials, or AWS access to automation. Defaults to false."),
  grant: z.string().min(1).optional().describe("Grant key to revoke from connections_inspect."),
}).strict().superRefine((input, ctx) => {
  const { action } = input;
  const required: Record<typeof action, string[]> = {
    create: ["name", "registration"], rotate: ["name", "revision"], maintainers: ["name", "revision", "members"],
    grant: ["name", "revision", "siteId", "api", "generation"], revoke: ["name", "revision", "grant"],
    suspend: ["name", "revision"], resume: ["name", "revision"], delete: ["name", "revision"],
    test: ["name"], disconnect: ["name"], disconnect_here: ["name", "siteId", "api"],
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

export const ConnectionAuthSchema = z.object({
  type: z.literal("connection"),
  name: ConnectionNameSchema,
  scopes: z.array(z.string().regex(/^[^\s,]+$/).max(256)).max(32).default([]),
  /** Restrict a JSON-RPC endpoint to individual MCP tools. */
  tools: z.array(z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/)).max(32).default([]),
}).strict();

export const SiteApiAuthSchema = z.discriminatedUnion("type", [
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
export type SiteApiAuth = z.infer<typeof SiteApiAuthSchema>;
export type SiteApiOAuth = Extract<SiteApiAuth, { type: "oauth2" }>;

export const SiteApiSchema = z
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
    methods: z.array(z.enum(SITE_API_METHODS)).min(1).default([...SITE_API_METHODS]),
    auth: SiteApiAuthSchema,
    /** The calls the service makes to this site, if any. */
    webhook: ApiWebhookSchema.optional(),
  })
  .strict();
export type SiteApi = z.infer<typeof SiteApiSchema>;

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
  auth: Omit<SiteApiOAuth, "clientId" | "clientSecret" | "tokens" | "type" | "scopes" | "preset"> & {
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

export const ApiAccessRequestOptionsSchema = z.object({
  reason: z.string().max(240).optional(),
});
export type ApiAccessRequestOptions = z.infer<typeof ApiAccessRequestOptionsSchema>;

export const SITE_API_GRANT_STATES = [
  "ready",
  "needs_setup",
  "needs_grant",
  "needs_connect",
] as const;
export type SiteApiGrantState = (typeof SITE_API_GRANT_STATES)[number];
export const SiteApiGrantStateSchema = z.enum(SITE_API_GRANT_STATES);

export const ApiApproveBodySchema = z
  .object({
    automation: z.boolean().optional(),
  })
  .strict();
export type ApiApproveBody = z.infer<typeof ApiApproveBodySchema>;

export const ApiRequestAdminBodySchema = z
  .object({
    reason: z.string().max(240).optional(),
  })
  .strict();
export type ApiRequestAdminBody = z.infer<typeof ApiRequestAdminBodySchema>;

export const PersonalConnectionPlacementSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("bearer") }).strict(),
  z
    .object({
      kind: z.literal("header"),
      field: z
        .string()
        .min(1)
        .max(128)
        .regex(/^(authorization|x-[a-z0-9-]+|api-key|apikey)$/i, "Use Authorization, API-Key or an X- header."),
      valuePrefix: headerValue.optional(),
    })
    .strict(),
  z.object({ kind: z.literal("basic") }).strict(),
  z
    .object({
      kind: z.literal("query"),
      field: z.string().min(1).max(128).regex(/^[\w.-]+$/),
      valuePrefix: headerValue.optional(),
    })
    .strict(),
]);
export type PersonalConnectionPlacement = z.infer<typeof PersonalConnectionPlacementSchema>;

export const PersonalConnectionSecretSchema = z
  .string()
  .trim()
  .min(1, "Enter a personal token or API key.")
  .max(8192, "Token must be at most 8192 characters.")
  .refine((v) => !/[\u0000-\u001F\u007F]/.test(v), "Token cannot contain newlines or control characters.");

export const ApiPersonalConnectBodySchema = z.union([
  z
    .object({
      useExisting: z.literal(true),
      generation: z.string().min(1).max(256).optional(),
    })
    .strict(),
  z
    .object({
      useExisting: z.literal(false).optional(),
      secret: PersonalConnectionSecretSchema,
      generation: z.string().min(1).max(256).optional(),
      label: z.string().trim().max(120).optional(),
      placement: PersonalConnectionPlacementSchema.optional(),
    })
    .strict(),
]);
export type ApiPersonalConnectBody = z.infer<typeof ApiPersonalConnectBodySchema>;

export const PersonalConnectionCreateBodySchema = z
  .object({
    name: ConnectionNameSchema,
    preset: ProviderPresetSchema.optional(),
    hosts: z.array(hostname).min(1).max(16).optional(),
    placement: PersonalConnectionPlacementSchema.optional(),
    secret: PersonalConnectionSecretSchema,
    label: z.string().trim().max(120).optional(),
  })
  .strict();
export type PersonalConnectionCreateBody = z.infer<typeof PersonalConnectionCreateBodySchema>;

export interface PersonalConnectionGrantSummary {
  siteId: string;
  siteName: string | null;
  apiAlias: string;
  generation: string;
  hosts: string[];
  paths: string[];
  methods: string[];
  grantedAt: string;
}

export interface PersonalConnectionSummary {
  name: string;
  preset: ProviderId | null;
  hosts: string[];
  placement: PersonalConnectionPlacement;
  label: string | null;
  grants: PersonalConnectionGrantSummary[];
  createdAt: string;
  updatedAt: string;
}

export interface PersonalConnectionAccessState {
  supported: boolean;
  hasSaved: boolean;
  savedLabel: string | null;
  granted: boolean;
  active: boolean;
  hostsMatch?: boolean;
  tokenHint?: string | null;
  docsUrl?: string | null;
  authKind?: PersonalConnectionPlacement["kind"];
  headerField?: string | null;
}

export function defaultPersonalPlacementForProvider(
  provider?: Pick<{ service?: { field: string; valuePrefix?: string } }, "service">,
): PersonalConnectionPlacement {
  if (!provider?.service) return { kind: "bearer" };
  const { field, valuePrefix } = provider.service;
  if (field.toLowerCase() === "authorization" && valuePrefix === "Bearer ") {
    return { kind: "bearer" };
  }
  return {
    kind: "header",
    field,
    ...(valuePrefix !== undefined ? { valuePrefix } : {}),
  };
}

export interface ApiAccessContext {
  apiId: string;
  apiName: string | null;
  provider: ProviderId | null;
  providerName: string | null;
  generation?: string | null;
  hosts: string[];
  paths?: string[];
  methods?: string[];
  auth: SiteApi["auth"]["type"];
  tokens: "viewer" | "installer" | null;
  connectionName: string | null;
  grantState: SiteApiGrantState;
  connected: boolean | null;
  connectUrl: string | null;
  canSetup: boolean;
  canApprove: boolean;
  setupUrl: string;
  /**
   * Flamingo's own form that sets up the missing connection, for the shell to show in its dialog. `null` when the viewer
   * may not set it up, or a form would not help (a suspended connection): `setupUrl` leads on from there.
   */
  setupFormUrl: string | null;
  siteTitle: string;
  requestedScopes: string[];
  requestedAutomation: boolean;
  personalConnection?: PersonalConnectionAccessState | null;
}

export type SiteApiCredentialSource = "personal" | "org_oauth" | "org_shared" | "site" | "none";

/** What a hosted site sees about an installed API. */
export interface SiteApiStatus {
  id: string;
  /** Provider preset matching the installed hosts, when known. */
  provider?: ProviderId;
  name: string | null;
  hosts: string[];
  auth: SiteApi["auth"]["type"];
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
  /** High-level readiness/action state for this API. */
  grantState?: SiteApiGrantState;
  /** Which credential source currently backs this API for the caller. */
  credentialSource?: SiteApiCredentialSource;
  /** Whether the caller can supply a personal token (PAT / API key) for this API. */
  personalSupported?: boolean;
}
