import { join, resolve, win32 } from "node:path";
import { SITE_AUTHORING_HINT, FlamingoError } from "@flamingo/protocol";
import { confirmDestructiveAction } from "../../agent-context.ts";
import { printJson, requireDatabaseId, type CliCommand, type CliContext } from "../../cli-command.ts";
import { PROJECT_CONFIG_FILENAME, updateConfigFile } from "../../config.ts";
import {
  ALL_SYNC_SECTIONS,
  initProject,
  loadProject,
  pullProject,
  syncProject,
  validateProjectOffline,
  watchProjectDirectory,
  type SyncSection,
} from "../../project.ts";
import { readProjectManifestOnly, runProjectPagesBuild } from "../../project/build.ts";
import { withProcessSignals } from "./shared.ts";

/** Derive a fallback database name from a POSIX or Windows project directory path. */
export function deriveProjectDatabaseName(targetDir: string): string {
  const trimmed = targetDir.replace(/[\\/]+$/, "");
  const name = win32.basename(trimmed);
  if (!name || /^[a-zA-Z]:$/.test(name)) return "flamingo-app";
  return name;
}

function parseOnlySections(raw: string | boolean | undefined): SyncSection[] | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const parts = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const p of parts) {
    if (!ALL_SYNC_SECTIONS.includes(p as SyncSection)) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Unknown --only section '${p}'. Valid sections: ${ALL_SYNC_SECTIONS.join(", ")}.`,
      );
    }
  }
  return parts as SyncSection[];
}

const initCommand: CliCommand = {
  path: ["init"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "Scaffold a new Flamingo database project directory (flamingo.jsonc + rules + pages/)",
  description:
    SITE_AUTHORING_HINT + "\n\nCreates a portable, Git-friendly Flamingo database project directory with flamingo.jsonc (JSONC manifest), flamingo.rules, and starter pages/. Sync it to a live database with `npx @semistrict/flamingo sync` or `npx @semistrict/flamingo sync --create`.",
  positionals: [{ name: "dir", optional: true }],
  options: {
    name: { type: "string", valueName: "name", description: "Database name in flamingo.jsonc (default: directory name)" },
    "no-pages": { type: "boolean", description: "Skip scaffolding the starter pages/ directory" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const targetDir = dir ? resolve(ctx.cwd, dir) : ctx.cwd;
    const result = await initProject(targetDir, {
      name: typeof options.name === "string" ? options.name : undefined,
      withPages: options["no-pages"] !== true,
      force: options.force === true,
    });
    printJson(ctx.io, options["no-pages"] ? result : { ...result, pageAuthoring: { guide: SITE_AUTHORING_HINT } });
  },
};

const syncCommand: CliCommand = {
  path: ["sync"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "Sync a flamingo.jsonc project directory (rules, indexes, APIs, bindings, pages) to a live DB",
  supportsDryRun: true,
  description:
    SITE_AUTHORING_HINT + "\n\nReads flamingo.jsonc (plus flamingo.rules, pages/, apis/*.jsonc, the bindings' modules) in <dir> (default '.'), validates with rules_plan, captures an automatic safety checkpoint before mutating (unless --no-checkpoint), and applies only changed sections. Pass --create to create a brand-new database and bind .flamingo.json.",
  positionals: [{ name: "dir", optional: true }],
  options: {
    prune: { type: "boolean", description: "Delete live pages and APIs not present on disk" },
    create: { type: "boolean", description: "Create a new database from the manifest name and write .flamingo.json" },
    name: { type: "string", valueName: "name", description: "Override database name when using --create" },
    seed: { type: "boolean", description: "Also insert missing records from seed.jsonc / seed.json" },
    "no-checkpoint": { type: "boolean", description: "Skip the automatic pre-sync safety checkpoint" },
    "no-lint": { type: "boolean", description: "Override HTML lint/validation errors and push anyway" },
    "no-build": { type: "boolean", description: "Skip running pages.build from flamingo.jsonc before syncing" },
    only: {
      type: "string",
      valueName: "list",
      description: `Comma-separated sections to sync (${ALL_SYNC_SECTIONS.join(",")})`,
    },
    watch: { type: "boolean", description: "Watch the project directory and re-sync on file changes" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const targetDir = dir ? resolve(ctx.cwd, dir) : ctx.cwd;
    const only = parseOnlySections(options.only);
    const isDryRun = options["dry-run"] === true;
    const skipBuild = options["no-build"] === true;
    const pagesSelected = !only || only.length === 0 || only.includes("pages");

    if (!isDryRun && !skipBuild && pagesSelected) {
      const preflight = await readProjectManifestOnly(targetDir);
      if (preflight?.manifest.pages?.build) {
        ctx.io.stderr(`Running pages.build: ${preflight.manifest.pages.build}`);
        await runProjectPagesBuild(targetDir, preflight.manifest.pages.build, {
          env: ctx.io.env,
          onOutput: (line) => ctx.io.stderr(line),
        });
      }
    }

    if (options.prune === true && !isDryRun) {
      const confirmed = await confirmDestructiveAction(ctx, "sync --prune", {
        force: options.force === true,
        supportsDryRun: true,
      });
      if (!confirmed) return 1;
    }

    // Offline dry-run validation when no database is bound yet (or when combining --create --dry-run).
    if (isDryRun && (options.create === true || !ctx.defaultDatabaseId)) {
      const offlineResult = await validateProjectOffline(targetDir, {
        seed: options.seed === true ? true : undefined,
        ignoreHtmlErrors: options["no-lint"] === true,
        only,
        env: ctx.io.env,
        wouldCreateDatabase: options.create === true,
      });
      printJson(ctx.io, offlineResult);
      return;
    }

    let databaseId: string;
    let isNewDatabase = false;
    let connection: Awaited<ReturnType<CliContext["connect"]>>;
    if (options.create === true) {
      // Validate manifest, rules, APIs, pages, and seed IDs offline BEFORE creating a database.
      await validateProjectOffline(targetDir, {
        seed: options.seed === true,
        ignoreHtmlErrors: options["no-lint"] === true,
        only,
        env: ctx.io.env,
      });
      const loaded = await loadProject(targetDir);
      connection = await ctx.connect();
      const dbName =
        (typeof options.name === "string" && options.name.trim()) ||
        loaded.manifest.name ||
        deriveProjectDatabaseName(targetDir);
      const created = (await connection.call("database_manage", {
        action: "create",
        name: dbName,
      })) as { id: string };
      databaseId = created.id;
      isNewDatabase = true;
      const orgId = await ctx.resolveOrgId().catch(() => undefined);
      await updateConfigFile(join(targetDir, PROJECT_CONFIG_FILENAME), {
        server: ctx.requireServerUrl(),
        db: databaseId,
        ...(orgId ? { org: orgId } : {}),
      });
    } else {
      databaseId = await requireDatabaseId(ctx);
      connection = await ctx.connect();
    }

    const baseOpts = {
      dryRun: options["dry-run"] === true,
      prune: options.prune === true,
      force: options.force === true,
      seed: options.seed === true,
      noCheckpoint: options["no-checkpoint"] === true,
      ignoreHtmlErrors: options["no-lint"] === true,
      only,
      env: ctx.io.env,
      fetch: ctx.fetch,
    };

    const resolveSiteUrl = async () => {
      const orgId = await ctx.resolveOrgId().catch(() => undefined);
      return orgId ? `${ctx.requireServerUrl()}/sites/${encodeURIComponent(orgId)}/${encodeURIComponent(databaseId)}/` : undefined;
    };

    if (options.watch === true) {
      if (baseOpts.dryRun) throw new FlamingoError("INVALID_QUERY", "--watch cannot be combined with --dry-run.");
      const { signal, dispose } = withProcessSignals(ctx.signal);
      try {
        ctx.io.stderr(`Watching ${targetDir} → syncing to ${databaseId} (Ctrl+C to stop)...`);
        await watchProjectDirectory(
          targetDir,
          async (initial) => {
            const res = await syncProject(connection, databaseId, targetDir, {
              ...baseOpts,
              isNewDatabase: initial && isNewDatabase,
              noCheckpoint: initial ? baseOpts.noCheckpoint : true,
              seed: initial ? baseOpts.seed : false,
            });
            printJson(ctx.io, res);
          },
          { signal },
        );
      } finally {
        dispose();
      }
      return;
    }

    const res = await syncProject(connection, databaseId, targetDir, {
      ...baseOpts,
      isNewDatabase,
    });
    const siteUrl = res.pages ? await resolveSiteUrl() : undefined;
    printJson(ctx.io, {
      ...res,
      ...(isNewDatabase ? { createdDatabase: true } : {}),
      ...(siteUrl ? { siteUrl } : {}),
    });
  },
};

const diffCommand: CliCommand = {
  path: ["diff"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "Show what `npx @semistrict/flamingo sync` would change between disk and the live database",
  positionals: [{ name: "dir", optional: true }],
  options: {
    prune: { type: "boolean", description: "Include live pages and APIs that --prune would delete" },
    seed: { type: "boolean", description: "Include pending seed records from seed.jsonc / seed.json" },
    only: {
      type: "string",
      valueName: "list",
      description: `Comma-separated sections to diff (${ALL_SYNC_SECTIONS.join(",")})`,
    },
    "exit-code": { type: "boolean", description: "Exit with code 2 when differences exist (for CI)" },
    "no-lint": { type: "boolean", description: "Skip HTML lint/validation errors during diff" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const targetDir = dir ? resolve(ctx.cwd, dir) : ctx.cwd;
    const databaseId = await requireDatabaseId(ctx);
    const res = await syncProject(await ctx.connect(), databaseId, targetDir, {
      dryRun: true,
      prune: options.prune === true,
      seed: options.seed === true,
      ignoreHtmlErrors: options["no-lint"] === true,
      only: parseOnlySections(options.only),
      env: ctx.io.env,
      fetch: ctx.fetch,
    });
    printJson(ctx.io, res);
    if (options["exit-code"] === true && res.hasChanges) return 2;
  },
};

const pullCommand: CliCommand = {
  path: ["pull"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "Pull a live database's rules, indexes, APIs, bindings, and pages into a project directory",
  supportsDryRun: true,
  description:
    "Materializes the live database's developer-configured state into <dir> (default '.') as flamingo.jsonc, flamingo.rules, pages/, apis/*.jsonc (with secrets redacted to null), and bindings/*.ts. Also writes .flamingo.json unless --no-link is passed.",
  positionals: [{ name: "dir", optional: true }],
  options: {
    clean: { type: "boolean", description: "Delete local files in pages/ that no longer exist on the server" },
    "pages-dir": { type: "string", valueName: "dir", description: "Subdirectory for pulled pages (default: pages)" },
    "no-link": { type: "boolean", description: "Do not write .flamingo.json binding this directory to the database" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const targetDir = dir ? resolve(ctx.cwd, dir) : ctx.cwd;
    const isDryRun = options["dry-run"] === true;
    if (options.clean === true && !isDryRun) {
      const confirmed = await confirmDestructiveAction(ctx, "pull --clean", {
        force: options.force === true,
        supportsDryRun: true,
      });
      if (!confirmed) return 1;
    }
    const databaseId = await requireDatabaseId(ctx);
    const connection = await ctx.connect();
    const res = await pullProject(connection, databaseId, targetDir, {
      clean: options.clean === true,
      dryRun: isDryRun,
      pagesDir: typeof options["pages-dir"] === "string" ? options["pages-dir"] : undefined,
      fetch: ctx.fetch,
    });
    if (!isDryRun && options["no-link"] !== true) {
      const orgId = await ctx.resolveOrgId().catch(() => undefined);
      await updateConfigFile(join(targetDir, PROJECT_CONFIG_FILENAME), {
        server: ctx.requireServerUrl(),
        db: databaseId,
        ...(orgId ? { org: orgId } : {}),
      });
    }
    printJson(ctx.io, res);
  },
};

export const PROJECT_COMMANDS = [initCommand, syncCommand, diffCommand, pullCommand] as const;
