import type { ProviderId } from "@flamingo/protocol";
import type { ProviderPresentation } from "./types";

type CoreProviderId =
  | "github"
  | "google-workspace"
  | "notion"
  | "slack"
  | "linear"
  | "stripe"
  | "discord";

export const CORE_PROVIDER_PRESENTATIONS: Record<CoreProviderId, ProviderPresentation> = {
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
};
