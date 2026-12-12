import { z } from "zod";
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

export const OAUTH_PRESETS = {
  github: {
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    scopeParam: "scope",
    scopeSeparator: " ",
    authorizeParams: {},
    tokenResponsePath: null,
  },
  google: {
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopeParam: "scope",
    scopeSeparator: " ",
    // Ask for a refresh token every time so connections survive the 1-hour access token.
    authorizeParams: { access_type: "offline", prompt: "consent" },
    tokenResponsePath: null,
  },
  slack: {
    authorizeUrl: "https://slack.com/oauth/v2/authorize",
    tokenUrl: "https://slack.com/api/oauth.v2.access",
    // User tokens: act as the person who connected, not as a bot.
    scopeParam: "user_scope",
    scopeSeparator: ",",
    authorizeParams: {},
    tokenResponsePath: "authed_user",
  },
} as const satisfies Record<string, ResolvedOAuthConfig>;

export type OAuthPreset = keyof typeof OAUTH_PRESETS;

/** Portable request for a maintainer-approved org connection. No credentials or grant IDs on disk. */
export const ConnectionNameSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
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
      preset: z.enum(Object.keys(OAUTH_PRESETS) as [OAuthPreset, ...OAuthPreset[]]).optional(),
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
}

/** The provider endpoints and parameters an OAuth API uses, after applying its preset. */
export function resolveOAuthConfig(auth: PageApiOAuth): ResolvedOAuthConfig {
  const preset = auth.preset ? OAUTH_PRESETS[auth.preset] : null;
  const authorizeUrl = auth.authorizeUrl ?? preset?.authorizeUrl;
  const tokenUrl = auth.tokenUrl ?? preset?.tokenUrl;
  if (!authorizeUrl || !tokenUrl) {
    throw new Error("OAuth API needs a preset or both authorizeUrl and tokenUrl.");
  }
  return {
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
