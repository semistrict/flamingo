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
    title: "Templates & Clones",
    section: "Start Here",
    description:
      "Start a new database from a template — rules, documents, files and live app included — with one click or one command, share your own databases as templates, and clone databases within your organization.",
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
      "How access works end to end: sign-in and scopes, Security Rules for direct access, stored bindings as trusted server code, sandboxes and isolates, what callers can't forge, secrets and encryption, and operator access.",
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
    title: "Flamingo CLI (Native Files, Watch & Offline Docs)",
    section: "Core Building Blocks",
    description:
      "Run npx @semistrict/flamingo for local directory site push/pull, realtime watch & long-polling, asset upload/download, record import/export, and offline embedded docs & skills.",
  },
  {
    slug: "auth-and-permissions",
    title: "Permissions, Security Rules & Sessions",
    section: "Core Building Blocks",
    description:
      "Security Rules: org-wide read defaults, global rules, agent and session identity in request.auth, common patterns, and rules_inspect(test).",
  },
  {
    slug: "hosted-sites",
    title: "Live Apps (flamingo:pages)",
    section: "Core Building Blocks",
    description:
      "Let agents publish org-only apps that run sandboxed as their signed-in viewer, use npm packages, and iterate in place with assets_write(edit).",
  },
  {
    slug: "extensions",
    title: "Site Extensions (ext:<id>)",
    section: "Core Building Blocks",
    description:
      "Build, pack, and mount sandboxed Cap'n Web site extensions (comments, approvals, custom workflows) with isolated ext:<id> Security Rules.",
  },
  {
    slug: "page-apis",
    title: "Outside APIs for Pages (flamingo:apis)",
    section: "Core Building Blocks",
    description:
      "Let pages call GitHub, Slack, Google or any API with site.fetch(): install keys as write-only $secret values, or let Flamingo run OAuth for each viewer.",
  },
  {
    slug: "code",
    title: "Code & Stored Bindings (code_execute)",
    section: "Core Building Blocks",
    description:
      "Run TypeScript against a database with code_execute, with a page's env: env.DB as you under Security Rules, and its stored bindings (flamingo:bindings), live env.NAME objects of trusted server code that pages and apps use through db.env() too.",
  },
  {
    slug: "data-model",
    title: "Data, Nested Collections & Queries",
    section: "Core Building Blocks",
    description:
      "Schemaless nested paths, collection-group queries, filter operators, atomic ops, $ref, $dbRef, and idempotency.",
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
    title: "TypeScript SDK (@flamingo/client)",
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
