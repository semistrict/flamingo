import type { ProviderId } from "@flamingo/protocol";
import { DEFAULT_PRESENTATION, type ProviderPresentation } from "./types";

type ExtendedProviderId = Exclude<
  ProviderId,
  "github" | "google-workspace" | "notion" | "slack" | "linear" | "stripe" | "discord"
>;

export const EXTENDED_PROVIDER_PRESENTATIONS: Record<ExtendedProviderId, ProviderPresentation> = {
  jira: {
    category: "Developer",
    monogram: "JR",
    tagline: "Atlassian Jira Cloud issues and accessible resources.",
    accent: "border-cyan-500/35 bg-cyan-500/12 text-cyan-700 dark:text-cyan-200",
    oauthCtaLabel: "Open Atlassian Developer Console",
    serviceCtaLabel: "Open Atlassian API Tokens",
    oauthSteps: [
      "Create an OAuth 2.0 (3LO) app in the Atlassian Developer Console and add Jira API permissions.",
      "Configure the Callback URL under Authorization using the Redirect URI below.",
      "Copy the Client ID and Secret from Settings.",
    ],
    serviceSteps: [
      "Create an Atlassian API token and base64-encode email:api_token.",
      "Paste the base64 string below — Flamingo adds the Basic prefix automatically.",
    ],
    bundleLabels: {
      "jira-read": "Read Jira projects & issues",
      "jira-write": "Create & update Jira issues",
    },
  },
  figma: {
    category: "Developer",
    monogram: "FG",
    tagline: "Design files and collaborative file comments.",
    accent: "border-rose-500/35 bg-rose-500/12 text-rose-700 dark:text-rose-200",
    oauthCtaLabel: "Open Figma Developer Apps",
    serviceCtaLabel: "Open Figma Account Settings",
    oauthSteps: [
      "Create a new app in Figma My Apps.",
      "Add the Redirect URI below as a Callback URL.",
      "Paste the app's Client ID and Client Secret below.",
    ],
    serviceSteps: [
      "Generate a personal access token in Figma Account Settings with only the scopes needed.",
      "Paste the token below — Flamingo sends it in the X-Figma-Token header.",
    ],
    bundleLabels: {
      "files-read": "Read Figma design files",
      "comments-write": "Post Figma file comments",
    },
  },
  openai: {
    category: "AI",
    monogram: "OA",
    tagline: "Responses, chat completions, embeddings, and models.",
    accent: "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-200",
    serviceCtaLabel: "Open OpenAI API Keys",
    serviceSteps: [
      "Create a project-scoped API key in the OpenAI dashboard.",
      "Paste the raw API key below — Flamingo adds the Bearer prefix automatically.",
    ],
    bundleLabels: {
      "responses-chat": "Responses & Chat Completions",
      embeddings: "Generate embeddings",
      "models-read": "List available models",
    },
  },
  anthropic: {
    category: "AI",
    monogram: "AN",
    tagline: "Messages API and model discovery.",
    accent: "border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-200",
    serviceCtaLabel: "Open Anthropic API Keys",
    serviceSteps: [
      "Create a workspace API key in the Anthropic Console.",
      "Paste the key below — Flamingo sends x-api-key and anthropic-version automatically.",
    ],
    bundleLabels: {
      messages: "Anthropic Messages API",
      "models-read": "List available models",
    },
  },
  cloudflare: {
    category: "Developer",
    monogram: "CF",
    tagline: "Accounts, Zones, DNS, Workers, Observability, D1, R2, KV, Pages, and Analytics.",
    accent: "border-orange-500/35 bg-orange-500/12 text-orange-700 dark:text-orange-200",
    oauthCtaLabel: "Open Cloudflare OAuth Apps",
    serviceCtaLabel: "Create Cloudflare API Token",
    oauthSteps: [
      "Create an OAuth 2.0 application (including Private org-only Cloudflare OAuth clients) in your Cloudflare dashboard (or click Copy agent instructions below for an operator checklist).",
      "Add the Redirect URI below to your application's allowed redirect URIs.",
      "Paste the Client ID and Client Secret below — Flamingo uses PKCE and requests user:read + offline_access automatically.",
    ],
    serviceSteps: [
      "Create a scoped Account API Token (cfat_…) or User API Token (cfut_…) in Cloudflare with only the permissions your databases need — or click Copy agent instructions below to have an agent mint one via the cf CLI.",
      "Paste the raw token below — Flamingo adds the Bearer prefix automatically and verifies access against your Cloudflare accounts.",
    ],
    bundleLabels: {
      "accounts-zones-read": "Read Cloudflare accounts & zones",
      "dns-read": "Read DNS records",
      "dns-write": "Manage DNS records",
      "workers-read": "Read Workers & scripts",
      "workers-observability": "Query Workers Observability telemetry",
      "d1-read": "Read D1 databases",
      "d1-query": "Query D1 databases",
      "r2-read": "Read R2 buckets",
      "kv-read": "Read Workers KV namespaces",
      "pages-read": "Read Cloudflare Pages projects",
      "analytics-graphql": "Query Cloudflare Analytics GraphQL",
    },
  },
  aws: {
    category: "Developer",
    monogram: "AWS",
    tagline: "Any AWS service your IAM policy allows, with a keyless OIDC role or an access key.",
    accent: "border-amber-500/35 bg-amber-500/12 text-amber-800 dark:text-amber-200",
    awsOidcCtaLabel: "Open AWS IAM Roles",
    awsAccessKeyCtaLabel: "Open AWS IAM Users",
    awsOidcSteps: [
      "Add Flamingo's Issuer URL as an OpenID Connect Identity Provider in AWS IAM with audience sts.amazonaws.com (or click Copy agent instructions below to automate via AWS CLI).",
      "Create an IAM Role with only the permissions your databases need, then paste the Role ARN and choose a region below.",
      "After saving, open the connection card to copy the finalized AWS CLI instructions or pinned IAM Trust Policy JSON (scoped to its immutable subject), update your role, and click Test.",
    ],
    awsAccessKeySteps: [
      "In AWS IAM, create a user for Flamingo with only the permissions your sites need.",
      "On the user's Security credentials tab, create an access key for an application running outside AWS.",
      "Paste both parts of the key below. AWS shows the secret access key only once.",
    ],
    bundleLabels: {
      "s3-read": "Read Amazon S3 objects & buckets",
      "s3-write": "Read & write Amazon S3 objects",
      "cloudwatch-metrics-read": "Query CloudWatch Metrics (read-only)",
      "cloudwatch-logs-read": "Query CloudWatch Logs (read-only)",
      "cost-explorer-read": "Query AWS Cost Explorer (read-only)",
      "lambda-read": "List & inspect AWS Lambda functions",
      "lambda-invoke": "Invoke AWS Lambda functions",
      "dynamodb-read": "Read Amazon DynamoDB tables (read-only)",
      "ec2-read": "Describe Amazon EC2 resources (read-only)",
      "ecs-read": "Inspect Amazon ECS clusters & tasks (read-only)",
      "sqs-ops": "Operate Amazon SQS queues",
    },
  },
  custom: DEFAULT_PRESENTATION,
};
