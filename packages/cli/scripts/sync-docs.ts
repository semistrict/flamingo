/**
 * Syncs all Flamingo user/agent guides from `apps/cloudflare/src/docs/*.md` into
 * `packages/cli/src/docs/embedded.json` so the `flamingo` CLI (and its compiled Bun binary)
 * carries every guide offline with zero runtime filesystem or network dependency.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface EmbeddedDocEntry {
  slug: string;
  title: string;
  section: "Start Here" | "Core Building Blocks" | "SDK & Reference";
  description: string;
  markdown: string;
}

const DOC_MANIFEST: readonly Omit<EmbeddedDocEntry, "markdown">[] = [
  {
    slug: "getting-started",
    title: "Quickstart: Connect an Agent",
    section: "Start Here",
    description: "Connect a stock MCP agent in 60 seconds (zero custom code) or wire up a custom runtime agent.",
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
    slug: "cli",
    title: "Flamingo CLI (Native Files, Watch & Offline Docs)",
    section: "Core Building Blocks",
    description:
      "Standalone CLI binary with local directory site push/pull, realtime watch & long-polling, asset upload/download, record import/export, and offline embedded docs & skills.",
  },
  {
    slug: "mcp",
    title: "MCP Server & OAuth 2.1",
    section: "Core Building Blocks",
    description:
      "Connect interactive coding agents and headless runtime agents to /mcp with progressive scope disclosure and full tool catalog.",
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
    slug: "tools",
    title: "Database Tools (flamingo:tools)",
    section: "Core Building Blocks",
    description:
      "Server-side functions per database that agents, pages and clients call by name: queries, consistent mutations, and actions that call outside APIs, each in its own isolate, acting as the caller.",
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
      "Follow each database's log: hosted page console output and uncaught errors, failed requests (rule denials, invalid queries, conflicts), and outside API failures — via logs_read, flamingo logs -f, and the Inspector.",
  },
  {
    slug: "encryption",
    title: "Encryption",
    section: "Core Building Blocks",
    description:
      "Every database is encrypted with its own data key: what it covers, full-text search, how older databases re-encrypt themselves, and protecting the data keys with your own AWS KMS key (IAM trust and key policies, revocation within 5 minutes, rotation).",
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
    description: "Canonical error envelope with recovery hints for agents, HTTP status mapping, and operation usage quotas.",
  },
];

const cliRoot = fileURLToPath(new URL("..", import.meta.url));
const docsSourceDir = join(cliRoot, "..", "..", "apps", "cloudflare", "src", "docs");
const outputPath = join(cliRoot, "src", "docs", "embedded.json");

export function buildEmbeddedDocsJson(): string {
  const entries: EmbeddedDocEntry[] = DOC_MANIFEST.map((meta) => ({
    ...meta,
    markdown: readFileSync(join(docsSourceDir, `${meta.slug}.md`), "utf8"),
  }));
  return `${JSON.stringify(entries, null, 2)}\n`;
}

export function syncEmbeddedDocs(): void {
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, buildEmbeddedDocsJson(), "utf8");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  syncEmbeddedDocs();
  console.log(`Synced ${DOC_MANIFEST.length} guides to ${outputPath}`);
}
