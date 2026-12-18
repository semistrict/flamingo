import {
  FlamingoError,
  STARTER_CATEGORIES,
  type DatabaseMeta,
  type DatabaseTemplateInfo,
  type StarterCategory,
} from "@flamingo/protocol";
import { printJson, type CliCommand, type CliContext } from "../../cli-command.ts";

export interface BuiltinStarterCatalogEntry {
  slug: string;
  title: string;
  summary: string;
  category: StarterCategory;
  order: number;
  highlights: readonly string[];
  requiresConnections: readonly string[];
  hasBindings: boolean;
  hasSite: boolean;
}

const BUILTIN_STARTER_ORG_ID = "flamingo";

const CATEGORY_LABELS: Readonly<Record<StarterCategory, string>> = {
  team: "Team",
  ops: "Ops",
  data: "Data",
  agents: "Agents",
};

/**
 * Curated offline catalog mirroring `examples/<name>/flamingo.jsonc` so `flamingo starters list`
 * and `flamingo starters launch --dry-run` work with zero network or credentials.
 * Parity against every `examples/<name>/flamingo.jsonc` manifest is enforced by `starters.test.ts`.
 */
export const BUILTIN_STARTER_CATALOG: readonly BuiltinStarterCatalogEntry[] = [
  {
    slug: "issue-tracker",
    title: "Issue Tracker",
    summary:
      "Keyboard-first team issue tracker with cycles, real-time LiveQuery updates, full-text search, and a TRACKER binding shared by pages and agents.",
    category: "team",
    order: 10,
    highlights: ["LiveQuery + IndexedDB cache", "Stored binding (TRACKER)", "Cycles & full-text search"],
    requiresConnections: [],
    hasBindings: true,
    hasSite: true,
  },
  {
    slug: "polls",
    title: "Secret-Ballot Polls",
    summary:
      "Real-time team polls where ballots stay locked behind Security Rules and both pages and agents vote through the POLLS binding.",
    category: "team",
    order: 20,
    highlights: ["Push live updates (zero polling)", "Secret ballots via POLLS binding", "Strict Security Rules"],
    requiresConnections: [],
    hasBindings: true,
    hasSite: true,
  },
  {
    slug: "github-repo-pulse",
    title: "GitHub Repo Pulse",
    summary:
      "Track open PRs, issues, and releases for a single approved GitHub repository — Flamingo enforces repo-level isolation.",
    category: "ops",
    order: 25,
    highlights: [
      "Single-repo capability picker",
      "Server-enforced /repos/<owner>/<repo>/* boundary",
      "Day-1 sample snapshot + live GitHub sync",
    ],
    requiresConnections: ["github"],
    hasBindings: true,
    hasSite: true,
  },
  {
    slug: "agent-board",
    title: "Agent Task Board",
    summary:
      "Multi-agent Kanban and thread coordination board with channels, dependencies, atomic leases, reviewer approvals, and live updates.",
    category: "agents",
    order: 30,
    highlights: ["Multi-agent atomic leases", "Reviewer-gated Security Rules", "Collection-group LiveQuery"],
    requiresConnections: [],
    hasBindings: false,
    hasSite: true,
  },
  {
    slug: "aws-ops",
    title: "Keyless AWS Ops Dashboard",
    summary:
      "Monitor AWS service health, CloudWatch alarms, Lambda metrics, S3 buckets, EC2 instances, and Cost Explorer spend via keyless OIDC — zero static IAM keys.",
    category: "ops",
    order: 35,
    highlights: [
      "Keyless AWS OIDC (zero static keys)",
      "CloudWatch, Cost Explorer, Lambda, S3 & EC2",
      "Stored binding (AWS_OPS) + live snapshots",
    ],
    requiresConnections: ["aws"],
    hasBindings: true,
    hasSite: true,
  },
  {
    slug: "cloudflare-ops",
    title: "Cloudflare Ops Dashboard",
    summary:
      "Live inventory and 24h observability across Cloudflare zones, Workers, D1 databases, and R2 buckets via a least-privilege org connection.",
    category: "ops",
    order: 40,
    highlights: [
      "Cloudflare API + CLOUDFLARE binding",
      "Zones, Workers, D1, R2 & telemetry",
      "Ready with sample snapshot on Day 1",
    ],
    requiresConnections: ["cloudflare"],
    hasBindings: true,
    hasSite: true,
  },
  {
    slug: "charts",
    title: "Live Sales & Quake Charts",
    summary:
      "Interactive stacked bar charts powered by LiveQuery subscriptions on imported CSV sales plus live USGS earthquake data via the API bridge.",
    category: "data",
    order: 50,
    highlights: ["Real-time LiveQuery charts", "Zero-credential USGS API bridge", "Responsive Dark & Light theme"],
    requiresConnections: [],
    hasBindings: false,
    hasSite: true,
  },
  {
    slug: "explainer-doc",
    title: "Living Architecture RFC",
    summary:
      "Interactive architecture explainer with Mermaid diagrams plus real-time rollout checklist, reviewer sign-offs, and team Q&A.",
    category: "data",
    order: 60,
    highlights: ["Mermaid architecture diagrams", "Live checklist & sign-offs", "Zero-build HTML + UI kit"],
    requiresConnections: [],
    hasBindings: false,
    hasSite: true,
  },
  {
    slug: "workspace-calendar",
    title: "Workspace Calendar",
    summary:
      "Personal seven-day Google Calendar agenda powered by per-viewer OAuth and Google Calendar MCP — zero calendar data stored on disk.",
    category: "team",
    order: 70,
    highlights: ["Per-viewer Google OAuth", "Google Calendar MCP bridge", "Read-only privacy-first UI"],
    requiresConnections: ["workspace-calendar"],
    hasBindings: false,
    hasSite: true,
  },
] as const;

