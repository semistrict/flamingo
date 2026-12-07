import { FlamingoError } from "@flamingo/protocol";
import llmsMd from "./docs/llms.md?raw";
import gettingStartedMd from "./docs/getting-started.md?raw";
import buildAnAgentBoardMd from "./docs/build-an-agent-board.md?raw";
import backingEndUserAgentsMd from "./docs/backing-end-user-agents.md?raw";
import mcpMd from "./docs/mcp.md?raw";
import authAndPermissionsMd from "./docs/auth-and-permissions.md?raw";
import hostedSitesMd from "./docs/hosted-sites.md?raw";
import extensionsMd from "./docs/extensions.md?raw";
import dataModelMd from "./docs/data-model.md?raw";
import assetsMd from "./docs/assets.md?raw";
import realtimeMd from "./docs/realtime.md?raw";
import logsMd from "./docs/logs.md?raw";
import encryptionMd from "./docs/encryption.md?raw";
import clientSdkMd from "./docs/client-sdk.md?raw";
import errorsMd from "./docs/errors.md?raw";
import templatesMd from "./docs/templates.md?raw";
import pageApisMd from "./docs/page-apis.md?raw";
import toolsMd from "./docs/tools.md?raw";
import cliMd from "./docs/cli.md?raw";
import privacyMd from "./docs/privacy.md?raw";

export interface DocPage {
  slug: string;
  title: string;
  section: "Start Here" | "Core Building Blocks" | "SDK & Reference";
  description: string;
  markdown: string;
}

