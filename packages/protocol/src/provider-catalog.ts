import {
  awsOidcServiceHost,
  GrantedResourceSchema,
  isAwsServiceEndpointHost,
  type AllowedOperationRule,
  type ApiAccessResourceTypeInfo,
  type AwsOidcServiceId,
  type CustomResourceType,
  type GrantedResource,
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

export interface ProviderResourceOption {
  id: string;
  label: string;
  subtitle?: string;
}

export interface ProviderResourceDiscovery {
  /** HTTP request to discover selectable resources (run server-side by Flamingo, NEVER by the page). */
  method?: "GET" | "POST";
  url: string;
  /** Optional JSON request body for POST discovery endpoints (e.g. Linear GraphQL, Notion Search). */
  body?: string;
  /** Optional parent resource kind used to resolve the `{parent}` URL placeholder. */
  parentKind?: string;
  /** When `true` with `parentKind`, discovered resource IDs are stored as `<parentId>/<rawId>`. */
  scopeIdToParent?: boolean;
  /** Optional dotted path to the array inside JSON response (omit if root is an array). */
  itemsPath?: string;
  /** Response format (`"json"` by default, or `"xml"` with `xmlItemTag`). */
  format?: "json" | "xml";
  /** Repeating XML element tag name when `format` is `"xml"`. */
  xmlItemTag?: string;
  idField: string;
  labelField: string;
  /** Optional dotted/nested path to the label (overrides `labelField` when set). */
  labelPath?: string;
  subtitleField?: string;
  /** Optional dotted/nested path to the subtitle (overrides `subtitleField` when set). */
  subtitlePath?: string;
  /** Optional static options (e.g. AWS regions) that need no network call. */
  staticOptions?: readonly ProviderResourceOption[];
  /** Optional extra headers (e.g. GitHub Accept header). */
  headers?: Readonly<Record<string, string>>;
}

export interface ProviderResourceMatchRule {
  /** Optional host template (`{id}` = resource ID, `*` = single DNS label, `**` = one or more labels). */
  host?: string;
  /** Optional path template (`{id}` / `{encodedId}`, single-segment `*`, or trailing `/*`). */
  path?: string;
}

export interface ProviderResourceType {
  kind: string;
  label: string;
  pluralLabel: string;
  description: string;
  /** How Flamingo discovers selectable items for the trusted Shell picker. */
  discovery: ProviderResourceDiscovery;
  /**
   * Optional scope filter restricting when this resource type's constraints apply.
   * Requests outside `appliesTo` are not governed by this resource type.
   */
  appliesTo?: {
    hosts?: readonly string[];
    pathPrefixes?: readonly string[];
    /** Optional regex matched against the decoded request pathname. */
    pathPattern?: string;
  };
  /**
   * Path-prefix templates compiled when a resource is selected (`{id}` = raw ID validated against
   * `idPattern`, `{encodedId}` = `encodeURIComponent(id)`, and `{parent}`/`{leaf}` split a
   * `<parent>/<leaf>` ID on its first `/`). Supports single-segment `*` wildcards and a trailing
   * `/*` suffix wildcard.
   * Example for GitHub repo `owner/repo`: `["/repos/{id}", "/repos/{id}/*"]`.
   */
  pathTemplates?: readonly string[];
  /** Optional host templates (e.g. AWS region `**.{id}.amazonaws.com`). */
  hostTemplates?: readonly string[];
  /**
   * Optional declarative host+path match rules. A rule matches when both its `host` (if present)
   * and `path` (if present) match; a granted resource permits the request if any rule matches.
   */
  matchRules?: readonly ProviderResourceMatchRule[];
  /** Optional regex validating resource IDs before compiling constraints (prevents path injection). */
  idPattern?: string;
  /** Optional regex rejecting otherwise pattern-matching IDs (e.g. IPv4 literals or adjacent separators). */
  disallowPattern?: string;
  /** Optional normalization applied when comparing resource IDs against request segments. */
  idNormalize?: "strip-hyphens" | "lowercase";
  /** Whether selecting this resource constrains proxied API requests server-side (true by default). */
  enforced?: boolean;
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
  resourceTypes?: readonly ProviderResourceType[];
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
    resourceTypes: [
      {
        kind: "repo",
        label: "Repository",
        pluralLabel: "Repositories",
        description: "Limit GitHub API access to specific repositories.",
        discovery: {
          method: "GET",
          url: "https://api.github.com/user/repos?per_page=100&sort=updated",
          idField: "full_name",
          labelField: "full_name",
          subtitleField: "description",
          headers: { Accept: "application/vnd.github+json" },
        },
        idPattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$",
        pathTemplates: ["/repos/{id}", "/repos/{id}/*"],
        enforced: true,
      },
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
    resourceTypes: [
      {
        kind: "calendar",
        label: "Calendar",
        pluralLabel: "Calendars",
        description: "Limit Google Calendar API access to specific calendars.",
        discovery: {
          method: "GET",
          url: "https://www.googleapis.com/calendar/v3/users/me/calendarList",
          itemsPath: "items",
          idField: "id",
          labelField: "summary",
          subtitleField: "timeZone",
        },
        idPattern: "^[^/\\s?#]{1,256}$",
        appliesTo: {
          hosts: ["www.googleapis.com"],
          pathPrefixes: ["/calendar/v3/calendars/"],
        },
        pathTemplates: ["/calendar/v3/calendars/{encodedId}", "/calendar/v3/calendars/{encodedId}/*"],
        enforced: true,
      },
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
    resourceTypes: [
      {
        kind: "database",
        label: "Notion Database",
        pluralLabel: "Notion Databases",
        description: "Limit Notion /v1/databases/* endpoints to specific databases (pages and blocks endpoints are governed by connection scopes).",
        discovery: {
          method: "POST",
          url: "https://api.notion.com/v1/search",
          body: JSON.stringify({ filter: { value: "database", property: "object" }, page_size: 50 }),
          headers: { "Content-Type": "application/json", "Notion-Version": "2022-06-28" },
          itemsPath: "results",
          idField: "id",
          labelField: "title.0.plain_text",
          subtitleField: "url",
        },
        idPattern: "^(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$",
        idNormalize: "strip-hyphens",
        appliesTo: {
          hosts: ["api.notion.com"],
          pathPrefixes: ["/v1/databases/"],
        },
        pathTemplates: ["/v1/databases/{id}", "/v1/databases/{id}/*"],
        enforced: true,
      },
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
    resourceTypes: [
      {
        kind: "channel",
        label: "Channel",
        pluralLabel: "Channels",
        description: "Select specific Slack channels for this workspace.",
        discovery: {
          method: "GET",
          url: "https://slack.com/api/conversations.list?types=public_channel,private_channel&limit=200",
          itemsPath: "channels",
          idField: "id",
          labelField: "name",
        },
        idPattern: "^[CGD][A-Z0-9]{8,}$",
        enforced: false,
      },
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
    resourceTypes: [
      {
        kind: "team",
        label: "Linear Team",
        pluralLabel: "Linear Teams",
        description: "Select specific Linear teams for this workspace.",
        discovery: {
          method: "POST",
          url: "https://api.linear.app/graphql",
          body: JSON.stringify({ query: "{ teams { nodes { id name key } } }" }),
          headers: { "Content-Type": "application/json" },
          itemsPath: "data.teams.nodes",
          idField: "id",
          labelField: "name",
          subtitleField: "key",
        },
        idPattern: "^[a-fA-F0-9-]{36}$",
        enforced: false,
      },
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
    resourceTypes: [
      {
        kind: "account",
        label: "Account",
        pluralLabel: "Accounts",
        description: "Limit Cloudflare API access to specific accounts.",
        discovery: {
          method: "GET",
          url: "https://api.cloudflare.com/client/v4/accounts?per_page=50",
          itemsPath: "result",
          idField: "id",
          labelField: "name",
        },
        idPattern: "^[a-fA-F0-9]{32}$",
        pathTemplates: ["/client/v4/accounts/{id}", "/client/v4/accounts/{id}/*"],
        enforced: true,
      },
      {
        kind: "zone",
        label: "Zone",
        pluralLabel: "Zones",
        description: "Limit Cloudflare API access to specific DNS zones.",
        discovery: {
          method: "GET",
          url: "https://api.cloudflare.com/client/v4/zones?per_page=50",
          itemsPath: "result",
          idField: "id",
          labelField: "name",
          subtitleField: "status",
        },
        idPattern: "^[a-fA-F0-9]{32}$",
        pathTemplates: ["/client/v4/zones/{id}", "/client/v4/zones/{id}/*"],
        enforced: true,
      },
      {
        kind: "worker",
        label: "Worker",
        pluralLabel: "Workers",
        description: "Limit Cloudflare Workers API access to specific scripts.",
        discovery: {
          method: "GET",
          url: "https://api.cloudflare.com/client/v4/accounts/{parent}/workers/scripts",
          itemsPath: "result",
          idField: "id",
          labelField: "id",
          parentKind: "account",
          scopeIdToParent: true,
        },
        idPattern: "^[a-fA-F0-9]{32}/[a-z0-9][a-z0-9_-]{0,62}$",
        appliesTo: {
          hosts: ["api.cloudflare.com"],
          pathPattern: "^/client/v4/accounts/[^/]+/workers/(scripts|services|workers)/",
        },
        pathTemplates: [
          "/client/v4/accounts/{parent}/workers/scripts/{leaf}",
          "/client/v4/accounts/{parent}/workers/scripts/{leaf}/*",
          "/client/v4/accounts/{parent}/workers/services/{leaf}",
          "/client/v4/accounts/{parent}/workers/services/{leaf}/*",
          "/client/v4/accounts/{parent}/workers/workers/{leaf}",
          "/client/v4/accounts/{parent}/workers/workers/{leaf}/*",
        ],
        enforced: true,
      },
      {
        kind: "d1",
        label: "D1 Database",
        pluralLabel: "D1 Databases",
        description: "Limit Cloudflare D1 API access to specific databases.",
        discovery: {
          method: "GET",
          url: "https://api.cloudflare.com/client/v4/accounts/{parent}/d1/database",
          itemsPath: "result",
          idField: "uuid",
          labelField: "name",
          subtitleField: "uuid",
          parentKind: "account",
        },
        idPattern: "^[a-fA-F0-9-]{36}$",
        appliesTo: {
          hosts: ["api.cloudflare.com"],
          pathPattern: "^/client/v4/accounts/[^/]+/d1/database/",
        },
        pathTemplates: [
          "/client/v4/accounts/*/d1/database/{id}",
          "/client/v4/accounts/*/d1/database/{id}/*",
        ],
        enforced: true,
      },
      {
        kind: "r2_bucket",
        label: "R2 Bucket",
        pluralLabel: "R2 Buckets",
        description: "Limit Cloudflare R2 API access to specific buckets.",
        discovery: {
          method: "GET",
          url: "https://api.cloudflare.com/client/v4/accounts/{parent}/r2/buckets",
          itemsPath: "result.buckets",
          idField: "name",
          labelField: "name",
          parentKind: "account",
          scopeIdToParent: true,
        },
        idPattern: "^[a-fA-F0-9]{32}/[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$",
        appliesTo: {
          hosts: ["api.cloudflare.com"],
          pathPattern: "^/client/v4/accounts/[^/]+/r2/buckets/",
        },
        pathTemplates: [
          "/client/v4/accounts/{parent}/r2/buckets/{leaf}",
          "/client/v4/accounts/{parent}/r2/buckets/{leaf}/*",
        ],
        enforced: true,
      },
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
    resourceTypes: [
      {
        kind: "region",
        label: "AWS Region",
        pluralLabel: "AWS Regions",
        description: "Limit AWS API requests to specific regions.",
        discovery: {
          url: "",
          idField: "id",
          labelField: "label",
          subtitleField: "subtitle",
          staticOptions: [
            { id: "us-east-1", label: "US East (N. Virginia)", subtitle: "us-east-1" },
            { id: "us-east-2", label: "US East (Ohio)", subtitle: "us-east-2" },
            { id: "us-west-2", label: "US West (Oregon)", subtitle: "us-west-2" },
            { id: "eu-west-1", label: "Europe (Ireland)", subtitle: "eu-west-1" },
            { id: "eu-central-1", label: "Europe (Frankfurt)", subtitle: "eu-central-1" },
            { id: "af-south-1", label: "Africa (Cape Town)", subtitle: "af-south-1" },
            { id: "ap-southeast-1", label: "Asia Pacific (Singapore)", subtitle: "ap-southeast-1" },
            { id: "ap-northeast-1", label: "Asia Pacific (Tokyo)", subtitle: "ap-northeast-1" },
          ],
        },
        idPattern: "^[a-z]{2}(-[a-z]+)+-[0-9]+$",
        hostTemplates: [
          "**.{id}.amazonaws.com",
          "**.{id}.amazonaws.com.cn",
          "ce.us-east-1.amazonaws.com",
          "sts.amazonaws.com",
          "sts.{id}.amazonaws.com",
        ],
        enforced: true,
      },
      {
        kind: "s3_bucket",
        label: "S3 Bucket",
        pluralLabel: "S3 Buckets",
        description: "Limit Amazon S3 access to specific buckets.",
        discovery: {
          method: "GET",
          url: "https://s3.{region}.amazonaws.com/",
          format: "xml",
          xmlItemTag: "Bucket",
          idField: "Name",
          labelField: "Name",
        },
        idPattern: "^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$",
        disallowPattern: "\\.\\.|\\.-|-\\.|^\\d{1,3}(?:\\.\\d{1,3}){3}$",
        appliesTo: {
          hosts: [
            "**.s3.**.amazonaws.com",
            "**.s3.amazonaws.com",
            "**.s3-*.amazonaws.com",
            "s3.**.amazonaws.com",
            "s3-*.amazonaws.com",
            "s3.amazonaws.com",
            "**.s3.**.amazonaws.com.cn",
            "**.s3-*.amazonaws.com.cn",
            "s3.**.amazonaws.com.cn",
            "s3-*.amazonaws.com.cn",
          ],
        },
        matchRules: [
          { host: "{id}.s3.*.amazonaws.com" },
          { host: "{id}.s3.dualstack.*.amazonaws.com" },
          { host: "{id}.s3.amazonaws.com" },
          { host: "{id}.s3-*.amazonaws.com" },
          { host: "{id}.s3.*.amazonaws.com.cn" },
          { host: "{id}.s3.dualstack.*.amazonaws.com.cn" },
          { host: "s3.*.amazonaws.com", path: "/{id}" },
          { host: "s3.*.amazonaws.com", path: "/{id}/*" },
          { host: "s3.dualstack.*.amazonaws.com", path: "/{id}" },
          { host: "s3.dualstack.*.amazonaws.com", path: "/{id}/*" },
          { host: "s3.amazonaws.com", path: "/{id}" },
          { host: "s3.amazonaws.com", path: "/{id}/*" },
          { host: "s3-*.amazonaws.com", path: "/{id}" },
          { host: "s3-*.amazonaws.com", path: "/{id}/*" },
          { host: "s3.*.amazonaws.com.cn", path: "/{id}" },
          { host: "s3.*.amazonaws.com.cn", path: "/{id}/*" },
          { host: "s3.dualstack.*.amazonaws.com.cn", path: "/{id}" },
          { host: "s3.dualstack.*.amazonaws.com.cn", path: "/{id}/*" },
        ],
        enforced: true,
      },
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

const RESOURCE_HOST_RE =
  /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const DANGEROUS_PATH_ESCAPE_RE = /%(?:2f|5c|2e|25|0[0-9a-f]|1[0-9a-f]|7f)/i;

export type ResourceAccessCheckResult =
  | { ok: true }
  | { ok: false; reason: string; hint: string };

/** Look up a provider's declarative resource type by kind. */
export function findProviderResourceType(
  providerId: ProviderId | "google",
  kind: string,
): ProviderResourceType | null {
  const provider = findProviderById(providerId);
  return provider?.resourceTypes?.find((rt) => rt.kind === kind) ?? null;
}

/**
 * Merge built-in provider catalog resource types with custom `flamingo:apis.resourceTypes`.
 *
 * Catalog types always appear first and take precedence over custom types with the same `kind`
 * (preventing a custom entry from disarming an enforced catalog kind). Custom types are marked
 * `enforced: false` at the HTTP proxy layer.
 */
export function mergeApiAvailableResourceTypes(
  providerId: string | null | undefined,
  customResourceTypes?: readonly CustomResourceType[],
): ApiAccessResourceTypeInfo[] {
  const provider = providerId ? findProviderById(providerId) : undefined;
  const merged: ApiAccessResourceTypeInfo[] = [];
  const seen = new Set<string>();
  for (const rt of provider?.resourceTypes ?? []) {
    if (seen.has(rt.kind)) continue;
    seen.add(rt.kind);
    merged.push({
      kind: rt.kind,
      label: rt.label,
      pluralLabel: rt.pluralLabel,
      description: rt.description,
      enforced: rt.enforced !== false,
    });
  }
  for (const ct of customResourceTypes ?? []) {
    if (seen.has(ct.kind)) continue;
    seen.add(ct.kind);
    merged.push({
      kind: ct.kind,
      label: ct.label,
      pluralLabel: ct.pluralLabel ?? `${ct.label}s`,
      description: ct.description ?? "",
      enforced: false,
    });
  }
  return merged;
}

function isSafeResourceId(id: string): boolean {
  if (!id || id.length > 256) return false;
  if (id.startsWith("/") || id.endsWith("/")) return false;
  if (/\.\.|\/\/|\\|[?#\x00-\x1f\x7f]|%(?:2e|2f|5c|25)/i.test(id)) return false;
  return id.split("/").every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

function matchesResourceIdPatterns(
  resourceType: Pick<ProviderResourceType, "idPattern" | "disallowPattern">,
  id: string,
): boolean {
  if (resourceType.idPattern && !new RegExp(resourceType.idPattern).test(id)) return false;
  if (resourceType.disallowPattern && new RegExp(resourceType.disallowPattern).test(id)) return false;
  return true;
}

function isValidResourceIdForType(
  resourceType: ProviderResourceType,
  id: string,
): boolean {
  return isSafeResourceId(id) && matchesResourceIdPatterns(resourceType, id);
}

/** Validate a granted resource against its provider catalog entry and ID safety rules. */
export function validateGrantedResource(
  providerId: ProviderId | "google",
  resource: GrantedResource,
): GrantedResource {
  const parsed = GrantedResourceSchema.safeParse(resource);
  if (!parsed.success) {
    throw new FlamingoError("INVALID_QUERY", "Invalid granted resource.", {
      details: { providerId, issues: parsed.error.issues },
      hint: "Provide a valid { kind, id, label } resource matching the provider catalog.",
    });
  }
  const provider = findProviderById(providerId);
  if (!provider) {
    throw new FlamingoError("INVALID_QUERY", `Unknown provider '${providerId}'.`, {
      details: { providerId },
      hint: "Use a curated provider ID from PROVIDER_CATALOG.",
    });
  }
  const resourceType = findProviderResourceType(provider.id, parsed.data.kind);
  if (!resourceType) {
    const supportedKinds = (provider.resourceTypes ?? []).map((rt) => rt.kind);
    throw new FlamingoError(
      "INVALID_QUERY",
      `Provider '${provider.id}' does not support resource kind '${parsed.data.kind}'.`,
      {
        details: { providerId: provider.id, kind: parsed.data.kind, supportedKinds },
        hint: supportedKinds.length
          ? `Use one of the supported resource kinds for ${provider.name}: ${supportedKinds.join(", ")}.`
          : `${provider.name} does not define selectable sub-account resource types.`,
      },
    );
  }
  if (!isValidResourceIdForType(resourceType, parsed.data.id)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid ${resourceType.label} ID '${parsed.data.id}' for ${provider.name}.`,
      {
        details: { providerId: provider.id, kind: resourceType.kind, id: parsed.data.id },
        hint: `Select a valid ${resourceType.label} identifier without path traversal or control characters.`,
      },
    );
  }
  return parsed.data;
}

function parseSafePathname(
  pathname: string,
): { segments: string[]; hasTrailingSlash: boolean } | null {
  if (!pathname.startsWith("/")) return null;
  if (/\/\/|\\|[?#\x00-\x1f\x7f]/.test(pathname)) return null;
  if (DANGEROUS_PATH_ESCAPE_RE.test(pathname)) return null;
  if (pathname === "/") return { segments: [], hasTrailingSlash: false };

  const hasTrailingSlash = pathname.endsWith("/");
  const trimmed = hasTrailingSlash ? pathname.slice(1, -1) : pathname.slice(1);
  if (!trimmed) return null;

  const segments: string[] = [];
  for (const rawSeg of trimmed.split("/")) {
    if (!rawSeg || rawSeg === "." || rawSeg === "..") return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return null;
    }
    if (!decoded || decoded === "." || decoded === ".." || /[\\/?#\x00-\x1f\x7f]/.test(decoded)) {
      return null;
    }
    segments.push(decoded);
  }
  return { segments, hasTrailingSlash };
}

type HostPatternToken =
  | { kind: "multi" }
  | { kind: "glob"; value: string }
  | { kind: "literal"; value: string };

function tokenizeHostTemplate(template: string, id?: string): HostPatternToken[] {
  const tokens: HostPatternToken[] = [];
  for (const raw of template.toLowerCase().split(".")) {
    if (id !== undefined && raw.includes("{id}")) {
      for (const seg of raw.replaceAll("{id}", id.toLowerCase()).split(".")) {
        tokens.push({ kind: "literal", value: seg });
      }
    } else if (raw === "**") {
      tokens.push({ kind: "multi" });
    } else if (raw.includes("*")) {
      tokens.push({ kind: "glob", value: raw });
    } else {
      tokens.push({ kind: "literal", value: raw });
    }
  }
  return tokens;
}

function matchHostGlobLabel(patternLabel: string, hostLabel: string): boolean {
  if (patternLabel === "*") return hostLabel.length > 0;
  const escaped = patternLabel.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".+");
  return new RegExp(`^${escaped}$`).test(hostLabel);
}

function matchHostTokens(
  tokens: readonly HostPatternToken[],
  hParts: readonly string[],
  ti = 0,
  hi = 0,
): boolean {
  if (ti === tokens.length) return hi === hParts.length;
  const token = tokens[ti]!;
  if (token.kind === "multi") {
    for (let nextHi = hi + 1; nextHi <= hParts.length; nextHi++) {
      if (matchHostTokens(tokens, hParts, ti + 1, nextHi)) return true;
    }
    return false;
  }
  if (hi >= hParts.length) return false;
  const hostLabel = hParts[hi]!;
  const matched =
    token.kind === "glob" ? matchHostGlobLabel(token.value, hostLabel) : token.value === hostLabel;
  if (!matched) return false;
  return matchHostTokens(tokens, hParts, ti + 1, hi + 1);
}

function matchHostPattern(pattern: string, hostLower: string): boolean {
  return matchHostTokens(tokenizeHostTemplate(pattern), hostLower.split("."));
}

function matchHostTemplate(template: string, id: string, hostLower: string): boolean {
  return matchHostTokens(tokenizeHostTemplate(template, id), hostLower.split("."));
}

function normalizeResourceId(value: string, mode: "strip-hyphens" | "lowercase"): string {
  return mode === "strip-hyphens" ? value.replaceAll("-", "").toLowerCase() : value.toLowerCase();
}

function splitParentLeaf(id: string): { parent: string; leaf: string } | null {
  const slashIdx = id.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= id.length - 1) return null;
  const parent = id.slice(0, slashIdx);
  const leaf = id.slice(slashIdx + 1);
  if (!parent || !leaf || parent === "." || parent === "..") return null;
  if (leaf.split("/").some((seg) => !seg || seg === "." || seg === "..")) return null;
  return { parent, leaf };
}

function matchPathTemplate(
  template: string,
  id: string,
  segments: readonly string[],
  hasTrailingSlash: boolean,
  resourceType?: Pick<ProviderResourceType, "idPattern" | "disallowPattern" | "idNormalize">,
): boolean {
  if (!template.startsWith("/")) return false;
  if (template === "/") return segments.length === 0;
  if (template === "/*") return true;

  const rawParts = template.slice(1).split("/");
  const isWildcard = rawParts.at(-1) === "*";
  if (isWildcard) rawParts.pop();

  const usesParentOrLeaf = rawParts.some((part) => part.includes("{parent}") || part.includes("{leaf}"));
  const parentLeaf = usesParentOrLeaf ? splitParentLeaf(id) : null;
  if (usesParentOrLeaf && !parentLeaf) return false;

  const idNormalize = resourceType?.idNormalize;
  type PathSlot =
    | { kind: "wildcard" }
    | { kind: "literal"; value: string }
    | { kind: "normalizedId"; value: string };

  const expanded: PathSlot[] = [];
  for (const part of rawParts) {
    if (part === "*") {
      expanded.push({ kind: "wildcard" });
    } else if (part.includes("{parent}") || part.includes("{leaf}")) {
      const replaced = part
        .replaceAll("{parent}", parentLeaf!.parent)
        .replaceAll("{leaf}", parentLeaf!.leaf);
      for (const seg of replaced.split("/")) {
        if (!seg || seg === "." || seg === "..") return false;
        expanded.push({ kind: "literal", value: seg });
      }
    } else if ((part === "{id}" || part === "{encodedId}") && idNormalize && !id.includes("/")) {
      expanded.push({ kind: "normalizedId", value: normalizeResourceId(id, idNormalize) });
    } else if (part === "{encodedId}") {
      expanded.push({ kind: "literal", value: id });
    } else if (part.includes("{encodedId}")) {
      expanded.push({ kind: "literal", value: part.replaceAll("{encodedId}", id) });
    } else if (part.includes("{id}")) {
      for (const seg of part.replaceAll("{id}", id).split("/")) {
        expanded.push({ kind: "literal", value: seg });
      }
    } else {
      expanded.push({ kind: "literal", value: part });
    }
  }

  if (isWildcard) {
    if (segments.length < expanded.length) return false;
  } else {
    if (segments.length !== expanded.length) return false;
    if (hasTrailingSlash && expanded.length > 0) return false;
  }

  for (let i = 0; i < expanded.length; i++) {
    const slot = expanded[i]!;
    const seg = segments[i]!;
    if (slot.kind === "wildcard") {
      if (!seg || seg === "." || seg === ".." || seg.includes("/")) return false;
      continue;
    }
    if (slot.kind === "normalizedId") {
      if (resourceType && !matchesResourceIdPatterns(resourceType, seg)) return false;
      if (normalizeResourceId(seg, idNormalize!) !== slot.value) return false;
      continue;
    }
    if (seg !== slot.value) return false;
  }
  return true;
}

function groupResourcesByKind(
  resources: readonly GrantedResource[],
): Map<string, GrantedResource[]> {
  const byKind = new Map<string, GrantedResource[]>();
  const seenByKind = new Map<string, Set<string>>();
  for (const resource of resources) {
    let seen = seenByKind.get(resource.kind);
    if (!seen) {
      seen = new Set<string>();
      seenByKind.set(resource.kind, seen);
    }
    if (seen.has(resource.id)) continue;
    seen.add(resource.id);
    const list = byKind.get(resource.kind);
    if (list) list.push(resource);
    else byKind.set(resource.kind, [resource]);
  }
  return byKind;
}

/**
 * Compute the effective resource set when combining an org-level grant ceiling with viewer-level
 * resource selections.
 *
 * - Every `kind` present in `orgResources` is a strict ceiling: viewer selections of that `kind`
 *   are intersected with `orgResources`, and an empty intersection falls back to `orgResources`
 *   (never widening to unrestricted access).
 * - Kinds present only in `orgResources` are kept verbatim.
 * - Kinds present only in `viewerResources` (no org ceiling for that kind) are included verbatim.
 */
export function narrowGrantedResources(
  orgResources: readonly GrantedResource[],
  viewerResources: readonly GrantedResource[],
): GrantedResource[] {
  const orgByKind = groupResourcesByKind(orgResources);
  const viewerByKind = groupResourcesByKind(viewerResources);
  const result: GrantedResource[] = [];

  for (const [kind, orgItems] of orgByKind) {
    const viewerItems = viewerByKind.get(kind);
    if (viewerItems && viewerItems.length > 0) {
      const orgIds = new Set(orgItems.map((item) => item.id));
      const intersected = viewerItems.filter((item) => orgIds.has(item.id));
      result.push(...(intersected.length > 0 ? intersected : orgItems));
    } else {
      result.push(...orgItems);
    }
  }

  for (const [kind, viewerItems] of viewerByKind) {
    if (!orgByKind.has(kind)) {
      result.push(...viewerItems);
    }
  }

  return result;
}

/**
 * Return true iff `candidate` is permitted under `orgResources`:
 * - If `orgResources` places no ceiling on `candidate.kind`, any candidate of that kind is allowed.
 * - If `orgResources` contains entries of `candidate.kind`, `candidate.id` must be one of them.
 */
export function isWithinOrgResources(
  orgResources: readonly GrantedResource[],
  candidate: GrantedResource,
): boolean {
  let hasCeilingForKind = false;
  for (const item of orgResources) {
    if (item.kind !== candidate.kind) continue;
    hasCeilingForKind = true;
    if (item.id === candidate.id) return true;
  }
  return !hasCeilingForKind;
}

function matchesPathPrefix(prefix: string, decodedPath: string): boolean {
  if (prefix === "/") return decodedPath.startsWith("/");
  if (prefix.endsWith("/")) return decodedPath.startsWith(prefix);
  return decodedPath === prefix || decodedPath.startsWith(`${prefix}/`);
}

function resourceTypeAppliesTo(
  resourceType: ProviderResourceType,
  hostLower: string,
  decodedPath: string,
): boolean {
  const scope = resourceType.appliesTo;
  if (!scope) return true;
  if (scope.hosts?.length && !scope.hosts.some((h) => matchHostPattern(h, hostLower))) {
    return false;
  }
  if (scope.pathPrefixes?.length && !scope.pathPrefixes.some((p) => matchesPathPrefix(p, decodedPath))) {
    return false;
  }
  if (scope.pathPattern && !new RegExp(scope.pathPattern).test(decodedPath)) {
    return false;
  }
  return true;
}

/**
 * Enforce granted sub-account resource constraints on an outgoing proxied API request.
 *
 * - Empty `resources` permits all requests already allowed by the connection grant.
 * - Catalog resource types on the resolved `providerId` always take precedence over `customResourceTypes`.
 * - Declared `customResourceTypes` (not matching a catalog kind) are treated as advisory (`enforced: false`)
 *   at the HTTP proxy layer while any coexisting enforced catalog kinds remain strictly enforced.
 * - Undeclared resource kinds (neither catalog nor in `customResourceTypes`) fail closed.
 * - Within a resource `kind`, granted resources are unioned (any approved resource matches).
 * - Distinct enforced constraint axes are intersected once their `appliesTo` scope matches.
 * - Resource types declaring `appliesTo` govern only requests matching those hosts and paths.
 */
export function checkGrantedResourceAccess(input: {
  providerId: ProviderId | "google" | null | undefined;
  resources: readonly GrantedResource[];
  host: string;
  pathname: string;
  customResourceTypes?: readonly CustomResourceType[];
}): ResourceAccessCheckResult {
  if (input.resources.length === 0) return { ok: true };

  const provider = input.providerId ? findProviderById(input.providerId) : undefined;
  const customKinds = new Set((input.customResourceTypes ?? []).map((t) => t.kind));

  const byKind = new Map<string, GrantedResource[]>();
  for (const resource of input.resources) {
    const list = byKind.get(resource.kind);
    if (list) list.push(resource);
    else byKind.set(resource.kind, [resource]);
  }

  const enforcedGroups: Array<{ resourceType: ProviderResourceType; items: GrantedResource[] }> = [];
  for (const [kind, items] of byKind) {
    const resourceType = provider ? findProviderResourceType(provider.id, kind) : null;
    if (resourceType) {
      if (resourceType.enforced === false) continue;
      for (const item of items) {
        if (!isValidResourceIdForType(resourceType, item.id)) {
          return {
            ok: false,
            reason: `Granted ${resourceType.label} ID '${item.id}' is invalid.`,
            hint: `Update the ${provider!.name} grant with a valid ${resourceType.label} identifier.`,
          };
        }
      }
      enforcedGroups.push({ resourceType, items });
      continue;
    }
    if (customKinds.has(kind)) {
      continue;
    }
    if (!provider) {
      return {
        ok: false,
        reason: "Resource-scoped grants require a recognized provider.",
        hint: input.providerId
          ? `Provider '${input.providerId}' is not recognized; use a curated provider ID from PROVIDER_CATALOG.`
          : "Configure this API with a curated provider preset so resource boundaries can be enforced.",
      };
    }
    return {
      ok: false,
      reason: `Unsupported resource kind '${kind}' for ${provider.name}.`,
      hint: "Re-grant access using a resource type supported by this provider.",
    };
  }

  if (enforcedGroups.length === 0) return { ok: true };
  const activeProvider = provider!;

  const hostLower = input.host.trim().toLowerCase();
  if (!RESOURCE_HOST_RE.test(hostLower)) {
    return {
      ok: false,
      reason: `Invalid target host '${input.host}'.`,
      hint: "Supply a valid lowercase DNS hostname.",
    };
  }

  const parsedPath = parseSafePathname(input.pathname);
  if (!parsedPath) {
    return {
      ok: false,
      reason: "Request path contains disallowed traversal or escape sequences.",
      hint: "Use a normalized URL path without '.', '..', '//', or percent-encoded path separators.",
    };
  }

  const decodedPath =
    parsedPath.segments.length === 0
      ? "/"
      : `/${parsedPath.segments.join("/")}${parsedPath.hasTrailingSlash ? "/" : ""}`;

  const unscopedPathGroups: Array<{ resourceType: ProviderResourceType; items: GrantedResource[] }> = [];

  for (const group of enforcedGroups) {
    const { resourceType, items } = group;

    if (!resourceTypeAppliesTo(resourceType, hostLower, decodedPath)) {
      continue;
    }

    const hasMatchRules = Boolean(resourceType.matchRules?.length);
    const hasHostTemplates = Boolean(resourceType.hostTemplates?.length);
    const hasPathTemplates = Boolean(resourceType.pathTemplates?.length);

    if (!hasMatchRules && !hasHostTemplates && !hasPathTemplates) {
      return {
        ok: false,
        reason: `Resource kind '${resourceType.kind}' for ${activeProvider.name} cannot be enforced without host or path rules.`,
        hint: "Contact your administrator to update the provider catalog definition for this resource type.",
      };
    }

    // Unscoped path-only groups on disjoint namespaces (e.g. account + zone)
    // are unioned so granting both allows either namespace while rejecting everything else.
    // Scoped groups (`appliesTo`) and rule-based groups (`matchRules`) are intersected directly once their scope matches.
    if (!hasMatchRules && !hasHostTemplates && hasPathTemplates && !resourceType.appliesTo) {
      unscopedPathGroups.push(group);
      continue;
    }

    const matched = items.some((item) => {
      if (hasMatchRules) {
        return resourceType.matchRules!.some((rule) => {
          if (!rule.host && !rule.path) return false;
          const hostOk = !rule.host || matchHostTemplate(rule.host, item.id, hostLower);
          if (!hostOk) return false;
          return (
            !rule.path ||
            matchPathTemplate(rule.path, item.id, parsedPath.segments, parsedPath.hasTrailingSlash, resourceType)
          );
        });
      }
      const hostOk =
        !hasHostTemplates ||
        resourceType.hostTemplates!.some((tpl) => matchHostTemplate(tpl, item.id, hostLower));
      if (!hostOk) return false;
      return (
        !hasPathTemplates ||
        resourceType.pathTemplates!.some((tpl) =>
          matchPathTemplate(tpl, item.id, parsedPath.segments, parsedPath.hasTrailingSlash, resourceType),
        )
      );
    });

    if (!matched) {
      return {
        ok: false,
        reason: `Request to '${hostLower}${input.pathname}' is outside the granted ${activeProvider.name} ${resourceType.pluralLabel}.`,
        hint: `Request access to another ${resourceType.label} or target one of the granted ${resourceType.pluralLabel}: ${items.map((i) => i.id).join(", ")}.`,
      };
    }
  }

  if (unscopedPathGroups.length > 0) {
    const matchedPath = unscopedPathGroups.some(({ resourceType, items }) =>
      items.some((item) =>
        resourceType.pathTemplates!.some((tpl) =>
          matchPathTemplate(tpl, item.id, parsedPath.segments, parsedPath.hasTrailingSlash, resourceType),
        ),
      ),
    );
    if (!matchedPath) {
      const kindLabels = unscopedPathGroups.map((g) => g.resourceType.pluralLabel).join(" or ");
      const grantedIds = unscopedPathGroups.flatMap((g) => g.items.map((i) => i.id)).join(", ");
      return {
        ok: false,
        reason: `Request path '${input.pathname}' is outside the granted ${activeProvider.name} ${kindLabels}.`,
        hint: `Target one of the granted resources (${grantedIds}) or request access to the target resource.`,
      };
    }
  }

  return { ok: true };
}
