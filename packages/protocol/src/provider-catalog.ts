import {
  awsOidcServiceHost,
  isAwsServiceEndpointHost,
  type AllowedOperationRule,
  type AwsOidcServiceId,
  type PageApiMethod,
  type ResolvedOAuthConfig,
} from "./apis.ts";
import { FlamingoError } from "./errors.ts";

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

export interface ProviderBundle {
  id: string;
  paths: string[];
  methods: PageApiMethod[];
  scopes: string[];
  /** Defaults to the provider's primary host. */
  host?: string;
  /** Curated AWS service ID for regional host resolution in `expandPresetBundles`. */
  awsService?: AwsOidcServiceId;
  tools?: string[];
  /** Optional RPC operation allowlist (e.g. AWS X-Amz-Target header or Query RPC Action= param). */
  allowedOperations?: Omit<AllowedOperationRule, "hosts">;
}

export interface ProviderAwsOidc {
  defaultRegion: string;
  defaultAudience: string;
  services: readonly AwsOidcServiceId[];
}

export interface ApiProvider {
  id: string;
  name: string;
  category?: string;
  hosts: string[];
  oauth?: ProviderOAuth;
  service?: { label: string; field: string; valuePrefix?: string };
  awsOidc?: ProviderAwsOidc;
  setup: { oauth?: string; service?: string; awsOidc?: string };
  probe?: ProviderRequest;
  /** Optional probe used for service-key credentials (e.g. API tokens that cannot call a user-only endpoint). */
  serviceProbe?: ProviderRequest;
  defaultHeaders?: Record<string, string>;
  allowedRequestHeaders?: string[];
  allowedResponseHeaders?: string[];
  bundles: ProviderBundle[];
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

const bearer = (label: string) => ({ label, field: "Authorization", valuePrefix: "Bearer " });
const get = (url: string): ProviderRequest => ({ url, method: "GET" });
const bundle = (
  id: string, paths: string[], methods: PageApiMethod[], scopes: string[] = [],
): ProviderBundle => ({ id, paths, methods, scopes });

function workspace(
  id: string, service: string, path: string, methods: PageApiMethod[], scope: string,
): ProviderBundle {
  return {
    ...bundle(id, [path], methods, ["https://www.googleapis.com/auth/" + scope]),
    host: service + ".googleapis.com",
  };
}

const AWS_READ_OPERATIONS = {
  monitoring: {
    bodyFormParam: "Action",
    values: [
      "ListMetrics",
      "GetMetricData",
      "GetMetricStatistics",
      "GetMetricWidgetImage",
      "DescribeAlarms",
      "DescribeAlarmsForMetric",
      "DescribeAlarmHistory",
      "ListDashboards",
      "GetDashboard",
      "ListMetricStreams",
      "GetMetricStream",
      "DescribeInsightRules",
      "GetInsightRuleReport",
      "DescribeAnomalyDetectors",
      "ListTagsForResource",
    ],
  },
  logs: {
    header: "X-Amz-Target",
    values: [
      "Logs_20140328.DescribeLogGroups",
      "Logs_20140328.DescribeLogStreams",
      "Logs_20140328.GetLogEvents",
      "Logs_20140328.FilterLogEvents",
      "Logs_20140328.StartQuery",
      "Logs_20140328.StopQuery",
      "Logs_20140328.GetQueryResults",
      "Logs_20140328.DescribeQueries",
      "Logs_20140328.DescribeQueryDefinitions",
      "Logs_20140328.DescribeMetricFilters",
      "Logs_20140328.DescribeSubscriptionFilters",
      "Logs_20140328.ListTagsForResource",
      "Logs_20140328.GetLogRecord",
    ],
  },
  ce: {
    header: "X-Amz-Target",
    values: [
      "AWSInsightsIndexService.GetCostAndUsage",
      "AWSInsightsIndexService.GetCostAndUsageWithResources",
      "AWSInsightsIndexService.GetCostForecast",
      "AWSInsightsIndexService.GetUsageForecast",
      "AWSInsightsIndexService.GetDimensionValues",
      "AWSInsightsIndexService.GetTags",
      "AWSInsightsIndexService.GetCostCategories",
      "AWSInsightsIndexService.DescribeCostCategoryDefinition",
      "AWSInsightsIndexService.ListCostCategoryDefinitions",
      "AWSInsightsIndexService.GetAnomalies",
      "AWSInsightsIndexService.GetAnomalyMonitors",
      "AWSInsightsIndexService.GetAnomalySubscriptions",
      "AWSInsightsIndexService.GetReservationUtilization",
      "AWSInsightsIndexService.GetReservationCoverage",
      "AWSInsightsIndexService.GetSavingsPlansUtilization",
      "AWSInsightsIndexService.GetSavingsPlansCoverage",
      "AWSInsightsIndexService.GetRightsizingRecommendation",
    ],
  },
  dynamodb: {
    header: "X-Amz-Target",
    values: [
      "DynamoDB_20120810.GetItem",
      "DynamoDB_20120810.BatchGetItem",
      "DynamoDB_20120810.TransactGetItems",
      "DynamoDB_20120810.Query",
      "DynamoDB_20120810.Scan",
      "DynamoDB_20120810.DescribeTable",
      "DynamoDB_20120810.ListTables",
      "DynamoDB_20120810.DescribeTimeToLive",
      "DynamoDB_20120810.DescribeContinuousBackups",
      "DynamoDB_20120810.DescribeEndpoints",
      "DynamoDB_20120810.DescribeLimits",
      "DynamoDB_20120810.DescribeBackup",
      "DynamoDB_20120810.ListBackups",
      "DynamoDB_20120810.DescribeGlobalTable",
      "DynamoDB_20120810.ListGlobalTables",
      "DynamoDB_20120810.ListTagsOfResource",
    ],
  },
  ec2: {
    bodyFormParam: "Action",
    values: [
      "DescribeInstances",
      "DescribeInstanceStatus",
      "DescribeInstanceTypes",
      "DescribeInstanceAttribute",
      "DescribeVpcs",
      "DescribeSubnets",
      "DescribeSecurityGroups",
      "DescribeSecurityGroupRules",
      "DescribeVolumes",
      "DescribeVolumeStatus",
      "DescribeSnapshots",
      "DescribeImages",
      "DescribeRegions",
      "DescribeAvailabilityZones",
      "DescribeAddresses",
      "DescribeNetworkInterfaces",
      "DescribeRouteTables",
      "DescribeNatGateways",
      "DescribeInternetGateways",
      "DescribeTags",
      "DescribeKeyPairs",
      "DescribeLaunchTemplates",
      "DescribeLaunchTemplateVersions",
      "DescribeAccountAttributes",
      "GetConsoleOutput",
    ],
  },
  ecs: {
    header: "X-Amz-Target",
    values: [
      "AmazonEC2ContainerServiceV20141113.ListClusters",
      "AmazonEC2ContainerServiceV20141113.DescribeClusters",
      "AmazonEC2ContainerServiceV20141113.ListServices",
      "AmazonEC2ContainerServiceV20141113.DescribeServices",
      "AmazonEC2ContainerServiceV20141113.ListTasks",
      "AmazonEC2ContainerServiceV20141113.DescribeTasks",
      "AmazonEC2ContainerServiceV20141113.ListTaskDefinitions",
      "AmazonEC2ContainerServiceV20141113.ListTaskDefinitionFamilies",
      "AmazonEC2ContainerServiceV20141113.DescribeTaskDefinition",
      "AmazonEC2ContainerServiceV20141113.ListContainerInstances",
      "AmazonEC2ContainerServiceV20141113.DescribeContainerInstances",
      "AmazonEC2ContainerServiceV20141113.DescribeCapacityProviders",
      "AmazonEC2ContainerServiceV20141113.ListTagsForResource",
    ],
  },
} satisfies Record<string, Omit<AllowedOperationRule, "hosts">>;

const providers = [
  {
    id: "github", name: "GitHub", hosts: ["api.github.com"],
    setup: { oauth: "https://github.com/settings/applications/new", service: "https://github.com/settings/personal-access-tokens/new" },
    service: bearer("Personal access token"),
    oauth: oauth("https://github.com/login/oauth/authorize", "https://github.com/login/oauth/access_token",
      { source: "probe", subjectPath: "id", labelPath: "login" },
      { pkce: true, scopeImplications: { repo: ["public_repo"], user: ["read:user", "user:email"] } }),
    defaultHeaders: { "User-Agent": "Flamingo", Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    allowedResponseHeaders: ["link", "x-ratelimit-remaining", "x-ratelimit-reset"],
    probe: get("https://api.github.com/user"),
    bundles: [
      bundle("profile", ["/user", "/user/emails"], ["GET"], ["read:user", "user:email"]),
      bundle("repos-read", ["/user/repos", "/orgs/*/repos", "/repos/*/*"], ["GET"], ["repo"]),
      bundle("issues-prs", ["/repos/*/*/issues/*", "/repos/*/*/pulls/*"], ["GET", "POST", "PATCH"], ["repo"]),
      bundle("graphql", ["/graphql"], ["POST"], ["repo"]),
    ],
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
    bundles: [
      workspace("calendar-read", "www", "/calendar/v3/*", ["GET"], "calendar.readonly"),
      workspace("calendar-write", "www", "/calendar/v3/calendars/*/events/*", ["POST", "PATCH", "PUT", "DELETE"], "calendar.events"),
      { ...workspace("calendar-mcp", "calendarmcp", "/mcp/v1", ["POST"], "calendar.events.readonly"), tools: ["list_events"] },
      workspace("gmail-read", "gmail", "/gmail/v1/users/me/*", ["GET"], "gmail.readonly"),
      workspace("gmail-send", "gmail", "/gmail/v1/users/me/messages/send", ["POST"], "gmail.send"),
      workspace("drive-read", "www", "/drive/v3/*", ["GET"], "drive.readonly"),
      workspace("drive-file", "www", "/drive/v3/files/*", ["GET", "POST", "PATCH", "DELETE"], "drive.file"),
      workspace("docs-read", "docs", "/v1/documents/*", ["GET"], "documents.readonly"),
      workspace("docs-write", "docs", "/v1/documents/*", ["POST"], "documents"),
      workspace("sheets-read", "sheets", "/v4/spreadsheets/*", ["GET"], "spreadsheets.readonly"),
      workspace("sheets-write", "sheets", "/v4/spreadsheets/*", ["POST", "PUT"], "spreadsheets"),
    ],
  },
  {
    id: "notion", name: "Notion", hosts: ["api.notion.com"],
    setup: { oauth: "https://www.notion.so/my-integrations", service: "https://www.notion.so/my-integrations" },
    service: bearer("Internal integration token"),
    oauth: oauth("https://api.notion.com/v1/oauth/authorize", "https://api.notion.com/v1/oauth/token",
      { source: "token_response", subjectPath: "owner.user.id", labelPath: "workspace_name" }, {
        tokenAuthMethod: "basic", tokenBodyFormat: "json", pkce: false,
        authorizeParams: { owner: "user" }, scopesHandledByProvider: true,
      }),
    defaultHeaders: { "Notion-Version": "2022-06-28" },
    probe: get("https://api.notion.com/v1/users/me"),
    bundles: [
      bundle("pages-read", ["/v1/pages/*", "/v1/blocks/*"], ["GET"]),
      bundle("pages-write", ["/v1/pages/*", "/v1/blocks/*"], ["POST", "PATCH"]),
      bundle("databases", ["/v1/databases/*"], ["GET", "POST", "PATCH"]),
    ],
  },
  {
    id: "slack", name: "Slack", hosts: ["slack.com"],
    setup: { oauth: "https://api.slack.com/apps", service: "https://api.slack.com/apps" },
    service: bearer("Bot or user token"),
    oauth: oauth("https://slack.com/oauth/v2/authorize", "https://slack.com/api/oauth.v2.access",
      { source: "probe", subjectPath: "user_id", labelPath: "user" },
      { scopeParam: "user_scope", scopeSeparator: ",", tokenResponsePath: "authed_user", pkce: false }),
    probe: { method: "POST", url: "https://slack.com/api/auth.test" },
    bundles: [
      bundle("channels-read", ["/api/conversations.list", "/api/conversations.info"], ["GET"], ["channels:read"]),
      bundle("messages-write", ["/api/chat.postMessage", "/api/chat.update"], ["POST"], ["chat:write"]),
      bundle("users-read", ["/api/users.list", "/api/users.info"], ["GET"], ["users:read"]),
      bundle("search", ["/api/search.messages"], ["GET"], ["search:read"]),
    ],
  },
  {
    id: "linear", name: "Linear", hosts: ["api.linear.app"],
    setup: { oauth: "https://linear.app/settings/api/applications", service: "https://linear.app/settings/account/security" },
    service: { label: "API key", field: "Authorization" },
    oauth: oauth("https://linear.app/oauth/authorize", "https://api.linear.app/oauth/token",
      { source: "probe", subjectPath: "data.viewer.id", labelPath: "data.viewer.email" },
      { pkce: true, authorizeParams: { actor: "user" }, scopeSeparator: "," }),
    probe: { method: "POST", url: "https://api.linear.app/graphql", body: { query: "{ viewer { id email name } }" } },
    bundles: [
      bundle("read", ["/graphql"], ["POST"], ["read"]),
      bundle("write", ["/graphql"], ["POST"], ["write"]),
      bundle("issues-create", ["/graphql"], ["POST"], ["issues:create"]),
    ],
  },
  {
    id: "stripe", name: "Stripe", hosts: ["api.stripe.com"],
    setup: { oauth: "https://dashboard.stripe.com/settings/connect", service: "https://dashboard.stripe.com/apikeys" },
    service: bearer("API key"),
    oauth: oauth("https://connect.stripe.com/oauth/authorize", "https://connect.stripe.com/oauth/token",
      { source: "token_response", subjectPath: "stripe_user_id" }, { pkce: false }),
    allowedRequestHeaders: ["idempotency-key", "stripe-version"],
    probe: get("https://api.stripe.com/v1/account"),
    bundles: [
      bundle("customers-read", ["/v1/customers/*"], ["GET"], ["read_only"]),
      bundle("billing-read", ["/v1/invoices/*", "/v1/subscriptions/*"], ["GET"], ["read_only"]),
      bundle("checkout-write", ["/v1/checkout/sessions/*"], ["POST"], ["read_write"]),
    ],
  },
  {
    id: "discord", name: "Discord", hosts: ["discord.com"],
    setup: { oauth: "https://discord.com/developers/applications", service: "https://discord.com/developers/applications" },
    service: { label: "Bot token", field: "Authorization", valuePrefix: "Bot " },
    oauth: oauth("https://discord.com/oauth2/authorize", "https://discord.com/api/oauth2/token",
      { source: "probe", subjectPath: "id", labelPath: "username" }, { pkce: true, extraIdentityScopes: ["identify"] }),
    probe: get("https://discord.com/api/v10/users/@me"),
    bundles: [
      bundle("identity", ["/api/v10/users/@me"], ["GET"], ["identify"]),
      bundle("guilds", ["/api/v10/users/@me/guilds"], ["GET"], ["guilds"]),
      bundle("channels-bot", ["/api/v10/channels/*/messages/*"], ["GET", "POST"]),
    ],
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
    bundles: [
      bundle("jira-read", ["/oauth/token/accessible-resources", "/ex/jira/*/rest/api/3/*"], ["GET"], ["read:jira-work"]),
      bundle("jira-write", ["/ex/jira/*/rest/api/3/issue/*"], ["POST", "PUT"], ["write:jira-work"]),
    ],
  },
  {
    id: "figma", name: "Figma", hosts: ["api.figma.com"],
    setup: { oauth: "https://www.figma.com/developers/apps", service: "https://www.figma.com/settings" },
    service: { label: "Personal access token", field: "X-Figma-Token" },
    oauth: oauth("https://www.figma.com/oauth", "https://api.figma.com/v1/oauth/token",
      { source: "probe", subjectPath: "id", labelPath: "email" }, {
        tokenAuthMethod: "basic", pkce: true, refreshUrl: "https://api.figma.com/v1/oauth/refresh",
        extraIdentityScopes: ["current_user:read"],
      }),
    probe: get("https://api.figma.com/v1/me"),
    bundles: [
      bundle("files-read", ["/v1/files/*"], ["GET"], ["file_content:read"]),
      bundle("comments-write", ["/v1/files/*/comments"], ["POST"], ["file_comments:write"]),
    ],
  },
  {
    id: "openai", name: "OpenAI", hosts: ["api.openai.com"],
    setup: { service: "https://platform.openai.com/api-keys" },
    service: bearer("API key"),
    allowedRequestHeaders: ["openai-organization", "openai-project"],
    probe: get("https://api.openai.com/v1/models"),
    bundles: [
      bundle("responses-chat", ["/v1/responses", "/v1/chat/completions"], ["POST"]),
      bundle("embeddings", ["/v1/embeddings"], ["POST"]),
      bundle("models-read", ["/v1/models/*"], ["GET"]),
    ],
  },
  {
    id: "anthropic", name: "Anthropic", hosts: ["api.anthropic.com"],
    setup: { service: "https://console.anthropic.com/settings/keys" },
    service: { label: "API key", field: "x-api-key" },
    defaultHeaders: { "anthropic-version": "2023-06-01" },
    allowedRequestHeaders: ["anthropic-beta"],
    probe: get("https://api.anthropic.com/v1/models"),
    bundles: [
      bundle("messages", ["/v1/messages"], ["POST"]),
      bundle("models-read", ["/v1/models/*"], ["GET"]),
    ],
  },
  {
    id: "cloudflare", name: "Cloudflare", category: "developer", hosts: ["api.cloudflare.com"],
    setup: {
      oauth: "https://dash.cloudflare.com/?to=/:account/manage-account/oauth-apps",
      service: "https://dash.cloudflare.com/profile/api-tokens",
    },
    service: bearer("API token (Account cfat_ or User cfut_)"),
    oauth: oauth("https://dash.cloudflare.com/oauth2/auth", "https://dash.cloudflare.com/oauth2/token",
      { source: "probe", subjectPath: "result.id", labelPath: "result.email" },
      { pkce: true, extraIdentityScopes: ["user:read", "offline_access"] }),
    probe: get("https://api.cloudflare.com/client/v4/user"),
    serviceProbe: get("https://api.cloudflare.com/client/v4/accounts?per_page=1"),
    bundles: [
      bundle("accounts-zones-read", ["/client/v4/accounts", "/client/v4/zones"], ["GET"], ["account:read", "zone:read"]),
      bundle("dns-read", ["/client/v4/zones/*/dns_records/*"], ["GET"], ["zone:read"]),
      bundle("dns-write", ["/client/v4/zones/*/dns_records/*"], ["GET", "POST", "PUT", "PATCH", "DELETE"], ["zone:read", "dns_records:edit"]),
      bundle("workers-read", [
        "/client/v4/accounts/*/workers/workers/*",
        "/client/v4/accounts/*/workers/scripts/*",
        "/client/v4/accounts/*/workers/services/*",
        "/client/v4/accounts/*/workers/subdomain",
      ], ["GET"], ["workers_scripts:read"]),
      bundle("workers-observability", ["/client/v4/accounts/*/workers/observability/telemetry/*"], ["GET", "POST"], ["workers_observability:read"]),
      bundle("d1-read", ["/client/v4/accounts/*/d1/database/*"], ["GET"], ["d1:read"]),
      bundle("d1-query", ["/client/v4/accounts/*/d1/database/*/query", "/client/v4/accounts/*/d1/database/*/raw"], ["POST"], ["d1:write"]),
      bundle("r2-read", ["/client/v4/accounts/*/r2/buckets/*"], ["GET"], ["r2:read"]),
      bundle("kv-read", ["/client/v4/accounts/*/storage/kv/namespaces/*"], ["GET"], ["workers_kv:read"]),
      bundle("pages-read", ["/client/v4/accounts/*/pages/projects/*"], ["GET"], ["pages:read"]),
      bundle("analytics-graphql", ["/client/v4/graphql"], ["POST"], ["analytics:read"]),
    ],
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
    awsOidc: {
      defaultRegion: "us-east-1",
      defaultAudience: "sts.amazonaws.com",
      services: ["s3", "monitoring", "logs", "ce", "lambda", "dynamodb", "ec2", "ecs", "sqs", "sts"],
    },
    setup: {
      awsOidc: "https://console.aws.amazon.com/iam/home#/roles",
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
    bundles: [
      { ...bundle("s3-read", ["/*"], ["GET", "HEAD"]), host: "s3.us-east-1.amazonaws.com", awsService: "s3" },
      { ...bundle("s3-write", ["/*"], ["GET", "HEAD", "PUT", "POST", "DELETE"]), host: "s3.us-east-1.amazonaws.com", awsService: "s3" },
      {
        ...bundle("cloudwatch-metrics-read", ["/"], ["POST"]),
        host: "monitoring.us-east-1.amazonaws.com",
        awsService: "monitoring",
        allowedOperations: AWS_READ_OPERATIONS.monitoring,
      },
      {
        ...bundle("cloudwatch-logs-read", ["/"], ["POST"]),
        host: "logs.us-east-1.amazonaws.com",
        awsService: "logs",
        allowedOperations: AWS_READ_OPERATIONS.logs,
      },
      {
        ...bundle("cost-explorer-read", ["/"], ["POST"]),
        host: "ce.us-east-1.amazonaws.com",
        awsService: "ce",
        allowedOperations: AWS_READ_OPERATIONS.ce,
      },
      { ...bundle("lambda-read", ["/2015-03-31/functions/*"], ["GET"]), host: "lambda.us-east-1.amazonaws.com", awsService: "lambda" },
      { ...bundle("lambda-invoke", ["/2015-03-31/functions/*/invocations"], ["POST"]), host: "lambda.us-east-1.amazonaws.com", awsService: "lambda" },
      {
        ...bundle("dynamodb-read", ["/"], ["POST"]),
        host: "dynamodb.us-east-1.amazonaws.com",
        awsService: "dynamodb",
        allowedOperations: AWS_READ_OPERATIONS.dynamodb,
      },
      {
        ...bundle("ec2-read", ["/"], ["POST"]),
        host: "ec2.us-east-1.amazonaws.com",
        awsService: "ec2",
        allowedOperations: AWS_READ_OPERATIONS.ec2,
      },
      {
        ...bundle("ecs-read", ["/"], ["POST"]),
        host: "ecs.us-east-1.amazonaws.com",
        awsService: "ecs",
        allowedOperations: AWS_READ_OPERATIONS.ecs,
      },
      { ...bundle("sqs-ops", ["/*"], ["POST"]), host: "sqs.us-east-1.amazonaws.com", awsService: "sqs" },
    ],
  },
  { id: "custom", name: "Custom API", hosts: [], setup: {}, bundles: [] },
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
      return provider.hosts.includes(lower) || (!!provider.awsOidc && isAwsServiceEndpointHost(lower));
    }),
  );
}

