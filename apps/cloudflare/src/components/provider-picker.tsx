import { useMemo, useState } from "react";
import { ArrowRight, Globe, KeyRound, Search, ShieldCheck, X } from "lucide-react";
import { PROVIDER_CATALOG, type Provider, type ProviderId } from "@flamingo/protocol";
import { cn } from "@/lib/utils";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";

export type ProviderCategory = "All" | "Productivity" | "Developer" | "AI" | "Payments" | "Custom";

export const PROVIDER_CATEGORIES: readonly ProviderCategory[] = [
  "All",
  "Productivity",
  "Developer",
  "AI",
  "Payments",
  "Custom",
];

export interface ProviderPresentation {
  category: Exclude<ProviderCategory, "All">;
  monogram: string;
  tagline: string;
  accent: string;
  oauthCtaLabel?: string;
  serviceCtaLabel?: string;
  awsOidcCtaLabel?: string;
  oauthSteps?: readonly string[];
  serviceSteps?: readonly string[];
  awsOidcSteps?: readonly string[];
  bundleLabels?: Readonly<Record<string, string>>;
}

const DEFAULT_PRESENTATION: ProviderPresentation = {
  category: "Custom",
  monogram: "API",
  tagline: "Connect any HTTPS API with Bearer, HTTP Basic, custom header(s), query keys, or OAuth 2.0 / OIDC.",
  accent: "border-primary/35 bg-primary/12 text-primary",
};

