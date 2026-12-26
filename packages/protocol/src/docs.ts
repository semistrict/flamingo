/**
 * Flamingo's guides (`apps/cloudflare/src/docs/<slug>.md`): the one list the site's `/docs`, MCP's
 * `docs_get` and the CLI's offline docs (`packages/cli/scripts/sync-docs.ts`) all read. Add a
 * guide here and nowhere else. Plain data with no imports, so Node scripts can load it as is.
 */

export const DOC_SECTIONS = ["Start Here", "Core Building Blocks", "SDK & Reference"] as const;
export type DocSection = (typeof DOC_SECTIONS)[number];

export interface DocInfo {
  slug: string;
  title: string;
  section: DocSection;
  description: string;
}

export const DOCS = [
  {
    slug: "getting-started",
    title: "Quickstart: Connect an Agent",
    section: "Start Here",
    description:
      "Start immediately with pure curl (no CLI, no MCP) using a 12-char temporary token, or connect a stock MCP agent in 60 seconds.",
  },
  {
    slug: "http-api",
    title: "Pure-curl HTTP API & Temporary Access",
    section: "Start Here",
    description:
      "Use 100% of Flamingo with pure curl — one-call temporary sign-in with a 12-character Crockford Base32 token and POST /v1/commands/<command>.",
  },
  {
    slug: "build-an-agent-board",
    title: "Build an Agent Task Board",
    section: "Start Here",
    description:
      "Implement a full multi-agent task & thread board (channels, leases, dependencies, live UI) with pure skills and zero custom backend code.",
  },
  {
    slug: "templates",
    title: "Project Templates, Cloning & Reuse",
    section: "Start Here",
    description:
      "Start a project from a template with `flamingo init --template`, clone any Flamingo site's Git repository with `flamingo clone` and deploy fresh copies (`flamingo deploy --create --seed`) across your organization.",
  },
  {
    slug: "backing-end-user-agents",
    title: "Backing an Agent for End Users",
    section: "Start Here",
    description:
      "Isolate per-user data, run AgentSessions (0..N humans), enforce human approvals, and ship white-label live UIs.",
  },
  {
    slug: "llms",
    title: "llms.txt & Agent Index",
    section: "Start Here",
    description: "Machine-readable endpoint index and agent operating rules served at /llms.txt.",
  },
  {
    slug: "security",
    title: "Security Model",
    section: "Core Building Blocks",
    description:
      "How access works end to end: sign-in and scopes, Security Rules for direct access, stored bindings as trusted server code, sandboxes, what callers can't forge, secrets and encryption, and operator access.",
  },
  {
    slug: "mcp",
    title: "MCP Server & OAuth 2.1",
    section: "Core Building Blocks",
    description:
      "Connect interactive coding agents and headless runtime agents to /mcp with progressive scope disclosure and full tool catalog.",
  },
  {
    slug: "cli",
    title: "Flamingo CLI (Git, Local Dev & Offline Docs)",
    section: "Core Building Blocks",
    description:
      "Run npx @semistrict/flamingo for Git-backed site projects (init, clone, dev, deploy, seed), realtime watch & long-polling, asset upload/download, record import/export, and offline embedded docs & skills.",
  },
  {
    slug: "auth-and-permissions",
    title: "Permissions, Security Rules & Sessions",
    section: "Core Building Blocks",
    description:
      "Security Rules (flamingo.rules): the defaults (the organization reads, editors write), agent and session identity in request.auth, common patterns, and rules_inspect(test).",
  },
  {
    slug: "hosted-sites",
    title: "Live Sites",
    section: "Core Building Blocks",
    description:
      "Deploy org-only sandboxed live sites straight from Git (flamingo dev / flamingo deploy) that run as their signed-in viewer.",
  },
  {
    slug: "react",
    title: "Sites in React (app.jsx)",
    section: "Core Building Blocks",
    description:
      "Write a page as site/app.jsx with no package.json and no build to set up: hooks for live data and components in your organization's theme from flamingo/react, routes from the files in site/routes/, and flamingo eject for npm packages.",
  },
  {
    slug: "page-apis",
    title: "Outside APIs for Sites (apis/*.jsonc)",
    section: "Core Building Blocks",
    description:
      "Let sites call GitHub, Slack, Google or any API with site.fetch(): declare manifests in Git, keep keys as write-only $secret values in SQLite, or let Flamingo run OAuth for each viewer.",
  },
  {
    slug: "code",
    title: "Code & Stored Bindings (code_execute)",
    section: "Core Building Blocks",
    description:
      "Run TypeScript against a site with code_execute, with a page's env: env.DB as you under Security Rules, and its Git-deployed stored bindings (bindings/*.ts), live env.NAME objects of trusted server code that pages and apps use through db.env() too.",
  },
  {
    slug: "data-model",
    title: "Data, Nested Collections & Queries",
    section: "Core Building Blocks",
    description:
      "Schemaless nested paths, collection-group queries, filter operators, atomic ops, $ref, $siteRef, people ($user), and idempotency.",
  },
  {
    slug: "assets",
    title: "Files & Atomic Partial Edits",
    section: "Core Building Blocks",
    description:
      "Upload binary or text files as $asset fields, get signed download URLs, and apply atomic find/replace text patches.",
  },
  {
    slug: "realtime",
    title: "Realtime LiveQuery & Presence",
    section: "Core Building Blocks",
    description:
      "5-event LiveQuery WebSocket streams, per-subscriber Security Rules enforcement, seq reconnect catch-up, and live viewer presence.",
  },
  {
    slug: "logs",
    title: "Logs & Errors",
    section: "Core Building Blocks",
    description:
      "Follow each database's log: hosted page console output and uncaught errors, failed requests (rule denials, invalid queries, conflicts), and outside API failures — via logs_read, npx @semistrict/flamingo logs -f, and the Inspector.",
  },
  {
    slug: "client-sdk",
    title: "TypeScript SDK (@semistrict/flamingo-client)",
    section: "SDK & Reference",
    description:
      "API reference for createSiteClient, createClient, Standard Schema typing, batches, Asset helpers, and admin().",
  },
  {
    slug: "errors",
    title: "Self-Healing Errors & Quotas",
    section: "SDK & Reference",
    description:
      "Canonical error envelope with recovery hints for agents, HTTP status mapping, and operation usage quotas.",
  },
  {
    slug: "privacy",
    title: "Privacy Policy",
    section: "SDK & Reference",
    description:
      "Data handling, Bouncer pairwise identity, work-domain organizations, and superadmin access & user impersonation disclosure.",
  },
] as const satisfies readonly DocInfo[];

export type DocSlug = (typeof DOCS)[number]["slug"];

export const DOC_SLUGS = DOCS.map((doc) => doc.slug) as [DocSlug, ...DocSlug[]];
