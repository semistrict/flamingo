import { findCommand } from "@flamingo/commands";
import { SITE_AUTHORING_HINT, FlamingoError, type OrgOverview } from "@flamingo/protocol";
import { confirmDestructiveAction } from "../../agent-context.ts";
import { printJson, requireDatabaseId, type CliCommand, type CliContext } from "../../cli-command.ts";
import {
  listPages,
  pullPagesDirectory,
  pushPagesDirectory,
  watchPagesDirectory,
  type PushPagesResult,
} from "../../pages.ts";
import { withProcessSignals } from "./shared.ts";

const CATEGORY = "Hosted Sites (flamingo:pages)" as const;
const MAX_PAGE_ROUTE_CHARS = 2_048;
const MAX_PAGE_SLUG_CHARS = 128;
const MAX_PAGE_TITLE_CHARS = 200;

type PageLocator =
  | { label: string; payload: { route: string } | { id: string } }
  | { label: string; payload: { targetRoute: string } | { id: string } };

function parsePageLocator(raw: string | undefined, mode: "get" | "delete"): { label: string; payload: { route: string } | { id: string } };
function parsePageLocator(raw: string | undefined, mode: "update"): { label: string; payload: { targetRoute: string } | { id: string } };
function parsePageLocator(raw: string | undefined, mode: "get" | "delete" | "update"): PageLocator {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Provide a page <id-or-route>.", {
      details: { field: "locator" },
      hint: "Pass a document ID (e.g. 'pg_abc') or a route starting with '/' (e.g. '/dashboard').",
    });
  }
  if (trimmed.startsWith("/")) {
    if (trimmed.length > MAX_PAGE_ROUTE_CHARS) {
      throw new FlamingoError("INVALID_QUERY", `Page route must be at most ${MAX_PAGE_ROUTE_CHARS} characters.`, {
        details: { field: "route", length: trimmed.length, max: MAX_PAGE_ROUTE_CHARS },
      });
    }
    return {
      label: trimmed,
      payload: mode === "update" ? { targetRoute: trimmed } : { route: trimmed },
    } as PageLocator;
  }
  if (trimmed.includes("/") || trimmed === "." || trimmed === "..") {
    throw new FlamingoError("INVALID_QUERY", "Page ID must be a document ID without '/' (prefix routes with '/').", {
      details: { field: "id", value: raw },
      hint: "Pass a document ID (e.g. 'pg_abc') or a route starting with '/' (e.g. '/dashboard').",
    });
  }
  return { label: trimmed, payload: { id: trimmed } };
}

function parseRequiredSlug(raw: string | undefined, label = "<slug>"): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", `Provide a non-empty ${label}.`, {
      details: { field: "slug" },
    });
  }
  if (trimmed.length > MAX_PAGE_SLUG_CHARS) {
    throw new FlamingoError("INVALID_QUERY", `Page slug must be at most ${MAX_PAGE_SLUG_CHARS} characters.`, {
      details: { field: "slug", length: trimmed.length, max: MAX_PAGE_SLUG_CHARS },
    });
  }
  return trimmed;
}

function parseOptionalSlug(raw: string | boolean | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new FlamingoError("INVALID_QUERY", "--slug must be a non-empty string.", {
      details: { field: "slug" },
    });
  }
  return parseRequiredSlug(raw, "--slug");
}

function parseRequiredTitle(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Provide a non-empty page <title>.", {
      details: { field: "title" },
    });
  }
  if (trimmed.length > MAX_PAGE_TITLE_CHARS) {
    throw new FlamingoError("INVALID_QUERY", `Page title must be at most ${MAX_PAGE_TITLE_CHARS} characters.`, {
      details: { field: "title", length: trimmed.length, max: MAX_PAGE_TITLE_CHARS },
    });
  }
  return trimmed;
}