const PROVIDER_PRESENTATIONS: Record<ProviderId, ProviderPresentation> = {
  github: {
    category: "Developer",
    monogram: "GH",
    tagline: "Repositories, issues, pull requests, and GraphQL.",
    accent: "border-zinc-500/35 bg-zinc-500/12 text-zinc-800 dark:text-zinc-100",
    oauthCtaLabel: "Create GitHub OAuth App",
    serviceCtaLabel: "Create GitHub Personal Access Token",
    oauthSteps: [
      "Create a new GitHub OAuth App for your organization.",
      "Set the Authorization callback URL to the Redirect URI below.",
      "Generate a client secret and paste your Client ID and Client Secret below.",
    ],
    serviceSteps: [
      "Create a fine-grained or classic personal access token with only the scopes your databases need.",
      "Paste the raw token below — Flamingo adds the Bearer prefix and standard GitHub headers automatically.",
    ],
    bundleLabels: {
      profile: "Read GitHub profile & emails",
      "repos-read": "Read repositories",
      "issues-prs": "Manage issues & pull requests",
      graphql: "GitHub GraphQL API",
    },
  },
  "google-workspace": {
    category: "Productivity",
    monogram: "GW",
    tagline: "Calendar, Gmail, Drive, Docs, Sheets, and Calendar MCP.",
    accent: "border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-200",
    oauthCtaLabel: "Open Google Cloud OAuth Clients",
    oauthSteps: [
      "Create a Web application OAuth client in Google Cloud Console and enable the APIs your databases request.",
      "Add the Redirect URI below under Authorized redirect URIs.",
      "Paste the Client ID and Client Secret from Google Cloud below.",
    ],
    bundleLabels: {
      "calendar-read": "Read Google Calendar",
      "calendar-write": "Manage Google Calendar events",
      "calendar-mcp": "Read Google Calendar events (MCP)",
      "gmail-read": "Read Gmail messages",
      "gmail-send": "Send Gmail messages",
      "drive-read": "Read Google Drive files",
      "drive-file": "Manage Google Drive files",
      "docs-read": "Read Google Docs",
      "docs-write": "Edit Google Docs",
      "sheets-read": "Read Google Sheets",
      "sheets-write": "Edit Google Sheets",
    },
  },
  notion: {
    category: "Productivity",
    monogram: "N",
    tagline: "Pages, blocks, and workspace databases.",
    accent: "border-stone-500/35 bg-stone-500/12 text-stone-800 dark:text-stone-100",
    oauthCtaLabel: "Open Notion Integrations",
    serviceCtaLabel: "Open Notion Integrations",
    oauthSteps: [
      "Create a Public integration in Notion and configure its capabilities.",
      "Add the Redirect URI below in your integration's OAuth Domain & URIs settings.",
      "Copy the OAuth Client ID and Client Secret below.",
    ],
    serviceSteps: [
      "Create an Internal integration in Notion and share the target pages or databases with it.",
      "Copy the Internal Integration Secret below — Flamingo sends the Notion-Version header automatically.",
    ],
    bundleLabels: {
      "pages-read": "Read Notion pages & blocks",
      "pages-write": "Edit Notion pages & blocks",
      databases: "Query & update Notion databases",
    },
  },
  slack: {
    category: "Productivity",
    monogram: "SL",
    tagline: "Channels, messages, users, and workspace search.",
    accent: "border-fuchsia-500/35 bg-fuchsia-500/12 text-fuchsia-700 dark:text-fuchsia-200",
    oauthCtaLabel: "Open Slack Apps",
    serviceCtaLabel: "Open Slack Apps",
    oauthSteps: [
      "Create or open a Slack app and configure the required User Token Scopes under OAuth & Permissions.",
      "Add the Redirect URI below under Redirect URLs.",
      "Copy your app's Client ID and Client Secret from Basic Information.",
    ],
    serviceSteps: [
      "Open your Slack app's OAuth & Permissions page and install it to your workspace.",
      "Copy the Bot or User OAuth Token (xoxb- or xoxp-) below.",
    ],
    bundleLabels: {
      "channels-read": "Read Slack channels",
      "messages-write": "Post & update Slack messages",
      "users-read": "Read Slack workspace users",
      search: "Search Slack messages",
    },
  },
  linear: {
    category: "Developer",
    monogram: "LN",
    tagline: "Issues, projects, and GraphQL workspace automation.",
    accent: "border-indigo-500/35 bg-indigo-500/12 text-indigo-700 dark:text-indigo-200",
    oauthCtaLabel: "Open Linear OAuth Applications",
    serviceCtaLabel: "Open Linear Security & API Keys",
    oauthSteps: [
      "Create an OAuth application in Linear workspace settings.",
      "Add the Redirect URI below to your application's Callback URLs.",
      "Copy the Client ID and Client Secret below.",
    ],
    serviceSteps: [
      "Generate a personal API key in Linear under Account → Security & Access.",
      "Paste the raw API key below (Linear expects the key directly in Authorization without a Bearer prefix).",
    ],
    bundleLabels: {
      read: "Read Linear workspace data",
      write: "Update Linear workspace data",
      "issues-create": "Create Linear issues",
    },
  },
  stripe: {
    category: "Payments",
    monogram: "ST",
    tagline: "Customers, invoices, subscriptions, and Checkout.",
    accent: "border-violet-500/35 bg-violet-500/12 text-violet-700 dark:text-violet-200",
    oauthCtaLabel: "Open Stripe Connect Settings",
    serviceCtaLabel: "Open Stripe API Keys",
    oauthSteps: [
      "Enable OAuth in your Stripe Connect platform settings.",
      "Add the Redirect URI below to your Connect Redirect URIs.",
      "Paste your Connect Client ID (ca_…) and platform secret key below.",
    ],
    serviceSteps: [
      "Create a restricted API key in Stripe with only the permissions your databases require.",
      "Paste the raw secret or restricted key below — Flamingo adds the Bearer prefix automatically.",
    ],
    bundleLabels: {
      "customers-read": "Read Stripe customers",
      "billing-read": "Read Stripe invoices & subscriptions",
      "checkout-write": "Create Stripe Checkout sessions",
    },
  },
  discord: {
    category: "Productivity",
    monogram: "DC",
    tagline: "User identity, servers, and bot channel messaging.",
    accent: "border-blue-500/35 bg-blue-500/12 text-blue-700 dark:text-blue-200",
    oauthCtaLabel: "Open Discord Developer Portal",
    serviceCtaLabel: "Open Discord Developer Portal",
    oauthSteps: [
      "Create or open an application in the Discord Developer Portal.",
      "Add the Redirect URI below under OAuth2 → Redirects.",
      "Copy the Client ID and Client Secret from OAuth2 settings.",
    ],
    serviceSteps: [
      "Open your application's Bot tab in the Discord Developer Portal and copy the bot token.",
      "Paste the raw bot token below — Flamingo adds the Bot prefix automatically.",
    ],
    bundleLabels: {
      identity: "Read Discord user identity",
      guilds: "List Discord servers",
      "channels-bot": "Read & send channel messages (Bot)",
    },
  },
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
    tagline: "Keyless OIDC · Zero static keys. S3, CloudWatch, Cost Explorer, Lambda, DynamoDB, EC2, ECS, and SQS.",
    accent: "border-amber-500/35 bg-amber-500/12 text-amber-800 dark:text-amber-200",
    awsOidcCtaLabel: "Open AWS IAM Roles",
    awsOidcSteps: [
      "Add Flamingo's Issuer URL as an OpenID Connect Identity Provider in AWS IAM with audience sts.amazonaws.com (or click Copy agent instructions below to automate via AWS CLI).",
      "Create an IAM Role with only the permissions your databases need, then paste the Role ARN, choose region & allowed services below.",
      "After saving, open the connection card to copy the finalized AWS CLI instructions or pinned IAM Trust Policy JSON (scoped to its immutable subject), update your role, and click Test.",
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

export function getProviderPresentation(providerId?: ProviderId | null): ProviderPresentation {
  if (!providerId) return DEFAULT_PRESENTATION;
  return PROVIDER_PRESENTATIONS[providerId] ?? DEFAULT_PRESENTATION;
}

export function ProviderIcon({
  provider,
  size = "md",
  className,
}: {
  provider?: Provider | null;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const presentation = getProviderPresentation(provider?.id);
  const isCustom = !provider || provider.id === "custom";
  const boxSize =
    size === "sm" ? "size-7 text-[11px]" : size === "lg" ? "size-10 text-sm" : "size-8.5 text-xs";
  const iconSize = size === "sm" ? "size-3.5" : size === "lg" ? "size-5" : "size-4";

  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-lg border font-semibold tracking-tight select-none",
        boxSize,
        presentation.accent,
        className,
      )}
    >
      {isCustom ? <Globe className={iconSize} /> : presentation.monogram}
    </span>
  );
}

