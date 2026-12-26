import { isAwsServiceEndpointHost, type ResolvedOAuthConfig } from "./apis.ts";

export interface ProviderRequest {
  url: string;
  method: "GET" | "POST";
  body?: { query: string };
}

export interface ProviderOAuth extends ResolvedOAuthConfig {
  identity: {
    source: "token_response" | "probe";
    subjectPath: string;
    labelPath?: string;
  };
}

/** AWS signs each request instead of taking a token: with a role's temporary credentials, or an access key. */
export interface ProviderAws {
  defaultRegion: string;
  /** The audience of the OIDC token a keyless connection assumes its role with. */
  defaultAudience: string;
}

export interface ApiProvider {
  id: string;
  name: string;
  category?: string;
  hosts: string[];
  oauth?: ProviderOAuth;
  service?: { label: string; field: string; valuePrefix?: string; secretPlaceholder?: string };
  aws?: ProviderAws;
  setup: { oauth?: string; service?: string; awsOidc?: string; awsAccessKey?: string };
  probe?: ProviderRequest;
  /** Optional probe used for service-key credentials (e.g. API tokens that cannot call a user-only endpoint). */
  serviceProbe?: ProviderRequest;
  defaultHeaders?: Record<string, string>;
  allowedRequestHeaders?: string[];
  allowedResponseHeaders?: string[];
}

function oauth(
  authorizeUrl: string,
  tokenUrl: string,
  identity: ProviderOAuth["identity"],
  options: Partial<Omit<ProviderOAuth, "authorizeUrl" | "tokenUrl" | "identity">> = {},
): ProviderOAuth {
  return {
    authorizeUrl, tokenUrl, identity, scopeParam: "scope", scopeSeparator: " ",
    authorizeParams: {}, tokenResponsePath: null, ...options,
  };
}

const bearer = (label: string, secretPlaceholder?: string) => ({
  label,
  field: "Authorization",
  valuePrefix: "Bearer ",
  ...(secretPlaceholder ? { secretPlaceholder } : {}),
});
const get = (url: string): ProviderRequest => ({ url, method: "GET" });