function printPagesDryRun(ctx: CliContext, command: string, payload: Record<string, unknown>): void {
  const spec = findCommand("pages_manage");
  const previewDb = ctx.defaultDatabaseId?.trim();
  const inputForValidation = {
    databaseId: previewDb || "<databaseId>",
    ...payload,
  };
  let validated: Record<string, unknown> = {
    ...(previewDb ? { databaseId: previewDb } : {}),
    ...payload,
  };
  if (spec) {
    const parsed = spec.input.safeParse(inputForValidation);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`);
      throw new FlamingoError("INVALID_QUERY", `Invalid input for pages_manage: ${issues.join("; ")}`, {
        details: {
          command: "pages_manage",
          issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
        },
        hint: "Fix the fields in details.issues and retry. Run 'npx @semistrict/flamingo schema pages_manage' for exact input schema.",
      });
    }
    const data = parsed.data as Record<string, unknown>;
    if (!previewDb) {
      const { databaseId: _placeholder, ...rest } = data;
      validated = rest;
    } else {
      validated = data;
    }
  }
  printJson(ctx.io, {
    command,
    toolName: "pages_manage",
    dryRun: true,
    validated: true,
    input: validated,
  });
}

/** The live site's URL, when the credential may read the org (to learn its ID). */
async function siteUrl(ctx: CliContext, databaseId: string): Promise<string | undefined> {
  if (ctx.defaultOrgId) {
    return new URL(`/sites/${ctx.defaultOrgId}/${databaseId}/`, ctx.serverUrl).toString();
  }
  try {
    const { orgId } = (await (await ctx.connect()).call("org_inspect", { section: "overview" })) as OrgOverview;
    return new URL(`/sites/${orgId}/${databaseId}/`, ctx.serverUrl).toString();
  } catch (err) {
    if (err instanceof FlamingoError && err.code === "FORBIDDEN_SCOPE") return undefined;
    throw err;
  }
}

/** Format `pages push` output and real-browser verification guidance (shared by normal push and `--watch`). */
export function formatPagesPushOutput(
  result: PushPagesResult,
  url: string | undefined,
): PushPagesResult & { siteUrl?: string; next?: string } {
  const publishedChanges = !result.dryRun && (result.uploaded > 0 || result.pruned > 0);
  let next: string | undefined;
  if (publishedChanges) {
    const previewGuidance =
      "Also run 'npx @semistrict/flamingo pages preview --route / --out preview.png' (and '--device mobile') for desktop/mobile visual checks.";
    next = url
      ? `Open ${url} in a real signed-in browser, exercise the workflow, and check console/network for errors. ${previewGuidance}`
      : `Resolve the organization context with '--org <orgId>' (or 'npx @semistrict/flamingo use --org <orgId>', or sign in with 'org:read') to get the live site URL, then open it in a real signed-in browser, exercise the workflow, and check console/network for errors. ${previewGuidance}`;
  }
  return {
    ...result,
    ...(url ? { siteUrl: url } : {}),
    ...(next ? { next } : {}),
  };
}

const pagesPushCommand: CliCommand = {
  path: ["pages", "push"],
  category: "Hosted Sites (flamingo:pages)",
  summary: "Publish a local directory as the database's live site (flamingo:pages)",
  supportsDryRun: true,
  description:
    SITE_AUTHORING_HINT + "\n\nWalks <dir>, skips unchanged files (unless --force), uploads binaries and >64 KiB text files as $assets concurrently, and applies atomic batches. Pass --watch to auto-republish on file edits.",
  positionals: [{ name: "dir" }],
  options: {
    spa: { type: "boolean", description: "Serve /index.html for unknown routes" },
    prune: { type: "boolean", description: "Delete pages whose files are gone" },
    "always-asset": { type: "boolean", description: "Store text files as assets too" },
    "cache-control": { type: "string", valueName: "value", description: 'Cache-Control (default "private, no-store")' },
    "hide-chrome": { type: "boolean", description: "Hide the Flamingo top bar on HTML pages (white-label mode)" },
    "no-lint": { type: "boolean", description: "Override HTML lint/validation errors and push anyway" },
    ignore: { type: "string", valueName: "patterns", description: "Comma-separated extra file/dir names or *.ext patterns to skip" },
    watch: { type: "boolean", description: "Watch <dir> and automatically re-push when files change" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const isDryRun = options["dry-run"] === true;
    if (options.prune === true && !isDryRun) {
      const confirmed = await confirmDestructiveAction(ctx, "pages push --prune", {
        force: options.force === true,
        supportsDryRun: true,
      });
      if (!confirmed) return 1;
    }
    const databaseId = await requireDatabaseId(ctx);
    const ignore =
      typeof options.ignore === "string"
        ? options.ignore
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    const pushOpts = {
      spa: options.spa === true,
      prune: options.prune === true,
      alwaysAsset: options["always-asset"] === true,
      hideChrome: options["hide-chrome"] === true,
      dryRun: isDryRun,
      force: options.force === true,
      ignoreHtmlErrors: options["no-lint"] === true,
      ignore,
      fetch: ctx.fetch,
      ...(typeof options["cache-control"] === "string" ? { cacheControl: options["cache-control"] } : {}),
    };

    const connection = await ctx.connect();
    const url = await siteUrl(ctx, databaseId);

    if (options.watch === true) {
      const { signal, dispose } = withProcessSignals(ctx.signal);
      try {
        ctx.io.stderr(`Watching ${dir} for changes (Ctrl-C to stop)...`);
        await watchPagesDirectory(
          dir!,
          async () => {
            const result = await pushPagesDirectory(connection, databaseId, dir!, pushOpts);
            printJson(ctx.io, formatPagesPushOutput(result, url));
          },
          { signal },
        );
      } finally {
        dispose();
      }
      return;
    }

    const result = await pushPagesDirectory(connection, databaseId, dir!, pushOpts);
    printJson(ctx.io, formatPagesPushOutput(result, url));
  },
};

const pagesPullCommand: CliCommand = {
  path: ["pages", "pull"],
  category: "Hosted Sites (flamingo:pages)",
  summary: "Download the database's live site (flamingo:pages) to a local directory",
  supportsDryRun: true,
  positionals: [{ name: "dir" }],
  options: {
    clean: { type: "boolean", description: "Remove local files in <dir> that do not exist in flamingo:pages" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const isDryRun = options["dry-run"] === true;
    if (options.clean === true && !isDryRun) {
      const confirmed = await confirmDestructiveAction(ctx, "pages pull --clean", {
        force: options.force === true,
        supportsDryRun: true,
      });
      if (!confirmed) return 1;
    }
    const databaseId = await requireDatabaseId(ctx);
    const result = await pullPagesDirectory(await ctx.connect(), databaseId, dir!, {
      clean: options.clean === true,
      dryRun: isDryRun,
      fetch: ctx.fetch,
    });
    printJson(ctx.io, result);
  },
};

const pagesListCommand: CliCommand = {
  path: ["pages", "list"],
  category: "Hosted Sites (flamingo:pages)",
  summary: "List all routes published in flamingo:pages and the live site URL",
  async run(ctx) {
    const databaseId = await requireDatabaseId(ctx);
    const connection = await ctx.connect();
    const [pages, url] = await Promise.all([listPages(connection, databaseId), siteUrl(ctx, databaseId)]);
    printJson(ctx.io, { databaseId, ...(url ? { siteUrl: url } : {}), pages });
  },
};

const pagesGetCommand: CliCommand = {
  path: ["pages", "get"],
  category: CATEGORY,
  summary: "Fetch a single hosted page by document ID or route",
  description: "Shortcut for pages_manage({ action: 'get', id | route }). Prefix routes with '/' (e.g. '/dashboard').",
  positionals: [{ name: "id-or-route" }],
  async run(ctx, { positionals: [rawTarget] }) {
    const locator = parsePageLocator(rawTarget, "get");
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("pages_manage", {
      databaseId,
      action: "get",
      ...locator.payload,
    });
    printJson(ctx.io, result);
  },
};

const pagesSetSlugCommand: CliCommand = {
  path: ["pages", "set-slug"],
  category: CATEGORY,
  summary: "Change a hosted page's URL slug (prior slugs 308-redirect)",
  supportsDryRun: true,
  description:
    "Shortcut for pages_manage({ action: 'update', id | targetRoute, slug }). Prior slugs are preserved as permanent 308 redirects. Pass --dry-run to validate and preview offline.",
  positionals: [{ name: "id-or-route" }, { name: "slug" }],
  async run(ctx, { positionals: [rawTarget, rawSlug], options }) {
    const locator = parsePageLocator(rawTarget, "update");
    const slug = parseRequiredSlug(rawSlug);
    const actionPayload = {
      action: "update" as const,
      ...locator.payload,
      slug,
    };
    if (options["dry-run"] === true) {
      printPagesDryRun(ctx, "pages set-slug", actionPayload);
      return;
    }
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("pages_manage", {
      databaseId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

const pagesRenameCommand: CliCommand = {
  path: ["pages", "rename"],
  category: CATEGORY,
  summary: "Update a hosted page's title (and optionally its slug)",
  supportsDryRun: true,
  description:
    "Shortcut for pages_manage({ action: 'update', id | targetRoute, title, slug? }). Pass --dry-run to validate and preview offline.",
  positionals: [{ name: "id-or-route" }, { name: "title" }],
  options: {
    slug: {
      type: "string",
      valueName: "slug",
      description: "Optionally update the page's URL slug too (prior slugs 308-redirect)",
    },
  },
  async run(ctx, { positionals: [rawTarget, rawTitle], options }) {
    const locator = parsePageLocator(rawTarget, "update");
    const title = parseRequiredTitle(rawTitle);
    const slug = parseOptionalSlug(options.slug);
    const actionPayload = {
      action: "update" as const,
      ...locator.payload,
      title,
      ...(slug !== undefined ? { slug } : {}),
    };
    if (options["dry-run"] === true) {
      printPagesDryRun(ctx, "pages rename", actionPayload);
      return;
    }
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("pages_manage", {
      databaseId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

const pagesDeleteCommand: CliCommand = {
  path: ["pages", "delete"],
  category: CATEGORY,
  summary: "Delete a hosted page by document ID or route",
  supportsDryRun: true,
  description:
    "Shortcut for pages_manage({ action: 'delete', id | route }). Requires confirmation (or --force in non-interactive mode); pass --dry-run to validate and preview offline.",
  positionals: [{ name: "id-or-route" }],
  async run(ctx, { positionals: [rawTarget], options }) {
    const locator = parsePageLocator(rawTarget, "delete");
    const actionPayload = {
      action: "delete" as const,
      ...locator.payload,
    };
    if (options["dry-run"] === true) {
      printPagesDryRun(ctx, "pages delete", actionPayload);
      return;
    }
    const databaseId = await requireDatabaseId(ctx);
    const confirmed = await confirmDestructiveAction(ctx, `pages delete ${locator.label}`, {
      force: options.force === true,
      supportsDryRun: true,
    });
    if (!confirmed) return 1;
    const result = await (await ctx.connect()).call("pages_manage", {
      databaseId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

export const PAGES_COMMANDS = [
  pagesPushCommand,
  pagesPullCommand,
  pagesListCommand,
  pagesGetCommand,
  pagesSetSlugCommand,
  pagesRenameCommand,
  pagesDeleteCommand,
] as const;