export interface ProviderPickerProps {
  onSelect: (provider: Provider) => void;
  selectedId?: ProviderId;
}

export function ProviderPicker({ onSelect, selectedId }: ProviderPickerProps) {
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<ProviderCategory>("All");

  const filteredProviders = useMemo(() => {
    const q = search.trim().toLowerCase();
    return PROVIDER_CATALOG.filter((provider) => {
      const meta = getProviderPresentation(provider.id);
      if (category !== "All" && meta.category !== category) return false;
      if (!q) return true;
      const haystack = [
        provider.name,
        provider.id,
        meta.category,
        meta.tagline,
        ...provider.hosts,
        provider.oauth ? "oauth oauth2" : "",
        provider.service ? `api key token ${provider.service.label}` : "",
        provider.awsOidc ? "oidc keyless sigv4 iam sts aws_oidc zero static keys" : "",
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [category, search]);

  const customProvider = PROVIDER_CATALOG.find((p) => p.id === "custom");

  return (
    <div className="space-y-4">
      <div className="space-y-3">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search providers, hosts, or auth modes (e.g. GitHub, OAuth, Stripe)…"
            aria-label="Search providers"
            className="pr-9 pl-9"
            autoFocus
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              aria-label="Clear provider search"
              className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>

        <Tabs
          value={category}
          onValueChange={(next) => setCategory(next as ProviderCategory)}
          className="gap-0"
        >
          <TabsList className="w-full justify-start overflow-x-auto">
            {PROVIDER_CATEGORIES.map((cat) => (
              <TabsTrigger key={cat} value={cat} className="px-2.5 py-1 text-xs">
                {cat}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>

      {filteredProviders.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border bg-muted/25 px-5 py-10 text-center">
          <p className="text-sm font-medium text-foreground">
            No providers match &ldquo;{search.trim()}&rdquo;
          </p>
          <p className="max-w-sm text-xs text-muted-foreground">
            Try another keyword or connect any HTTPS service using Custom API.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setSearch("");
                setCategory("All");
              }}
            >
              Clear filters
            </Button>
            {customProvider && (
              <Button type="button" size="sm" onClick={() => onSelect(customProvider)}>
                Use Custom API
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 md:grid-cols-3">
          {filteredProviders.map((provider) => {
            const meta = getProviderPresentation(provider.id);
            const isSelected = selectedId === provider.id;
            const isCustom = provider.id === "custom";
            const hostSummary = provider.awsOidc
              ? "*.amazonaws.com (regional)"
              : provider.hosts.length > 1
                ? `${provider.hosts.length} hosts`
                : provider.hosts[0] ?? "Any HTTPS host";

            return (
              <button
                key={provider.id}
                type="button"
                onClick={() => onSelect(provider)}
                className={cn(
                  "group flex flex-col justify-between gap-3 rounded-xl border bg-card/85 p-3.5 text-left transition-all outline-none hover:border-primary/50 hover:bg-accent/45 hover:shadow-xs focus-visible:ring-2 focus-visible:ring-ring/60",
                  isSelected
                    ? "border-primary/65 bg-primary/5 ring-1 ring-primary/30"
                    : "border-border/85",
                )}
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <ProviderIcon provider={provider} size="md" />
                      <div className="min-w-0">
                        <div className="truncate text-sm font-semibold text-foreground">
                          {provider.name}
                        </div>
                        <div className="truncate font-mono text-[10px] text-muted-foreground">
                          {hostSummary}
                        </div>
                      </div>
                    </div>
                    <ArrowRight className="mt-1 size-3.5 shrink-0 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-primary" />
                  </div>
                  <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                    {meta.tagline}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {provider.awsOidc && (
                    <Badge variant="default" className="px-2 py-0 text-[10px]">
                      <ShieldCheck className="size-2.5" />
                      Keyless OIDC
                    </Badge>
                  )}
                  {(provider.oauth || isCustom) && (
                    <Badge variant="default" className="px-2 py-0 text-[10px]">
                      <ShieldCheck className="size-2.5" />
                      OAuth
                    </Badge>
                  )}
                  {(provider.service || isCustom) && (
                    <Badge variant="secondary" className="px-2 py-0 text-[10px]">
                      <KeyRound className="size-2.5" />
                      API Key
                    </Badge>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