const STARTERS_BY_SLUG = new Map<string, BuiltinStarterCatalogEntry>(
  BUILTIN_STARTER_CATALOG.map((entry) => [entry.slug, entry]),
);

export function findBuiltinStarterEntry(rawSlug: string): BuiltinStarterCatalogEntry | undefined {
  const cleaned = rawSlug.trim().toLowerCase();
  if (!cleaned) return undefined;
  if (!cleaned.includes("/")) return STARTERS_BY_SLUG.get(cleaned);
  const [orgId, slug, ...rest] = cleaned.split("/");
  if (rest.length > 0 || orgId !== BUILTIN_STARTER_ORG_ID || !slug) return undefined;
  return STARTERS_BY_SLUG.get(slug);
}

export function parseStarterCategory(raw: string | boolean | undefined): StarterCategory | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const normalized = raw.trim().toLowerCase();
  if ((STARTER_CATEGORIES as readonly string[]).includes(normalized)) {
    return normalized as StarterCategory;
  }
  throw new FlamingoError("INVALID_QUERY", `Unknown starter category '${raw}'.`, {
    details: { category: raw, validCategories: [...STARTER_CATEGORIES] },
    hint: `Choose one of: ${STARTER_CATEGORIES.join(", ")}.`,
  });
}

export function formatStartersGallery(
  starters: readonly BuiltinStarterCatalogEntry[],
  options: { category?: StarterCategory; orgTemplates?: readonly DatabaseTemplateInfo[] } = {},
): string {
  const heading = options.category
    ? `Flamingo Built-in Starters — ${CATEGORY_LABELS[options.category]} (${starters.length})`
    : `Flamingo Built-in Starters (${starters.length} available offline)`;
  const lines: string[] = [heading, ""];
  const width = Math.max(1, ...starters.map((s) => s.slug.length));

  const categories = options.category ? [options.category] : STARTER_CATEGORIES;
  for (const cat of categories) {
    const items = starters.filter((s) => s.category === cat);
    if (items.length === 0) continue;
    lines.push(`${CATEGORY_LABELS[cat]}:`);
    for (const item of items) {
      const tags: string[] = [];
      if (item.hasBindings) tags.push("binding");
      if (item.requiresConnections.length > 0) {
        tags.push(`optional: ${item.requiresConnections.join(", ")}`);
      }
      const badge = tags.length > 0 ? `  [${tags.join(" · ")}]` : "";
      lines.push(`  ${item.slug.padEnd(width)}  ${item.title}${badge}`);
      lines.push(`  ${"".padEnd(width)}  ${item.summary}`);
    }
    lines.push("");
  }

  if (options.orgTemplates && options.orgTemplates.length > 0) {
    lines.push("Organization & Featured Templates:");
    const tplWidth = Math.max(width, ...options.orgTemplates.map((t) => `${t.orgId}/${t.databaseId}`.length));
    for (const tpl of options.orgTemplates) {
      const ref = `${tpl.orgId}/${tpl.databaseId}`;
      lines.push(`  ${ref.padEnd(tplWidth)}  ${tpl.title}`);
      if (tpl.description) {
        lines.push(`  ${"".padEnd(tplWidth)}  ${tpl.description}`);
      }
    }
    lines.push("");
  }

  lines.push("Launch a starter:  npx @semistrict/flamingo starters launch <slug>");
  lines.push("Preview payload:   npx @semistrict/flamingo starters launch <slug> --dry-run");
  lines.push("JSON output:       npx @semistrict/flamingo starters list --json");
  return lines.join("\n");
}