const providers = [
  {
    id: "github", name: "GitHub", hosts: ["api.github.com"],
    setup: { oauth: "https://github.com/settings/applications/new", service: "https://github.com/settings/personal-access-tokens/new" },
    service: bearer("Personal access token", "ghp_... or github_pat_..."),
    oauth: oauth("https://github.com/login/oauth/authorize", "https://github.com/login/oauth/access_token",
      { source: "probe", subjectPath: "id", labelPath: "login" },
      { pkce: true, scopeImplications: { repo: ["public_repo"], user: ["read:user", "user:email"] } }),
    defaultHeaders: { "User-Agent": "Flamingo", Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    allowedResponseHeaders: ["link", "x-ratelimit-remaining", "x-ratelimit-reset"],
    probe: get("https://api.github.com/user"),
  },
  {
    id: "google-workspace", name: "Google Workspace",
    hosts: ["www.googleapis.com", "gmail.googleapis.com", "docs.googleapis.com", "sheets.googleapis.com",
      "people.googleapis.com", "calendarmcp.googleapis.com"],
    setup: { oauth: "https://console.cloud.google.com/auth/clients" },
    oauth: oauth("https://accounts.google.com/o/oauth2/v2/auth", "https://oauth2.googleapis.com/token",
      { source: "probe", subjectPath: "sub", labelPath: "email" }, {
        pkce: true, extraIdentityScopes: ["openid", "email"],
        authorizeParams: { access_type: "offline", prompt: "consent", include_granted_scopes: "true" },
      }),
    probe: get("https://www.googleapis.com/oauth2/v3/userinfo"),
  },
  {
    id: "notion", name: "Notion", hosts: ["api.notion.com"],
    setup: { oauth: "https://www.notion.so/my-integrations", service: "https://www.notion.so/my-integrations" },
    service: bearer("Internal integration token", "ntn_... or secret_..."),
    oauth: oauth("https://api.notion.com/v1/oauth/authorize", "https://api.notion.com/v1/oauth/token",
      { source: "token_response", subjectPath: "owner.user.id", labelPath: "workspace_name" }, {
        tokenAuthMethod: "basic", tokenBodyFormat: "json", pkce: false,
        authorizeParams: { owner: "user" }, scopesHandledByProvider: true,
      }),
    defaultHeaders: { "Notion-Version": "2022-06-28" },
    probe: get("https://api.notion.com/v1/users/me"),
  },
  {
    id: "slack", name: "Slack", hosts: ["slack.com"],
    setup: { oauth: "https://api.slack.com/apps", service: "https://api.slack.com/apps" },
    service: bearer("Bot or user token", "xoxb-... or xoxp-..."),
    oauth: oauth("https://slack.com/oauth/v2/authorize", "https://slack.com/api/oauth.v2.access",
      { source: "probe", subjectPath: "user_id", labelPath: "user" },
      { scopeParam: "user_scope", scopeSeparator: ",", tokenResponsePath: "authed_user", pkce: false }),
    probe: { method: "POST", url: "https://slack.com/api/auth.test" },
  },
  {
    id: "linear", name: "Linear", hosts: ["api.linear.app"],
    setup: { oauth: "https://linear.app/settings/api/applications", service: "https://linear.app/settings/account/security" },
    service: { label: "API key", field: "Authorization", secretPlaceholder: "lin_api_..." },
    oauth: oauth("https://linear.app/oauth/authorize", "https://api.linear.app/oauth/token",
      { source: "probe", subjectPath: "data.viewer.id", labelPath: "data.viewer.email" },
      { pkce: true, authorizeParams: { actor: "user" }, scopeSeparator: "," }),
    probe: { method: "POST", url: "https://api.linear.app/graphql", body: { query: "{ viewer { id email name } }" } },
  },
  {
    id: "stripe", name: "Stripe", hosts: ["api.stripe.com"],
    setup: { oauth: "https://dashboard.stripe.com/settings/connect", service: "https://dashboard.stripe.com/apikeys" },
    service: bearer("API key", "sk_live_... or rk_live_..."),
    oauth: oauth("https://connect.stripe.com/oauth/authorize", "https://connect.stripe.com/oauth/token",
      { source: "token_response", subjectPath: "stripe_user_id" }, { pkce: false }),
    allowedRequestHeaders: ["idempotency-key", "stripe-version"],
    probe: get("https://api.stripe.com/v1/account"),
  },
  {
    id: "discord", name: "Discord", hosts: ["discord.com"],
    setup: { oauth: "https://discord.com/developers/applications", service: "https://discord.com/developers/applications" },
    service: { label: "Bot token", field: "Authorization", valuePrefix: "Bot " },
    oauth: oauth("https://discord.com/oauth2/authorize", "https://discord.com/api/oauth2/token",
      { source: "probe", subjectPath: "id", labelPath: "username" }, { pkce: true, extraIdentityScopes: ["identify"] }),
    probe: get("https://discord.com/api/v10/users/@me"),
  },
  {
    id: "jira", name: "Jira / Atlassian", hosts: ["api.atlassian.com"],
    setup: { oauth: "https://developer.atlassian.com/console/myapps/", service: "https://id.atlassian.com/manage-profile/security/api-tokens" },
    service: { label: "API token (base64 of email:token)", field: "Authorization", valuePrefix: "Basic " },
    oauth: oauth("https://auth.atlassian.com/authorize", "https://auth.atlassian.com/oauth/token",
      { source: "probe", subjectPath: "account_id", labelPath: "name" }, {
        tokenBodyFormat: "json", pkce: false, extraIdentityScopes: ["read:me", "offline_access"],
        authorizeParams: { audience: "api.atlassian.com", prompt: "consent" },
      }),
    probe: get("https://api.atlassian.com/me"),
  },
  {
    id: "figma", name: "Figma", hosts: ["api.figma.com"],
    setup: { oauth: "https://www.figma.com/developers/apps", service: "https://www.figma.com/settings" },
    service: { label: "Personal access token", field: "X-Figma-Token", secretPlaceholder: "figd_..." },
    oauth: oauth("https://www.figma.com/oauth", "https://api.figma.com/v1/oauth/token",
      { source: "probe", subjectPath: "id", labelPath: "email" }, {
        tokenAuthMethod: "basic", pkce: true, refreshUrl: "https://api.figma.com/v1/oauth/refresh",
        extraIdentityScopes: ["current_user:read"],
      }),
    probe: get("https://api.figma.com/v1/me"),
  },
  {
    id: "openai", name: "OpenAI", hosts: ["api.openai.com"],
    setup: { service: "https://platform.openai.com/api-keys" },
    service: bearer("API key", "sk-..."),
    allowedRequestHeaders: ["openai-organization", "openai-project"],
    probe: get("https://api.openai.com/v1/models"),
  },
  {
    id: "anthropic", name: "Anthropic", hosts: ["api.anthropic.com"],
    setup: { service: "https://console.anthropic.com/settings/keys" },
    service: { label: "API key", field: "x-api-key", secretPlaceholder: "sk-ant-..." },
    defaultHeaders: { "anthropic-version": "2023-06-01" },
    allowedRequestHeaders: ["anthropic-beta"],
    probe: get("https://api.anthropic.com/v1/models"),
  },
  {
    id: "cloudflare", name: "Cloudflare", category: "developer", hosts: ["api.cloudflare.com"],
    setup: {
      oauth: "https://dash.cloudflare.com/?to=/:account/manage-account/oauth-apps",
      service: "https://dash.cloudflare.com/profile/api-tokens",
    },
    service: bearer("API token (Account cfat_ or User cfut_)", "cfat_... or cfut_..."),
    oauth: oauth("https://dash.cloudflare.com/oauth2/auth", "https://dash.cloudflare.com/oauth2/token",
      { source: "probe", subjectPath: "result.id", labelPath: "result.email" },
      { pkce: true, extraIdentityScopes: ["user:read", "offline_access"] }),
    probe: get("https://api.cloudflare.com/client/v4/user"),
    serviceProbe: get("https://api.cloudflare.com/client/v4/accounts?per_page=1"),
  },
  {
    id: "aws",
    name: "AWS",
    category: "developer",
    hosts: [
      "s3.us-east-1.amazonaws.com",
      "monitoring.us-east-1.amazonaws.com",
      "logs.us-east-1.amazonaws.com",
      "ce.us-east-1.amazonaws.com",
      "lambda.us-east-1.amazonaws.com",
      "dynamodb.us-east-1.amazonaws.com",
      "ec2.us-east-1.amazonaws.com",
      "ecs.us-east-1.amazonaws.com",
      "sqs.us-east-1.amazonaws.com",
    ],
    aws: {
      defaultRegion: "us-east-1",
      defaultAudience: "sts.amazonaws.com",
    },
    setup: {
      awsOidc: "https://console.aws.amazon.com/iam/home#/roles",
      awsAccessKey: "https://console.aws.amazon.com/iam/home#/users",
    },
    allowedRequestHeaders: [
      "x-amz-target",
      "x-amz-invocation-type",
      "x-amz-log-type",
      "x-amz-client-context",
      "range",
      "if-match",
      "if-modified-since",
    ],
    allowedResponseHeaders: [
      "x-amzn-requestid",
      "x-amzn-errortype",
      "x-amz-request-id",
      "x-amz-id-2",
      "x-amz-version-id",
      "x-amz-executed-version",
      "x-amz-function-error",
      "last-modified",
    ],
  },
  { id: "custom", name: "Custom API", hosts: [], setup: {} },
] as const satisfies readonly ApiProvider[];

export type ProviderId = typeof providers[number]["id"];
export type OAuthProviderId = Extract<typeof providers[number], { oauth: ProviderOAuth }>["id"];
export type Provider = ApiProvider & { id: ProviderId };
export const PROVIDER_CATALOG: readonly Provider[] = providers;

export function findProviderById(id: string): Provider | undefined {
  const canonical = id === "google" ? "google-workspace" : id;
  return PROVIDER_CATALOG.find(provider => provider.id === canonical);
}

/** Only suggest a preset when it owns every destination. */
export function matchProviderByHosts(hosts: readonly string[]): Provider | undefined {
  if (!hosts.length) return undefined;
  return PROVIDER_CATALOG.find(provider =>
    hosts.every(host => {
      const lower = host.toLowerCase();
      return provider.hosts.includes(lower) || (!!provider.aws && isAwsServiceEndpointHost(lower));
    }),
  );
}