/** Expand to a portable connection declaration. Service keys and AWS OIDC never request OAuth scopes. */
export function expandPresetBundles(
  presetId: string,
  bundleIds: readonly string[],
  options: {
    connectionName?: string;
    kind?: "header" | "query" | "bearer" | "basic" | "headers" | "oauth2" | "aws_oidc";
    region?: string;
  } = {},
) {
  const provider = findProviderById(presetId);
  if (!provider || !bundleIds.length) throw new FlamingoError("INVALID_QUERY", "Choose a provider and at least one bundle.");
  const bundles = [...new Set(bundleIds)].map(id => {
    const selected = provider.bundles.find(bundle => bundle.id === id);
    if (!selected) throw new FlamingoError("INVALID_QUERY", `Unknown ${provider.name} bundle '${id}'.`);
    return selected;
  });
  const union = <T>(select: (bundle: ProviderBundle) => T[]) => [...new Set(bundles.flatMap(select))];
  const tools = union(bundle => bundle.tools ?? []);
  if (tools.length && bundles.some(bundle => !bundle.tools)) {
    throw new FlamingoError("INVALID_QUERY", "Declare MCP tools separately from HTTP bundles.");
  }
  const collectAllowedOperations = (
    hostFor: (bundle: ProviderBundle) => string,
  ): AllowedOperationRule[] => {
    const byKey = new Map<string, AllowedOperationRule>();
    for (const selected of bundles) {
      if (!selected.allowedOperations) continue;
      const host = hostFor(selected);
      const { header, bodyFormParam, values } = selected.allowedOperations;
      const key = `${host}\0${header ?? ""}\0${bodyFormParam ?? ""}`;
      const existing = byKey.get(key);
      if (existing) {
        existing.values = [...new Set([...existing.values, ...values])];
      } else {
        byKey.set(key, {
          hosts: [host],
          ...(header ? { header } : {}),
          ...(bodyFormParam ? { bodyFormParam } : {}),
          values: [...values],
        });
      }
    }
    return [...byKey.values()];
  };

  if (provider.awsOidc) {
    if (options.kind && options.kind !== "aws_oidc") {
      throw new FlamingoError("INVALID_QUERY", `Unsupported credential type for ${provider.name}.`);
    }
    const region = options.region ?? provider.awsOidc.defaultRegion;
    const resolveAwsHost = (selected: ProviderBundle): string => {
      if (selected.awsService) {
        const derived = awsOidcServiceHost(selected.awsService, region);
        if (!derived) {
          throw new FlamingoError("INVALID_QUERY", `AWS service '${selected.awsService}' is not supported in region '${region}'.`);
        }
        return derived;
      }
      return selected.host ?? provider.hosts[0]!;
    };
    const hosts = union(selected => [resolveAwsHost(selected)]);
    const allowedOperations = collectAllowedOperations(resolveAwsHost);
    return {
      hosts,
      paths: union(bundle => bundle.paths),
      methods: union(bundle => bundle.methods),
      auth: {
        type: "connection" as const,
        name: options.connectionName ?? provider.id,
        scopes: [] as string[],
        tools,
        ...(allowedOperations.length ? { allowedOperations } : {}),
      },
    };
  }
  const useOAuth = options.kind ? options.kind === "oauth2" : !!provider.oauth;
  if (useOAuth ? !provider.oauth : !provider.service) {
    throw new FlamingoError("INVALID_QUERY", `Unsupported credential type for ${provider.name}.`);
  }
  const allowedOperations = collectAllowedOperations(selected => selected.host ?? provider.hosts[0]!);
  return {
    hosts: union(bundle => [bundle.host ?? provider.hosts[0]!]),
    paths: union(bundle => bundle.paths),
    methods: union(bundle => bundle.methods),
    auth: {
      type: "connection" as const,
      name: options.connectionName ?? provider.id,
      scopes: useOAuth ? union(bundle => bundle.scopes) : [],
      tools,
      ...(allowedOperations.length ? { allowedOperations } : {}),
    },
  };
}

// Check the unnormalized path before matching. Reject nested percent escapes too.
function safePath(path: string): boolean {
  return path.startsWith("/") && !/\.\.|\/\/|\\|[?#\x00-\x1f\x7f]|%(?:2f|5c|2e|25)|\/\.(?:\/|$)/i.test(path);
}

/** A terminal wildcard includes its parent. Every interior wildcard consumes one segment. */
export function matchApiPath(allowedPattern: string, requestPath: string): boolean {
  if (!safePath(allowedPattern) || !safePath(requestPath)) return false;
  if (!allowedPattern.includes("*")) return allowedPattern === requestPath;
  const pattern = allowedPattern.split("/");
  const path = requestPath.split("/");
  const prefix = pattern.at(-1) === "*";
  if (prefix) pattern.pop();
  if (prefix ? path.length < pattern.length : path.length !== pattern.length) return false;
  return pattern.every((part, i) => part === "*" ? !!path[i] : !part.includes("*") && part === path[i]);
}
