import { z } from "zod";
import { findProviderById, PROVIDER_CATALOG, type OAuthProviderId, type ProviderId, type ProviderOAuth } from "./provider-catalog.ts";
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

export const PAGE_API_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type PageApiMethod = (typeof PAGE_API_METHODS)[number];

const httpsUrl = z
  .string()
  .url()
  .refine((u) => u.startsWith("https://"), "Must be an https:// URL.");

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
};

const serviceRegistration = z.object({
  ...destination,
  kind: z.enum(["header", "query"]),
  preset: ProviderPresetSchema.optional(),
  field: z.string().min(1).max(512).regex(/^[\w.-]+$/).describe("Header or query parameter name."),
  valuePrefix: headerValue.optional(),
}).strict();

const oauthRegistration = z.object({
  ...destination,
  kind: z.literal("oauth2"),
  clientId: z.string().trim().min(1).max(512),
  preset: z.enum([...OAuthPresetSchema.options, "custom"] as const).optional(),
  authorizeUrl: httpsUrl.optional(),
  tokenUrl: httpsUrl.optional(),
  userInfoUrl: httpsUrl.optional(),
  subjectField: z.string().regex(/^[\w-]{1,64}$/).optional(),
  labelField: z.string().regex(/^[\w-]{1,64}$/).optional(),
}).strict();

export const ConnectionRegistrationSchema = z.discriminatedUnion("kind", [
  serviceRegistration, oauthRegistration,
]).transform((input, ctx) => {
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
  if (provider && hosts.some(host => !provider.hosts.includes(host) &&
      !(r.preset === "google" && host.endsWith(".googleapis.com")))) {
    error("Use an API hostname for " + provider.name + ".");
  }
  const credential = r.kind === "oauth2" ? "authorization" : r.kind === "header" ? r.field.toLowerCase() : null;
  for (const header of Object.keys(r.defaultHeaders ?? {})) {
    const key = header.toLowerCase();
    if (RESERVED_PROXY_HEADERS.has(key) || key === credential || key === "authorization") {
      error("Default headers cannot override proxy or credential headers.");
    }
  }
  if (r.kind !== "oauth2") {
    if (provider && !provider.service) error("This provider requires OAuth.");
    if (r.kind === "header" && !/^(authorization|x-[a-z0-9-]+|api-key|apikey)$/i.test(r.field)) {
      error("Use Authorization, API-Key or an X- header.");
    }
    return;
  }
  if (provider) {
    if (r.authorizeUrl || r.tokenUrl || r.userInfoUrl || r.subjectField || r.labelField) error("A provider preset fixes its endpoints and identity fields.");
  } else {
    if (hosts.length !== 1) error("Custom OAuth endpoints must use a single API origin.");
    if (!r.authorizeUrl || !r.tokenUrl) error("Supply both OAuth authorization and token URLs.");
    if (!r.userInfoUrl && (r.subjectField || r.labelField)) error("Supply the user info URL for identity lookup.");
    for (const endpoint of [r.authorizeUrl, r.tokenUrl, r.userInfoUrl]) {
      if (!endpoint || !URL.canParse(endpoint)) continue;
      const url = new URL(endpoint);
      if (url.username || url.password || url.hash || url.search || url.protocol !== "https:") {
        error("Use HTTPS endpoints without credentials, query parameters or fragments.");
      }
      // An arbitrary service must never receive a bearer token issued for another API.
      if (url.origin !== "https://" + r.host) error("Custom OAuth endpoints must use the API origin.");
    }
  }
});
export type ConnectionRegistration = z.infer<typeof ConnectionRegistrationSchema>;

export const ConnectionChangeSchema = z.object({
  action: z.enum(["create", "rotate", "maintainers", "grant", "revoke", "suspend", "resume", "delete", "test", "disconnect", "disconnect_here"]),
  name: ConnectionNameSchema,
  registration: ConnectionRegistrationSchema.optional().describe("For create. Set kind, host or hosts, and either a service field or an OAuth clientId with preset or custom endpoints."),
  secret: z.string().trim().min(1).max(8192).regex(/^[^\r\n]+$/).optional().describe("Write-only. Omit to enter privately in Settings. CLI supports --secret-stdin."),
  revision: z.string().min(1).optional().describe("Current revision from connections_inspect for an existing registration."),
  members: z.array(z.string().min(1)).min(1).max(32).optional().describe("Complete maintainer list, using member IDs from connections_inspect members."),
  databaseId: z.string().min(1).optional().describe("Database for grant or disconnect_here."),
  api: ConnectionNameSchema.optional().describe("Local API alias for grant or disconnect_here."),
  generation: z.string().min(1).optional().describe("Request generation from connections_inspect for grant."),
  automated: z.boolean().optional().describe("Grant service-key access to automation. Defaults to false."),
  grant: z.string().min(1).optional().describe("Grant key to revoke from connections_inspect."),
}).strict().superRefine((input, ctx) => {
  const { action } = input;
  const required: Record<typeof action, string[]> = {
    create: ["registration"], rotate: ["revision"], maintainers: ["revision", "members"],
    grant: ["revision", "databaseId", "api", "generation"], revoke: ["revision", "grant"],
    suspend: ["revision"], resume: ["revision"], delete: ["revision"], test: [], disconnect: [], disconnect_here: ["databaseId", "api"],
  };
  const fields = required[action];
  for (const field of fields) {
    if (!(field in input) || input[field as keyof typeof input] === undefined) {
      ctx.addIssue({ code: "custom", path: [field], message: "Required for " + action });
    }
  }
  const allowed = new Set(["action", "name", ...fields]);
  if (action === "create" || action === "rotate") allowed.add("secret");
  if (action === "test") allowed.add("revision");
  if (action === "grant") allowed.add("automated");
  for (const field of Object.keys(input)) {
    if (!allowed.has(field)) ctx.addIssue({ code: "custom", path: [field], message: "Unexpected for " + action });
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
  tokenAuthMethod?: "body" | "basic";
  tokenBodyFormat?: "form" | "json";
  refreshUrl?: string;
  scopesHandledByProvider?: boolean;
  scopeImplications?: Record<string, string[]>;
  extraIdentityScopes?: string[];
  identity?: ProviderOAuth["identity"];
}

/** The provider endpoints and parameters an OAuth API uses, after applying its preset. */
export function resolveOAuthConfig(
  auth: Omit<PageApiOAuth, "clientId" | "clientSecret" | "tokens" | "type" | "scopes" | "preset"> & {
    preset?: OAuthPreset | "custom";
  },
): ResolvedOAuthConfig {
  const preset = auth.preset && auth.preset !== "custom" ? OAUTH_PRESETS[auth.preset] : null;
  const authorizeUrl = auth.authorizeUrl ?? preset?.authorizeUrl;
  const tokenUrl = auth.tokenUrl ?? preset?.tokenUrl;
  if (!authorizeUrl || !tokenUrl) {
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
  };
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
}