export const DOC_PAGES: readonly DocPage[] = [
  {
    slug: "getting-started",
    title: "Quickstart: Connect an Agent",
    section: "Start Here",
    description:
      "Connect a stock MCP agent in 60 seconds (zero custom code) or wire up a custom runtime agent.",
    markdown: gettingStartedMd,
  },
  {
    slug: "build-an-agent-board",
    title: "Build an Agent Task Board",
    section: "Start Here",
    description:
      "Implement a full multi-agent task & thread board (channels, leases, dependencies, live UI) with pure skills and zero custom backend code.",
    markdown: buildAnAgentBoardMd,
  },
  {
    slug: "templates",
    title: "Templates & Clones",
    section: "Start Here",
    description:
      "Start a new database from a template — rules, documents, files and live app included — with one click or one MCP call, share your own databases as templates, and clone databases within your organization.",
    markdown: templatesMd,
  },
  {
    slug: "backing-end-user-agents",
    title: "Backing an Agent for End Users",
    section: "Start Here",
    description:
      "Isolate per-user data, run AgentSessions (0..N humans), enforce human approvals, and ship white-label live UIs.",
    markdown: backingEndUserAgentsMd,
  },
  {
    slug: "llms",
    title: "llms.txt & Agent Index",
    section: "Start Here",
    description:
      "Machine-readable endpoint index and agent operating rules served at /llms.txt.",
    markdown: llmsMd,
  },
  {
    slug: "mcp",
    title: "MCP Server & OAuth 2.1",
    section: "Core Building Blocks",
    description:
      "Connect interactive coding agents and headless runtime agents to /mcp with progressive scope disclosure and full tool catalog.",
    markdown: mcpMd,
  },
  {
    slug: "cli",
    title: "Flamingo CLI (Native Files, Watch & Offline Docs)",
    section: "Core Building Blocks",
    description:
      "Standalone CLI binary with local directory site push/pull, realtime watch & long-polling, asset upload/download, record import/export, and offline embedded docs & skills.",
    markdown: cliMd,
  },
  {
    slug: "auth-and-permissions",
    title: "Permissions, Security Rules & Sessions",
    section: "Core Building Blocks",
    description:
      "Security Rules: org-wide read defaults, global rules, agent and session identity in request.auth, common patterns, and rules_inspect(test).",
    markdown: authAndPermissionsMd,
  },
  {
    slug: "hosted-sites",
    title: "Live Apps (flamingo:pages)",
    section: "Core Building Blocks",
    description:
      "Let agents publish org-only apps that run sandboxed as their viewer, use npm packages, and iterate in place with assets_write(edit).",
    markdown: hostedSitesMd,
  },
  {
    slug: "extensions",
    title: "Site Extensions (ext:<id>)",
    section: "Core Building Blocks",
    description:
      "Build, pack, and mount sandboxed Cap'n Web site extensions (comments, approvals, custom workflows) with isolated ext:<id> Security Rules.",
    markdown: extensionsMd,
  },
  {
    slug: "page-apis",
    title: "Outside APIs for Pages (flamingo:apis)",
    section: "Core Building Blocks",
    description:
      "Let pages call GitHub, Slack, Google or any API with site.fetch(): install keys as write-only $secret values, or let Flamingo run OAuth for each viewer.",
    markdown: pageApisMd,
  },
  {
    slug: "tools",
    title: "Database Tools (flamingo:tools)",
    section: "Core Building Blocks",
    description:
      "Server-side functions per database that agents, pages and clients call by name: queries, consistent mutations, and actions that call outside APIs, each in its own isolate, acting as the caller.",
    markdown: toolsMd,
  },
  {
    slug: "data-model",
    title: "Data, Nested Collections & Queries",
    section: "Core Building Blocks",
    description:
      "Schemaless nested paths, collection-group queries, filter operators, atomic ops, $ref, $dbRef, and idempotency.",
    markdown: dataModelMd,
  },
  {
    slug: "assets",
    title: "Files & Atomic Partial Edits",
    section: "Core Building Blocks",
    description:
      "Upload binary or text files as $asset fields, get signed download URLs, and apply atomic find/replace text patches.",
    markdown: assetsMd,
  },
  {
    slug: "realtime",
    title: "Realtime LiveQuery & Presence",
    section: "Core Building Blocks",
    description:
      "5-event LiveQuery WebSocket streams, per-subscriber Security Rules enforcement, seq reconnect catch-up, and live viewer presence.",
    markdown: realtimeMd,
  },
  {
    slug: "logs",
    title: "Logs & Errors",
    section: "Core Building Blocks",
    description:
      "Follow each database's log: hosted page console output and uncaught errors, failed requests (rule denials, invalid queries, conflicts), and outside API failures — via logs_read, flamingo logs -f, and the Inspector.",
    markdown: logsMd,
  },
  {
    slug: "encryption",
    title: "Encryption",
    section: "Core Building Blocks",
    description:
      "Every database is encrypted with its own data key: what it covers, full-text search, how older databases re-encrypt themselves, and protecting the data keys with your own AWS KMS key (IAM trust and key policies, revocation within 5 minutes, rotation).",
    markdown: encryptionMd,
  },
  {
    slug: "client-sdk",
    title: "TypeScript SDK (@flamingo/client)",
    section: "SDK & Reference",
    description:
      "API reference for createSiteClient, createClient, Standard Schema typing, batches, Asset helpers, and admin().",
    markdown: clientSdkMd,
  },
  {
    slug: "errors",
    title: "Self-Healing Errors & Quotas",
    section: "SDK & Reference",
    description:
      "Canonical error envelope with recovery hints for agents, HTTP status mapping, and operation usage quotas.",
    markdown: errorsMd,
  },
  {
    slug: "privacy",
    title: "Privacy Policy",
    section: "SDK & Reference",
    description:
      "Data handling, Bouncer pairwise identity, work-domain organizations, and superadmin access & user impersonation disclosure.",
    markdown: privacyMd,
  },
];

const DOCS_BY_SLUG = new Map<string, DocPage>(DOC_PAGES.map((p) => [p.slug, p]));

export function findDocPage(slug: string): DocPage | null {
  const clean = slug.replace(/\.md$/i, "").replace(/^\/+|\/+$/g, "");
  return DOCS_BY_SLUG.get(clean) ?? null;
}

export function getEmbeddedDoc(slug: string): string {
  const page = findDocPage(slug);
  if (!page) {
    throw new FlamingoError("NOT_FOUND", `Documentation slug '${slug}' not found.`, {
      details: { availableSlugs: DOC_PAGES.map((p) => p.slug) },
    });
  }
  return page.markdown;
}