async function resolveFallbackSiteUrl(
  ctx: CliContext,
  databaseId: string,
  orgIdHint?: string,
): Promise<string | null> {
  const orgId = orgIdHint || ctx.defaultOrgId || (await ctx.resolveOrgId().catch(() => undefined));
  if (!orgId) return null;
  return new URL(`/sites/${encodeURIComponent(orgId)}/${encodeURIComponent(databaseId)}/`, ctx.serverUrl).toString();
}

const startersListCommand: CliCommand = {
  path: ["starters", "list"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "List built-in Day-1 interactive starters (offline by default; --live adds org templates)",
  description:
    "Lists Flamingo's built-in interactive starter apps offline with zero network or credentials required. Filter by --category (team, ops, data, agents), pass --json for machine-readable output, or pass --live to also include organization and featured templates from the connected server.",
  options: {
    category: {
      type: "string",
      valueName: "category",
      description: `Filter starters by category (${STARTER_CATEGORIES.join("|")})`,
    },
    json: {
      type: "boolean",
      description: "Output starter catalog as JSON",
    },
    live: {
      type: "boolean",
      description: "Also query the connected server for organization and featured templates",
    },
    offline: {
      type: "boolean",
      description: "Use only the bundled offline starter catalog (default; overrides --live)",
    },
  },
  async run(ctx, { options }) {
    const category = parseStarterCategory(options.category);
    const starters = category
      ? BUILTIN_STARTER_CATALOG.filter((entry) => entry.category === category)
      : BUILTIN_STARTER_CATALOG;

    let orgTemplates: DatabaseTemplateInfo[] | undefined;
    if (options.live === true && options.offline !== true) {
      const connection = await ctx.connect();
      const raw = (await connection.call("org_inspect", { section: "templates" })) as
        | DatabaseTemplateInfo[]
        | { templates?: DatabaseTemplateInfo[] };
      const allTemplates = Array.isArray(raw) ? raw : (raw?.templates ?? []);
      orgTemplates = allTemplates.filter(
        (tpl) => !(tpl.orgId === BUILTIN_STARTER_ORG_ID && STARTERS_BY_SLUG.has(tpl.databaseId)),
      );
    }

    if (options.json === true) {
      printJson(ctx.io, {
        starters,
        ...(orgTemplates !== undefined ? { orgTemplates } : {}),
      });
      return;
    }

    ctx.io.stdout(formatStartersGallery(starters, { category, orgTemplates }));
  },
};

const startersLaunchCommand: CliCommand = {
  path: ["starters", "launch"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "Launch a built-in Day-1 starter database and live app in one command",
  supportsDryRun: true,
  description:
    "Provisions a new database pre-populated with a built-in starter's Security Rules, indexes, sample data, stored bindings, APIs, and hosted pages via database_manage(create). Pass --dry-run to validate the starter slug and preview the exact database_manage payload offline without credentials or network.",
  positionals: [{ name: "slug" }],
  options: {
    name: {
      type: "string",
      valueName: "name",
      description: "Custom database name (1-64 chars; defaults to the starter's title)",
    },
    folder: {
      type: "string",
      valueName: "folderId",
      description: "Optional shared organization folder ID to place the new database in",
    },
    id: {
      type: "string",
      valueName: "id",
      description: "Optional caller-chosen database ID for idempotent retries",
    },
  },
  async run(ctx, { positionals: [rawSlug], options }) {
    const slugInput = rawSlug!.trim();
    const starter = findBuiltinStarterEntry(slugInput);
    if (!starter) {
      const validSlugs = BUILTIN_STARTER_CATALOG.map((s) => s.slug);
      throw new FlamingoError("NOT_FOUND", `Unknown starter '${slugInput}'.`, {
        details: { slug: slugInput, availableStarters: validSlugs },
        hint: `Valid starter slugs: ${validSlugs.join(", ")}. Run 'npx @semistrict/flamingo starters list' to browse them.`,
      });
    }

    let dbName = starter.title;
    if (typeof options.name === "string") {
      const trimmedName = options.name.trim();
      if (!trimmedName || trimmedName.length > 64) {
        throw new FlamingoError("INVALID_QUERY", "Database '--name' must be between 1 and 64 characters.", {
          details: { name: options.name },
          hint: "Pass a non-empty name up to 64 characters, or omit --name to use the starter's title.",
        });
      }
      dbName = trimmedName;
    }

    const folderId = typeof options.folder === "string" && options.folder.trim() ? options.folder.trim() : undefined;
    const customId = typeof options.id === "string" && options.id.trim() ? options.id.trim() : undefined;

    const payload: {
      action: "create";
      name: string;
      template: string;
      folderId?: string;
      id?: string;
    } = {
      action: "create",
      name: dbName,
      template: `${BUILTIN_STARTER_ORG_ID}/${starter.slug}`,
      ...(folderId ? { folderId } : {}),
      ...(customId ? { id: customId } : {}),
    };

    if (options["dry-run"] === true) {
      printJson(ctx.io, {
        command: "starters launch",
        toolName: "database_manage",
        dryRun: true,
        validated: true,
        starter,
        input: payload,
      });
      return;
    }

    const connection = await ctx.connect();
    const created = (await connection.call("database_manage", payload)) as DatabaseMeta & {
      siteUrl?: string | null;
      slug?: string | null;
    };

    const siteUrl =
      (typeof created.siteUrl === "string" && created.siteUrl.trim() ? created.siteUrl : null) ??
      (await resolveFallbackSiteUrl(ctx, created.id, created.orgId));

    const nextSteps: string[] = [];
    if (siteUrl) {
      nextSteps.push(`Open ${siteUrl} in a signed-in browser.`);
    }
    nextSteps.push(`Preview from the terminal with 'npx @semistrict/flamingo pages preview --db ${created.id} --route / --out preview.png'.`);
    nextSteps.push(`Pull locally to customize with 'npx @semistrict/flamingo pull ./${starter.slug} --db ${created.id}'.`);
    if (starter.requiresConnections.length > 0) {
      nextSteps.push(
        `Connect optional live integration(s) (${starter.requiresConnections.join(", ")}) via 'npx @semistrict/flamingo connections inspect'.`,
      );
    }

    printJson(ctx.io, {
      id: created.id,
      name: created.name ?? dbName,
      slug: created.slug ?? null,
      siteUrl,
      starter: {
        slug: starter.slug,
        title: starter.title,
        category: starter.category,
        requiresConnections: starter.requiresConnections,
      },
      next: nextSteps.join(" "),
    });
  },
};

export const STARTERS_COMMANDS = [startersListCommand, startersLaunchCommand] as const;
