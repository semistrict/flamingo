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

export const PAGES_COMMANDS = [pagesPushCommand, pagesPullCommand, pagesListCommand] as const;
