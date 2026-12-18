import { spawn } from "node:child_process";
import { watch as fsWatch } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { parseCsvImport } from "@flamingo/core/csv";
import { packTarGz, parseRules, printRules, sha256Hex, type TarEntry } from "@flamingo/core";
import {
  AssetTextEditSchema,
  SITE_AUTHORING_HINT,
  ExtensionManifestSchema,
  FlamingoError,
  LOG_LEVELS,
  LOG_SOURCES,
  MAX_BATCH_OPS,
  LogLevelSchema,
  LogSourceSchema,
  OrderByClauseSchema,
  QueryWhereSchema,
  parseCollectionPath,
  parseDocumentPath,
  type LogEntry,
  type LogLevel,
  type LogSource,
  type LogsQueryResponse,
  type LogsWatchResponse,
  type OrderByClause,
  type OrgOverview,
  type QueryWhere,
  type ResolvedOrgTheme,
} from "@flamingo/protocol";
import { z } from "zod";
import { downloadRecordAsset, fetchSingleRecord, putLocalAsset } from "../assets.ts";
import { login, temporaryLogin } from "../auth/login.ts";
import { printJson, requireDatabaseId, type CliArgs, type CliCommand, type CliContext } from "../cli-command.ts";
import { PROJECT_CONFIG_FILENAME, updateConfigFile } from "../config.ts";
import {
  EMBEDDED_DOCS,
  EMBEDDED_SKILLS,
  formatDocsIndex,
  formatSkillsIndex,
  requireEmbeddedDoc,
  requireEmbeddedSkill,
  searchEmbeddedDocs,
} from "../docs.ts";
import {
  listPages,
  pullPagesDirectory,
  pushPagesDirectory,
  watchPagesDirectory,
  type PushPagesResult,
} from "../pages.ts";
import {
  ALL_SYNC_SECTIONS,
  initProject,
  loadProject,
  pullProject,
  syncProject,
  validateProjectOffline,
  watchProjectDirectory,
  type SyncSection,
} from "../project.ts";
import {
  exportRecords,
  importRecords,
  parseImportPayload,
  readJsonInput,
  readJsonObject,
  writeExportFile,
} from "../records.ts";
import { pullRules, pushRules, readRulesFile } from "../rules.ts";
import { loadOrgThemeDir, writeOrgThemeDir } from "../theme.ts";
import { threadContext } from "./sessions.ts";
import { parseDurationMs, parseEventFilter, watchRecords } from "../watch.ts";

/**
 * Native CLI workflows: local files & directories, offline embedded documentation & skills,
 * realtime LiveQuery subscriptions & long-polling, and local project/user configuration.
 */

const RULES_OPTION = { type: "string", valueName: "file", description: "Rules file (default flamingo.rules)" } as const;
const INDEXES_OPTION = {
  type: "string",
  valueName: "file",
  description: "Indexes file (default flamingo.indexes.json)",
} as const;

function parsePositiveInt(raw: string | boolean | undefined, flag: string): number | undefined {
  if (typeof raw !== "string") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new FlamingoError("INVALID_QUERY", `--${flag} must be a positive integer.`);
  return n;
}

function parseNonNegInt(raw: string | boolean | undefined, flag: string): number | undefined {
  if (typeof raw !== "string") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new FlamingoError("INVALID_QUERY", `--${flag} must be a non-negative integer.`);
  }
  return n;
}

/** Combine an optional external AbortSignal with SIGINT/SIGTERM for clean terminal cancellation. */
function withProcessSignals(parent?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (parent?.aborted) {
    controller.abort();
    return { signal: controller.signal, dispose: () => {} };
  }
  parent?.addEventListener("abort", abort, { once: true });
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  return {
    signal: controller.signal,
    dispose: () => {
      parent?.removeEventListener("abort", abort);
      process.off("SIGINT", abort);
      process.off("SIGTERM", abort);
    },
  };
}

/* ----------------------------- Setup & Context ----------------------------- */

const loginCommand: CliCommand = {
  path: ["login"],
  category: "Setup & Context",
  summary: "Sign in with OAuth 2.1 in your browser (or --temporary without a browser)",
  description:
    "Discovers the server's authorization server from its MCP endpoint, registers the CLI as an OAuth client, and has you approve in your browser (authorization code + PKCE). Pass --temporary to provision an instant temporary workspace via Proof-of-Work without a browser and receive a single-use Claim URL for a human to take permanent ownership later.",
  options: {
    connections: { type: "boolean", description: "Also request permission to manage API connections" },
    temporary: {
      type: "boolean",
      description: "Provision an instant temporary workspace without a browser (solves a PoW challenge and prints a Claim URL)",
    },
    "workspace-name": {
      type: "string",
      valueName: "name",
      description: "Initial workspace name when using --temporary (1-80 chars)",
    },
    force: {
      type: "boolean",
      description: "Replace an existing stored sign-in when using --temporary",
    },
  },
  async run(ctx, { options }) {
    if (options.temporary === true) {
      if (options.connections) throw new Error("Connection management requires a permanent user login.");
      const existing = await ctx.store.get(ctx.mcpUrl);
      if ((ctx.token || existing.tokens) && options.force !== true) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Already signed in to ${ctx.serverUrl}; refusing to overwrite credentials with a temporary workspace.`,
          {
            hint: "Run 'npx @semistrict/flamingo logout' first (or pass --force to replace the stored login with a temporary workspace).",
          },
        );
      }
      const workspaceName = typeof options["workspace-name"] === "string" ? options["workspace-name"].trim() || undefined : undefined;
      const agentName =
        (typeof options.agent === "string" && options.agent.trim()) ||
        ctx.io.env.FLAMINGO_AGENT_NAME?.trim() ||
        "Flamingo CLI";
      const result = await temporaryLogin({
        mcpUrl: ctx.mcpUrl,
        store: ctx.store,
        workspaceName,
        agentName,
        issuer: ctx.io.env.BOUNCER_ISSUER,
        fetch: ctx.fetch,
        signal: ctx.signal,
        onProgress: (msg) => ctx.io.stderr(msg),
      });
      if (ctx.resolvedConfig.server.source === "flag") {
        await updateConfigFile(ctx.resolvedConfig.userConfigPath, { server: ctx.serverUrl });
      }
      ctx.io.stderr(
        [
          `Temporary workspace created on ${ctx.serverUrl} (expires ${result.expiresAt}).`,
          `Claim it permanently in your browser:`,
          "",
          `  ${result.claimUrl}`,
          "",
        ].join("\n"),
      );
      printJson(ctx.io, {
        server: ctx.serverUrl,
        temporary: true,
        claimUrl: result.claimUrl,
        expiresAt: result.expiresAt,
        ...(result.bouncerOrgId ? { bouncerOrgId: result.bouncerOrgId } : {}),
      });
      return;
    }

    await login({
      connections: options.connections === true,
      mcpUrl: ctx.mcpUrl,
      store: ctx.store,
      showAuthorizationUrl: (url) => {
        ctx.io.stderr(`Opening your browser to sign in. If it does not open, visit:\n\n  ${url}\n`);
        ctx.io.openUrl?.(url.toString());
      },
    });
    if (ctx.resolvedConfig.server.source === "flag") {
      await updateConfigFile(ctx.resolvedConfig.userConfigPath, { server: ctx.serverUrl });
      ctx.io.stderr(`Signed in to ${ctx.serverUrl} (saved as default server).`);
    } else {
      ctx.io.stderr(`Signed in to ${ctx.serverUrl}.`);
    }
  },
};

const logoutCommand: CliCommand = {
  path: ["logout"],
  category: "Setup & Context",
  summary: "Forget the stored sign-in for the server",
  async run(ctx) {
    await ctx.store.remove(ctx.mcpUrl);
    ctx.io.stderr(`Signed out of ${ctx.serverUrl}.`);
  },
};

const useCommand: CliCommand = {
  path: ["use"],
  category: "Setup & Context",
  summary: "Save default --server, --db, and --org (user config or .flamingo.json)",
  description:
    "Pass global flags (--server, --db, --org) to save defaults so you do not have to repeat them on every command. Pass an empty string (e.g. --db '') to clear one field, or --clear to reset the config file. Use --local to write .flamingo.json in the current directory.",
  options: {
    local: { type: "boolean", description: `Write ${PROJECT_CONFIG_FILENAME} in the current directory instead of user config` },
    clear: { type: "boolean", description: "Clear all saved defaults in the target config file" },
  },
  async run(ctx, { options }) {
    const targetPath = options.local === true
      ? join(ctx.cwd, PROJECT_CONFIG_FILENAME)
      : ctx.resolvedConfig.userConfigPath;

    if (options.clear === true) {
      const updated = await updateConfigFile(targetPath, { server: null, db: null, org: null });
      printJson(ctx.io, { path: targetPath, config: updated });
      return;
    }

    const patch: { server?: string | null; db?: string | null; org?: string | null } = {};
    if (typeof options.server === "string") patch.server = options.server.trim() || null;
    if (typeof options.db === "string") patch.db = options.db.trim() || null;
    if (typeof options.org === "string") patch.org = options.org.trim() || null;

    if (Object.keys(patch).length === 0) {
      printJson(ctx.io, {
        server: ctx.resolvedConfig.server,
        db: ctx.resolvedConfig.db,
        org: ctx.resolvedConfig.org,
        projectConfigPath: ctx.resolvedConfig.projectConfigPath ?? null,
        userConfigPath: ctx.resolvedConfig.userConfigPath,
      });
      return;
    }

    const updated = await updateConfigFile(targetPath, patch);
    printJson(ctx.io, { path: targetPath, config: updated });
  },
};

const statusCommand: CliCommand = {
  path: ["status"],
  category: "Setup & Context",
  summary: "Show active server, database, config sources, and sign-in status",
  options: {
    offline: { type: "boolean", description: "Skip contacting the server (only show local config and credentials)" },
  },
  async run(ctx, { options }) {
    const stored = await ctx.store.get(ctx.mcpUrl);
    const authMode = ctx.token ? "token" : stored.tokens ? "oauth" : "none";
    const authInfo: Record<string, unknown> = {
      mode: authMode,
      signedIn: authMode !== "none",
      ...(stored.temporary && !ctx.token
        ? {
            temporary: true,
            claimUrl: stored.temporary.claimUrl,
            expiresAt: stored.temporary.expiresAt,
          }
        : {}),
    };
    const summary: Record<string, unknown> = {
      server: ctx.resolvedConfig.server,
      db: ctx.resolvedConfig.db.value ? ctx.resolvedConfig.db : null,
      org: ctx.resolvedConfig.org.value ? ctx.resolvedConfig.org : null,
      auth: authInfo,
      configFiles: {
        project: ctx.resolvedConfig.projectConfigPath ?? null,
        user: ctx.resolvedConfig.userConfigPath,
        credentials: ctx.store.path,
      },
    };

    if (options.offline !== true && authMode !== "none") {
      try {
        const overview = (await (await ctx.connect()).call("org_inspect", { section: "overview" })) as OrgOverview;
        summary.connected = true;
        summary.organization = {
          orgId: overview.orgId,
          ...(overview.temporary === true
            ? {
                temporary: true,
                temporaryExpiresAt: overview.temporaryExpiresAt ?? stored.temporary?.expiresAt ?? null,
              }
            : {}),
          databases: overview.databases.map((d) => ({ id: d.id, name: d.name })),
        };
        if (overview.temporary !== true && stored.temporary && !ctx.token) {
          // The human claimed the temporary workspace on Bouncer: clear stale local temporary metadata.
          await ctx.store.update(ctx.mcpUrl, ({ client, tokens }) => ({ client, tokens }));
          authInfo.temporary = false;
          delete authInfo.claimUrl;
          delete authInfo.expiresAt;
        }
      } catch (err) {
        summary.connected = false;
        summary.connectionError = err instanceof Error ? err.message : String(err);
      }
    }

    printJson(ctx.io, summary);
  },
};

const devCommand: CliCommand = {
  path: ["dev"],
  category: "Setup & Context",
  summary: "Run the local Flamingo server (in a Flamingo checkout)",
  run: () =>
    new Promise<number>((resolve) => {
      const child = spawn("pnpm", ["--filter", "@flamingo/cloudflare", "dev"], { stdio: "inherit" });
      child.on("close", (code) => resolve(code ?? 0));
    }),
};

/* ----------------------------- Project Sync (flamingo.jsonc) ----------------------------- */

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
    comments: { type: "boolean", description: "Enable the comments add-on in flamingo.jsonc" },
    "no-pages": { type: "boolean", description: "Skip scaffolding the starter pages/ directory" },
    force: { type: "boolean", description: "Overwrite existing manifest/starter files" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const targetDir = dir ? resolve(ctx.cwd, dir) : ctx.cwd;
    const result = await initProject(targetDir, {
      name: typeof options.name === "string" ? options.name : undefined,
      comments: options.comments === true,
      withPages: options["no-pages"] !== true,
      force: options.force === true,
    });
    printJson(ctx.io, options["no-pages"] ? result : { ...result, pageAuthoring: { guide: SITE_AUTHORING_HINT } });
  },
};

const syncCommand: CliCommand = {
  path: ["sync"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "Sync a flamingo.jsonc project directory (rules, indexes, extensions, APIs, pages) to a live DB",
  description:
    SITE_AUTHORING_HINT + "\n\nReads flamingo.jsonc (plus flamingo.rules, pages/, apis/*.jsonc, the bindings' modules) in <dir> (default '.'), validates with rules_plan, captures an automatic safety checkpoint before mutating (unless --no-checkpoint), and applies only changed sections. Pass --create to create a brand-new database and bind .flamingo.json.",
  positionals: [{ name: "dir", optional: true }],
  options: {
    "dry-run": { type: "boolean", description: "Validate and show planned changes without writing" },
    prune: { type: "boolean", description: "Delete live pages and APIs not present on disk" },
    force: { type: "boolean", description: "Re-apply all sections even when unchanged" },
    create: { type: "boolean", description: "Create a new database from the manifest name and write .flamingo.json" },
    name: { type: "string", valueName: "name", description: "Override database name when using --create" },
    seed: { type: "boolean", description: "Also insert missing records from seed.jsonc / seed.json" },
    "no-checkpoint": { type: "boolean", description: "Skip the automatic pre-sync safety checkpoint" },
    "no-lint": { type: "boolean", description: "Override HTML lint/validation errors and push anyway" },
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
        targetDir.split("/").filter(Boolean).pop() ||
        "flamingo-app";
      const created = (await connection.call("database_manage", {
        action: "create",
        name: dbName,
        ...(loaded.manifest.extensions ? { extensions: loaded.manifest.extensions } : {}),
      })) as { id: string };
      databaseId = created.id;
      isNewDatabase = true;
      const orgId = await ctx.resolveOrgId().catch(() => undefined);
      await updateConfigFile(join(targetDir, PROJECT_CONFIG_FILENAME), {
        server: ctx.serverUrl,
        db: databaseId,
        ...(orgId ? { org: orgId } : {}),
      });
    } else {
      databaseId = requireDatabaseId(ctx);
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
      return orgId ? `${ctx.serverUrl}/sites/${encodeURIComponent(orgId)}/${encodeURIComponent(databaseId)}/` : undefined;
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
    const res = await syncProject(await ctx.connect(), requireDatabaseId(ctx), targetDir, {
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
  summary: "Pull a live database's rules, indexes, extensions, APIs, and pages into a project directory",
  description:
    "Materializes the live database's developer-configured state into <dir> (default '.') as flamingo.jsonc, flamingo.rules, pages/, apis/*.jsonc (with secrets redacted to null), and bindings/*.ts. Also writes .flamingo.json unless --no-link is passed.",
  positionals: [{ name: "dir", optional: true }],
  options: {
    clean: { type: "boolean", description: "Delete local files in pages/ that no longer exist on the server" },
    "dry-run": { type: "boolean", description: "Preview what would be pulled without writing files" },
    "pages-dir": { type: "string", valueName: "dir", description: "Subdirectory for pulled pages (default: pages)" },
    "no-link": { type: "boolean", description: "Do not write .flamingo.json binding this directory to the database" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const targetDir = dir ? resolve(ctx.cwd, dir) : ctx.cwd;
    const databaseId = requireDatabaseId(ctx);
    const connection = await ctx.connect();
    const res = await pullProject(connection, databaseId, targetDir, {
      clean: options.clean === true,
      dryRun: options["dry-run"] === true,
      pagesDir: typeof options["pages-dir"] === "string" ? options["pages-dir"] : undefined,
      fetch: ctx.fetch,
    });
    if (options["dry-run"] !== true && options["no-link"] !== true) {
      const orgId = await ctx.resolveOrgId().catch(() => undefined);
      await updateConfigFile(join(targetDir, PROJECT_CONFIG_FILENAME), {
        server: ctx.serverUrl,
        db: databaseId,
        ...(orgId ? { org: orgId } : {}),
      });
    }
    printJson(ctx.io, res);
  },
};

/* ----------------------------- Offline Docs & Skills ----------------------------- */

const docsCommand: CliCommand = {
  path: ["docs"],
  category: "Docs & Agent Skills (Offline)",
  summary: "List embedded guides offline, read one by slug, or dump all (--all)",
  description:
    "Reads Flamingo's complete documentation embedded inside the CLI package — no network or sign-in required. Run 'npx @semistrict/flamingo docs' to list guides, 'npx @semistrict/flamingo docs <slug>' to read one, 'npx @semistrict/flamingo docs --all [--section <name>]' to print every guide, or 'npx @semistrict/flamingo docs search <query>' to search.",
  positionals: [{ name: "slug", optional: true }],
  options: {
    all: { type: "boolean", description: "Print all embedded guides concatenated" },
    section: { type: "string", valueName: "name", description: "Filter --all to one section (e.g. 'Core Building Blocks')" },
    json: { type: "boolean", description: "Output as JSON" },
  },
  async run(ctx, { positionals: [slug], options }) {
    if (options.all === true) {
      const filter = typeof options.section === "string" ? options.section.trim().toLowerCase() : undefined;
      const docs = filter ? EMBEDDED_DOCS.filter((d) => d.section.toLowerCase().includes(filter)) : EMBEDDED_DOCS;
      if (docs.length === 0) {
        throw new FlamingoError("NOT_FOUND", `No guides matched section '${options.section}'.`);
      }
      if (options.json === true) {
        printJson(ctx.io, docs);
        return;
      }
      ctx.io.stdout(
        docs
          .map((d) => `<!-- flamingo-doc: ${d.slug} -->\n${d.markdown.trimEnd()}`)
          .join("\n\n---\n\n"),
      );
      return;
    }
    if (slug) {
      const doc = requireEmbeddedDoc(slug);
      if (options.json === true) printJson(ctx.io, doc);
      else ctx.io.stdout(doc.markdown.trimEnd());
      return;
    }
    if (options.json === true) {
      printJson(
        ctx.io,
        EMBEDDED_DOCS.map(({ slug: s, title, section, description }) => ({ slug: s, title, section, description })),
      );
      return;
    }
    ctx.io.stdout(formatDocsIndex());
  },
};

const docsSearchCommand: CliCommand = {
  path: ["docs", "search"],
  category: "Docs & Agent Skills (Offline)",
  summary: "Search across all embedded Flamingo guides (offline)",
  positionals: [{ name: "query" }],
  options: {
    limit: { type: "string", valueName: "number", description: "Maximum number of matches (default 15)" },
    json: { type: "boolean", description: "Output matches as JSON" },
  },
  async run(ctx, { positionals: [query], options }) {
    const limit = parsePositiveInt(options.limit, "limit") ?? 15;
    const hits = searchEmbeddedDocs(query!, limit);
    if (options.json === true) {
      printJson(ctx.io, { query: query!, hits });
      return;
    }
    if (hits.length === 0) {
      ctx.io.stderr(`No matches for '${query}'. Run 'npx @semistrict/flamingo docs' to list all guides.`);
      return 1;
    }
    const lines = hits.map((h) => {
      const loc = h.heading ? `${h.slug} (${h.heading}, L${h.line})` : `${h.slug} (L${h.line})`;
      return `${loc}\n  ${h.snippet}`;
    });
    ctx.io.stdout(lines.join("\n\n"));
  },
};

const skillCommand: CliCommand = {
  path: ["skill"],
  category: "Docs & Agent Skills (Offline)",
  summary: "Print or install an embedded Flamingo agent SKILL.md (offline)",
  description:
    "Outputs a self-contained SKILL.md directly from the CLI package so agents know everything they can do with Flamingo (hosted sites, outside APIs, Security Rules, realtime watch, assets, data model) without visiting the site or cloning source code.",
  positionals: [{ name: "name", optional: true }],
  options: {
    list: { type: "boolean", description: "List all embedded agent skills" },
    write: { type: "string", valueName: "file", description: "Write the skill Markdown directly to a local file" },
    json: { type: "boolean", description: "Output as JSON" },
  },
  async run(ctx, { positionals: [name], options }) {
    if (options.list === true) {
      if (options.json === true) {
        printJson(
          ctx.io,
          EMBEDDED_SKILLS.map(({ name: n, title, description }) => ({ name: n, title, description })),
        );
      } else {
        ctx.io.stdout(formatSkillsIndex());
      }
      return;
    }
    const skill = requireEmbeddedSkill(name ?? "flamingo");
    if (typeof options.write === "string") {
      await mkdir(dirname(options.write), { recursive: true });
      await writeFile(options.write, `${skill.markdown.trimEnd()}\n`, "utf8");
      ctx.io.stderr(`Wrote skill '${skill.name}' to ${options.write}.`);
      return;
    }
    if (options.json === true) {
      printJson(ctx.io, skill);
    } else {
      ctx.io.stdout(skill.markdown.trimEnd());
    }
  },
};

/* ----------------------------- Hosted Sites (flamingo:pages) ----------------------------- */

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
  description:
    SITE_AUTHORING_HINT + "\n\nWalks <dir>, skips unchanged files (unless --force), uploads binaries and >64 KiB text files as $assets concurrently, and applies atomic batches. Pass --watch to auto-republish on file edits.",
  positionals: [{ name: "dir" }],
  options: {
    spa: { type: "boolean", description: "Serve /index.html for unknown routes" },
    prune: { type: "boolean", description: "Delete pages whose files are gone" },
    "always-asset": { type: "boolean", description: "Store text files as assets too" },
    "cache-control": { type: "string", valueName: "value", description: 'Cache-Control (default "private, no-store")' },
    "hide-chrome": { type: "boolean", description: "Hide the Flamingo top bar on HTML pages (white-label mode)" },
    "dry-run": { type: "boolean", description: "Show what would be uploaded/pruned without writing" },
    force: { type: "boolean", description: "Re-upload all files even when unchanged" },
    "no-lint": { type: "boolean", description: "Override HTML lint/validation errors and push anyway" },
    ignore: { type: "string", valueName: "patterns", description: "Comma-separated extra file/dir names or *.ext patterns to skip" },
    watch: { type: "boolean", description: "Watch <dir> and automatically re-push when files change" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const databaseId = requireDatabaseId(ctx);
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
      dryRun: options["dry-run"] === true,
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
  positionals: [{ name: "dir" }],
  options: {
    clean: { type: "boolean", description: "Remove local files in <dir> that do not exist in flamingo:pages" },
    "dry-run": { type: "boolean", description: "List files that would be downloaded without writing" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const databaseId = requireDatabaseId(ctx);
    const result = await pullPagesDirectory(await ctx.connect(), databaseId, dir!, {
      clean: options.clean === true,
      dryRun: options["dry-run"] === true,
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
    const databaseId = requireDatabaseId(ctx);
    const connection = await ctx.connect();
    const [pages, url] = await Promise.all([listPages(connection, databaseId), siteUrl(ctx, databaseId)]);
    printJson(ctx.io, { databaseId, ...(url ? { siteUrl: url } : {}), pages });
  },
};

/* ----------------------------- Realtime Watch & Long-Polling ----------------------------- */

const watchCommand: CliCommand = {
  path: ["watch"],
  category: "Realtime Watch",
  summary: "Watch live changes (collections, collection groups, recursive subtrees, long-polling)",
  description: [
    "Subscribes to a Flamingo LiveQuery WebSocket stream — supporting exact collections, --collection-group, and --recursive subtrees (use '*' with --recursive for the entire database).",
    "Streams NDJSON frames by default, or pass --collect for one aggregated JSON object at exit.",
    "For agent long-polling, combine --timeout <duration> with --once (returns immediately when initial data exists or on the first live event) and pass --after-seq <lastSeq> on the next call for gapless catch-up.",
  ].join("\n\n"),
  positionals: [{ name: "target", optional: true }],
  options: {
    collection: { type: "string", valueName: "path", description: "Collection path or subtree prefix (same as positional <target>)" },
    recursive: { type: "boolean", short: "r", description: "Watch the entire nested subtree under <target> (or '*' for whole DB)" },
    "collection-group": { type: "boolean", description: "Watch all nested subcollections with this name" },
    where: { type: "string", valueName: "json", description: "Filter predicate (JSON, @<file>, or -)" },
    "order-by": { type: "string", valueName: "json", description: "Sort order array (JSON, @<file>, or -)" },
    limit: { type: "string", valueName: "number", description: "Max records in initial snapshot (default 50, max 100)" },
    "changes-only": { type: "boolean", description: "Skip the initial snapshot and only watch new live events" },
    "after-seq": { type: "string", valueName: "seq", description: "Resume gaplessly after sequence number (replays missed changes)" },
    events: { type: "string", valueName: "list", description: "Comma-separated transitions to match (create,update,delete,enter,leave)" },
    timeout: { type: "string", valueName: "duration", description: "Stop cleanly after duration (e.g. 500ms, 10s, 2m, or bare seconds)" },
    once: { type: "boolean", description: "Long-poll: return as soon as initial data or the first matching event arrives" },
    count: { type: "string", valueName: "number", description: "Stop after receiving N matching live events" },
    collect: { type: "boolean", description: "Emit one aggregated JSON summary at exit instead of streaming NDJSON lines" },
    "max-events-per-sec": { type: "string", valueName: "number", description: "Server burst rate cap (1..1000, default 250)" },
    session: { type: "string", valueName: "id", description: "Bind the subscription to an AgentSession ID" },
  },
  async run(ctx, { positionals: [posTarget], options }) {
    const databaseId = requireDatabaseId(ctx);
    const recursive = options.recursive === true;
    const collectionGroup = options["collection-group"] === true;
    const rawTarget = posTarget ?? (typeof options.collection === "string" ? options.collection : undefined);
    const collection = rawTarget ?? (recursive ? "*" : undefined);
    if (!collection) {
      throw new FlamingoError("INVALID_QUERY", "Specify a collection path (e.g. 'npx @semistrict/flamingo watch tasks') or pass --recursive.", {
        hint: "Examples: 'npx @semistrict/flamingo watch tasks --timeout 10s --once' or 'npx @semistrict/flamingo watch channels/dev --recursive'.",
      });
    }

    let where: QueryWhere | undefined;
    if (typeof options.where === "string") {
      const parsed = QueryWhereSchema.safeParse(await readJsonInput(options.where, "--where"));
      if (!parsed.success) {
        throw new FlamingoError("INVALID_QUERY", `Invalid --where:\n${z.prettifyError(parsed.error)}`);
      }
      where = parsed.data;
    }

    let orderBy: OrderByClause[] | undefined;
    if (typeof options["order-by"] === "string") {
      const parsed = z.array(OrderByClauseSchema).max(4).safeParse(await readJsonInput(options["order-by"], "--order-by"));
      if (!parsed.success) {
        throw new FlamingoError("INVALID_QUERY", `Invalid --order-by:\n${z.prettifyError(parsed.error)}`);
      }
      orderBy = parsed.data;
    }

    const limit = parsePositiveInt(options.limit, "limit");
    const afterSeq = parseNonNegInt(options["after-seq"], "after-seq");
    const count = parsePositiveInt(options.count, "count");
    const maxEventsPerSecond = parsePositiveInt(options["max-events-per-sec"], "max-events-per-sec");
    const timeoutMs = typeof options.timeout === "string" ? parseDurationMs(options.timeout) : undefined;
    const events = typeof options.events === "string" ? parseEventFilter(options.events) : undefined;
    const collect = options.collect === true;

    const orgId = await ctx.resolveOrgId();
    const token = await ctx.resolveToken();
    const { signal, dispose } = withProcessSignals(ctx.signal);

    const runWatch = (bearerToken: string) =>
      watchRecords({
        serverUrl: ctx.serverUrl,
        orgId,
        databaseId,
        token: bearerToken,
        thread: threadContext(ctx.io.env),
        sessionId: typeof options.session === "string" ? options.session : undefined,
        collection,
        collectionGroup,
        recursive,
        where,
        orderBy,
        limit,
        includeInitial: options["changes-only"] === true ? false : undefined,
        afterSeq,
        maxEventsPerSecond,
        events,
        timeoutMs,
        once: options.once === true,
        count,
        onFrame: collect ? undefined : (frame) => ctx.io.stdout(JSON.stringify(frame)),
        signal,
        webSocketFactory: ctx.webSocketFactory,
      });

    try {
      let result;
      try {
        result = await runWatch(token);
      } catch (err) {
        // If using stored OAuth credentials and the handshake failed with UNAUTHENTICATED, refresh once and retry.
        if (!ctx.token && err instanceof FlamingoError && err.code === "UNAUTHENTICATED") {
          const refreshed = await ctx.resolveToken({ refresh: true });
          result = await runWatch(refreshed);
        } else {
          throw err;
        }
      }
      if (collect) printJson(ctx.io, result);
    } finally {
      dispose();
    }
  },
};

/* ----------------------------- Assets (Local Files) ----------------------------- */

const assetsPutCommand: CliCommand = {
  path: ["assets", "put"],
  category: "Assets",
  summary: "Upload a local file (or - for stdin) as an asset (up to 5 GiB)",
  description:
    "Automatically chooses single-step upload (< 1 MiB) or a 2-phase upload intent (>= 1 MiB): one PUT to its upload URL, or, when the intent says so, the file in parts (4 at a time, each retried up to 3 times, the upload aborted if a part cannot be sent). A local file is read from disk part by part. Optionally attach the resulting { $asset } directly to a record field with --attach.",
  positionals: [{ name: "file" }],
  options: {
    filename: { type: "string", valueName: "name", description: "Override asset filename (default: file basename)" },
    "mime-type": { type: "string", valueName: "type", description: "Override MIME type (default: inferred from extension)" },
    attach: { type: "string", valueName: "docPath", description: "Attach { $asset } to this record path after upload" },
    field: { type: "string", valueName: "name", description: "Field name for --attach (default 'asset')" },
    "if-version": { type: "string", valueName: "number", description: "Optimistic concurrency version for --attach" },
  },
  async run(ctx, { positionals: [file], options }) {
    const databaseId = requireDatabaseId(ctx);
    const result = await putLocalAsset(await ctx.connect(), databaseId, {
      file: file!,
      filename: typeof options.filename === "string" ? options.filename : undefined,
      mimeType: typeof options["mime-type"] === "string" ? options["mime-type"] : undefined,
      attachPath: typeof options.attach === "string" ? options.attach : undefined,
      field: typeof options.field === "string" ? options.field : undefined,
      ifVersion: parsePositiveInt(options["if-version"], "if-version"),
      fetch: ctx.fetch,
    });
    printJson(ctx.io, result);
  },
};

const assetsDownloadCommand: CliCommand = {
  path: ["assets", "download"],
  category: "Assets",
  summary: "Download a record's $asset field to a local file (or - for stdout)",
  positionals: [{ name: "path" }, { name: "out", optional: true }],
  options: {
    field: { type: "string", valueName: "name", description: "Field path containing the $asset (default 'asset')" },
  },
  async run(ctx, { positionals: [docPath, outFile], options }) {
    const databaseId = requireDatabaseId(ctx);
    const { result, bytes } = await downloadRecordAsset(await ctx.connect(), databaseId, {
      docPath: docPath!,
      field: typeof options.field === "string" ? options.field : undefined,
      outFile,
      fetch: ctx.fetch,
    });
    if (result.outFile === "-") {
      if (ctx.io.stdoutBytes) ctx.io.stdoutBytes(bytes);
      else process.stdout.write(bytes);
      return;
    }
    printJson(ctx.io, result);
  },
};

const assetsEditCommand: CliCommand = {
  path: ["assets", "edit"],
  category: "Assets",
  summary: "Atomically apply exact find/replace edits to a record's text $asset field",
  positionals: [{ name: "path", optional: true }],
  options: {
    path: { type: "string", valueName: "docPath", description: "Document path containing the $asset field" },
    field: { type: "string", valueName: "name", description: "Field name containing the $asset (default 'asset')" },
    edits: { type: "string", valueName: "json", description: "JSON array of { target, replacement, replaceAll? } (@<file> or -)" },
    "if-version": { type: "string", valueName: "number", description: "Optimistic concurrency version" },
    "ignore-html-errors": { type: "boolean", description: "Override HTML lint/validation errors when editing an HTML page" },
    input: { type: "string", valueName: "json", description: "The whole input as JSON (@<file>, or - for stdin)" },
  },
  async run(ctx, { positionals: [posPath], options }) {
    const input: Record<string, unknown> = { action: "edit" };
    if (typeof options.input === "string") {
      Object.assign(input, await readJsonObject(options.input, "--input"));
      input.action = "edit";
    }
    const path = posPath ?? (typeof options.path === "string" ? options.path : undefined);
    if (path) input.path = path;
    if (typeof options.field === "string") input.field = options.field;
    if (typeof options.edits === "string") {
      const parsed = z.array(AssetTextEditSchema).min(1).max(100).safeParse(await readJsonInput(options.edits, "--edits"));
      if (!parsed.success) {
        throw new FlamingoError("INVALID_QUERY", `Invalid --edits:\n${z.prettifyError(parsed.error)}`);
      }
      input.edits = parsed.data;
    }
    const ifVersion = parsePositiveInt(options["if-version"], "if-version");
    if (ifVersion !== undefined) input.ifVersion = ifVersion;
    if (options["ignore-html-errors"] === true) input.ignoreHtmlErrors = true;
    if (input.databaseId === undefined) input.databaseId = requireDatabaseId(ctx);
    const res = await (await ctx.connect()).call("assets_write", input as never);
    printJson(ctx.io, res);
  },
};

/* ----------------------------- Records (Ergonomic CRUD & Bulk File I/O) ----------------------------- */

const recordsGetCommand: CliCommand = {
  path: ["records", "get"],
  category: "Records",
  summary: "Fetch a single record by document path",
  positionals: [{ name: "path" }],
  async run(ctx, { positionals: [docPath] }) {
    const record = await fetchSingleRecord(await ctx.connect(), requireDatabaseId(ctx), docPath!);
    printJson(ctx.io, record);
  },
};

const recordsCreateCommand: CliCommand = {
  path: ["records", "create"],
  category: "Records",
  summary: "Create one record from inline JSON, @file, or - (stdin)",
  positionals: [{ name: "collection" }, { name: "data", optional: true }],
  options: {
    id: { type: "string", valueName: "id", description: "Optional document ID" },
    data: { type: "string", valueName: "json", description: "Record JSON object, @<file>, or - for stdin" },
    "idempotency-key": { type: "string", valueName: "key", description: "Idempotency key for safe retries" },
  },
  async run(ctx, { positionals: [collection, posData], options }) {
    const rawData = posData ?? (typeof options.data === "string" ? options.data : undefined);
    if (!rawData) {
      throw new FlamingoError("INVALID_QUERY", "Provide record JSON as the second argument or via --data.");
    }
    const cleanCollection = parseCollectionPath(collection!).collectionPath;
    const data = await readJsonObject(rawData, "record data");
    const res = await (await ctx.connect()).call("records_mutate", {
      databaseId: requireDatabaseId(ctx),
      ...(typeof options["idempotency-key"] === "string" ? { idempotencyKey: options["idempotency-key"] } : {}),
      operations: [
        {
          op: "create",
          collection: cleanCollection,
          ...(typeof options.id === "string" ? { id: options.id } : {}),
          data,
        },
      ],
    });
    printJson(ctx.io, res.results[0] ?? res);
  },
};

const recordsUpdateCommand: CliCommand = {
  path: ["records", "update"],
  category: "Records",
  summary: "Update one record from inline JSON, @file, or - (stdin)",
  positionals: [{ name: "path" }, { name: "data", optional: true }],
  options: {
    data: { type: "string", valueName: "json", description: "Patch JSON object, @<file>, or - for stdin" },
    "if-version": { type: "string", valueName: "number", description: "Require current version (optimistic compare-and-swap)" },
    "idempotency-key": { type: "string", valueName: "key", description: "Idempotency key for safe retries" },
  },
  async run(ctx, { positionals: [docPath, posData], options }) {
    const rawData = posData ?? (typeof options.data === "string" ? options.data : undefined);
    if (!rawData) {
      throw new FlamingoError("INVALID_QUERY", "Provide patch JSON as the second argument or via --data.");
    }
    const { documentPath } = parseDocumentPath(docPath!);
    const data = await readJsonObject(rawData, "patch data");
    const ifVersion = parsePositiveInt(options["if-version"], "if-version");
    const res = await (await ctx.connect()).call("records_mutate", {
      databaseId: requireDatabaseId(ctx),
      ...(typeof options["idempotency-key"] === "string" ? { idempotencyKey: options["idempotency-key"] } : {}),
      operations: [{ op: "update", path: documentPath, ...(ifVersion !== undefined ? { ifVersion } : {}), data }],
    });
    printJson(ctx.io, res.results[0] ?? res);
  },
};

const recordsDeleteCommand: CliCommand = {
  path: ["records", "delete"],
  category: "Records",
  summary: "Delete one record by document path",
  positionals: [{ name: "path" }],
  options: {
    "if-version": { type: "string", valueName: "number", description: "Require current version before deleting" },
    "idempotency-key": { type: "string", valueName: "key", description: "Idempotency key for safe retries" },
  },
  async run(ctx, { positionals: [docPath], options }) {
    const { documentPath } = parseDocumentPath(docPath!);
    const ifVersion = parsePositiveInt(options["if-version"], "if-version");
    const res = await (await ctx.connect()).call("records_mutate", {
      databaseId: requireDatabaseId(ctx),
      ...(typeof options["idempotency-key"] === "string" ? { idempotencyKey: options["idempotency-key"] } : {}),
      operations: [{ op: "delete", path: documentPath, ...(ifVersion !== undefined ? { ifVersion } : {}) }],
    });
    printJson(ctx.io, res.results[0] ?? res);
  },
};

const recordsExportCommand: CliCommand = {
  path: ["records", "export"],
  category: "Records",
  summary: "Export records (database, subtree, or collection) to NDJSON or JSON",
  positionals: [{ name: "out", optional: true }],
  options: {
    collection: { type: "string", valueName: "path", description: "Export one collection (or collection group)" },
    "collection-group": { type: "boolean", description: "Treat --collection as a collection group name" },
    tree: { type: "string", valueName: "prefix", description: "Export recursively under this prefix (default '*' for whole DB)" },
    format: { type: "string", valueName: "ndjson|json", description: "Output format: ndjson (default) or json" },
    "include-system": { type: "boolean", description: "Include reserved flamingo:* collections (e.g. flamingo:pages)" },
  },
  async run(ctx, { positionals: [outFile], options }) {
    const formatRaw = typeof options.format === "string" ? options.format.toLowerCase() : "ndjson";
    if (formatRaw !== "ndjson" && formatRaw !== "json") {
      throw new FlamingoError("INVALID_QUERY", "--format must be 'ndjson' or 'json'.");
    }
    const records = await exportRecords(await ctx.connect(), requireDatabaseId(ctx), {
      collection: typeof options.collection === "string" ? options.collection : undefined,
      collectionGroup: options["collection-group"] === true,
      tree: typeof options.tree === "string" ? options.tree : undefined,
      includeSystem: options["include-system"] === true,
    });
    const content = await writeExportFile(records, outFile, formatRaw);
    if (!outFile || outFile === "-") {
      if (content) ctx.io.stdout(content.trimEnd());
    } else {
      printJson(ctx.io, { exported: records.length, outFile, format: formatRaw });
    }
  },
};

const recordsImportCommand: CliCommand = {
  path: ["records", "import"],
  category: "Records",
  summary: "Import records from CSV, NDJSON, JSON array, or seed.json (or - for stdin)",
  positionals: [{ name: "file" }],
  options: {
    format: { type: "string", valueName: "csv|json|ndjson", description: "Detect CSV by .csv extension, or specify csv for stdin" },
    collection: { type: "string", description: "Target collection for CSV rows" },
    "id-column": { type: "string", description: "CSV column containing unique document keys (required for upsert)" },
    "all-text": { type: "boolean", description: "Keep CSV cells as strings, including empty cells" },
    mode: { type: "string", valueName: "create|upsert", description: "Write mode: create (default) or upsert existing paths" },
    checkpoint: { type: "boolean", description: "Capture a PITR checkpoint before importing" },
    "dry-run": { type: "boolean", description: "Validate and count operations without writing" },
  },
  async run(ctx, { positionals: [file], options }) {
    const modeRaw = typeof options.mode === "string" ? options.mode.toLowerCase() : "create";
    if (modeRaw !== "create" && modeRaw !== "upsert") {
      throw new FlamingoError("INVALID_QUERY", "--mode must be 'create' or 'upsert'.");
    }
    const source = file === "-" ? await text(process.stdin) : await readFile(file!, "utf8");
    const format = options.format ?? (file?.toLowerCase().endsWith(".csv") ? "csv" : "json");
    if (format !== "csv" && format !== "json" && format !== "ndjson") {
      throw new FlamingoError("INVALID_QUERY", "Expected --format csv, json or ndjson.");
    }
    if (format !== "csv" && (options.collection || options["id-column"] || options["all-text"])) {
      throw new FlamingoError("INVALID_QUERY", "CSV options require a .csv file or --format csv.");
    }
    if (format === "csv" && !options.collection) {
      throw new FlamingoError("INVALID_QUERY", "CSV import requires --collection.");
    }
    if (format === "csv" && modeRaw === "upsert" && !options["id-column"]) {
      throw new FlamingoError("INVALID_QUERY", "CSV upsert requires --id-column.");
    }
    const csv = format === "csv" ? parseCsvImport(source, String(options.collection), {
      ...(typeof options["id-column"] === "string" ? { idColumn: options["id-column"] } : {}),
      allText: options["all-text"] === true,
    }) : undefined;
    const entries = csv?.records ?? parseImportPayload(source);
    // Counting creates is entirely local. Upsert previews need to read the destination.
    const dryRun = options["dry-run"] === true;
    const result = dryRun && modeRaw === "create"
      ? { total: entries.length, created: entries.length, updated: 0, batches: Math.ceil(entries.length / MAX_BATCH_OPS), dryRun }
      : await importRecords(await ctx.connect(), requireDatabaseId(ctx), entries, {
          mode: modeRaw,
          checkpoint: options.checkpoint === true,
          dryRun,
        });
    printJson(ctx.io, csv && result.dryRun ? { ...result, columns: csv.columns, preview: entries.slice(0, 3) } : result);
  },
};

/* ----------------------------- Security Rules & Indexes ----------------------------- */

const rulesPullCommand: CliCommand = {
  path: ["rules", "pull"],
  category: "Security Rules & Indexes",
  summary: "Write the active rules and indexes to local files",
  options: { out: RULES_OPTION, indexes: INDEXES_OPTION },
  async run(ctx, { options }) {
    const paths = {
      rules: typeof options.out === "string" ? options.out : "flamingo.rules",
      indexes: typeof options.indexes === "string" ? options.indexes : "flamingo.indexes.json",
    };
    const { version } = await pullRules(await ctx.connect(), requireDatabaseId(ctx), paths);
    ctx.io.stderr(`Wrote rules (v${version}) to ${paths.rules} and indexes to ${paths.indexes}.`);
  },
};

const rulesPushCommand: CliCommand = {
  path: ["rules", "push"],
  category: "Security Rules & Indexes",
  summary: "Validate and apply local rules (and indexes)",
  description:
    "<rules> is Security Rules source, or its JSON AST when the file ends in .json. Without --indexes the database keeps its current indexes.",
  positionals: [{ name: "rules" }],
  options: {
    indexes: INDEXES_OPTION,
    checkpoint: { type: "boolean", description: "Take a checkpoint before applying" },
    "dry-run": { type: "boolean", description: "Only validate (rules plan)" },
  },
  async run(ctx, { positionals: [rules], options }) {
    const result = await pushRules(await ctx.connect(), requireDatabaseId(ctx), {
      rules: rules!,
      ...(typeof options.indexes === "string" ? { indexes: options.indexes } : {}),
      checkpoint: options.checkpoint === true,
      dryRun: options["dry-run"] === true,
    });
    if (!result.plan.valid) {
      ctx.io.stderr(JSON.stringify(result.plan, null, 2));
      return 1;
    }
    printJson(ctx.io, result);
  },
};

const rulesFmtCommand: CliCommand = {
  path: ["rules", "fmt"],
  category: "Security Rules & Indexes",
  summary: "Print a rules file in canonical form, or as JSON AST with --ast (offline)",
  positionals: [{ name: "rules" }],
  options: {
    ast: { type: "boolean", description: "Output the parsed JSON AST instead of canonical source" },
  },
  async run(ctx, { positionals: [path], options }) {
    const rules = await readRulesFile(path!);
    const parsed = typeof rules === "string" ? parseRules(rules) : rules;
    if (options.ast === true) {
      printJson(ctx.io, parsed);
      return;
    }
    ctx.io.stdout(printRules(parsed).trimEnd());
  },
};

/* ----------------------------- Organization Themes ----------------------------- */

const orgThemePushCommand: CliCommand = {
  path: ["org", "theme", "push"],
  category: "Orgs, Databases & Sessions",
  summary: "Validate and push an organization theme directory (theme.jsonc, theme.css, guidelines.md)",
  description: [
    "Reads an organization theme from <dir> (default '.') containing theme.jsonc or theme.json,",
    "optional theme.css (mapped to customCss), and optional guidelines.md (mapped to guidelines),",
    "and applies it with org_manage({ action: 'set_theme' }).",
    "Theme configs may reference design-system token stylesheets via stylesheets: [\"/npm/<pkg>@<ver>/<file>.css\"].",
    "Pass --dry-run to validate offline without writing, or --reset to restore Flamingo's default theme.",
  ].join("\n\n"),
  positionals: [{ name: "dir", optional: true }],
  options: {
    "dry-run": { type: "boolean", description: "Validate the theme directory offline without applying it" },
    reset: { type: "boolean", description: "Reset the organization theme back to Flamingo defaults" },
  },
  async run(ctx, { positionals: [dir], options }) {
    if (options.reset === true) {
      if (options["dry-run"] === true) {
        printJson(ctx.io, { dryRun: true, theme: null });
        return;
      }
      const res = await (await ctx.connect()).call("org_manage", { action: "set_theme", theme: null });
      printJson(ctx.io, res);
      return;
    }
    const cwd = ctx.io.cwd ?? process.cwd();
    const target = dir ? resolve(cwd, dir) : cwd;
    const loaded = await loadOrgThemeDir(target);
    if (options["dry-run"] === true) {
      printJson(ctx.io, { dryRun: true, files: loaded.files, theme: loaded.theme });
      return;
    }
    const res = await (await ctx.connect()).call("org_manage", { action: "set_theme", theme: loaded.theme });
    printJson(ctx.io, res);
  },
};

const orgThemePullCommand: CliCommand = {
  path: ["org", "theme", "pull"],
  category: "Orgs, Databases & Sessions",
  summary: "Write the organization's active theme to a local directory (theme.json, theme.css, guidelines.md)",
  positionals: [{ name: "dir", optional: true }],
  async run(ctx, { positionals: [dir] }) {
    const cwd = ctx.io.cwd ?? process.cwd();
    const target = dir ? resolve(cwd, dir) : cwd;
    const resolved = (await (await ctx.connect()).call("org_inspect", { section: "theme" })) as ResolvedOrgTheme;
    const written = await writeOrgThemeDir(target, resolved);
    printJson(ctx.io, written);
  },
};

/* ----------------------------- Extensions (Local Pack & Push) ----------------------------- */

async function collectExtensionDirEntries(dir: string): Promise<{
  id: string;
  version: string;
  entries: TarEntry[];
}> {
  const absDir = resolve(dir);
  const manifestPath = join(absDir, "manifest.json");
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (err) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Could not read valid JSON from '${manifestPath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const parsed = ExtensionManifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid manifest.json: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  const manifest = parsed.data;
  const entries: TarEntry[] = [
    { path: "manifest.json", bytes: new Uint8Array(await readFile(manifestPath)) },
  ];

  const rulesFile = manifest.rulesFile ?? "rules.flg";
  try {
    entries.push({ path: rulesFile, bytes: new Uint8Array(await readFile(join(absDir, rulesFile))) });
  } catch {
    if (manifest.rulesFile) {
      throw new FlamingoError("NOT_FOUND", `Declared rulesFile '${rulesFile}' not found in '${absDir}'.`);
    }
  }

  const guideFile = manifest.agentGuideFile ?? "agent-guide.md";
  try {
    entries.push({ path: guideFile, bytes: new Uint8Array(await readFile(join(absDir, guideFile))) });
  } catch {
    if (manifest.agentGuideFile) {
      throw new FlamingoError("NOT_FOUND", `Declared agentGuideFile '${guideFile}' not found in '${absDir}'.`);
    }
  }

  const distDir = join(absDir, "dist");
  const walk = async (cur: string, relPrefix: string): Promise<void> => {
    const items = await readdir(cur, { withFileTypes: true });
    for (const item of items) {
      if (item.name.startsWith(".")) continue;
      const full = join(cur, item.name);
      const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        await walk(full, rel);
      } else if (item.isFile()) {
        entries.push({ path: `dist/${rel}`, bytes: new Uint8Array(await readFile(full)) });
      }
    }
  };
  try {
    await walk(distDir, "");
  } catch {
    throw new FlamingoError(
      "NOT_FOUND",
      `Missing 'dist/' directory inside '${absDir}'. Build your extension before packing.`,
    );
  }
  return { id: manifest.id, version: manifest.version, entries };
}

const extensionsInitCommand: CliCommand = {
  path: ["extensions", "init"],
  category: "Hosted Sites (flamingo:pages)",
  summary: "Scaffold a new standalone Flamingo site extension directory (manifest.json, rules.flg, dist/)",
  positionals: [{ name: "dir" }],
  options: {
    id: { type: "string", valueName: "id", description: "Extension ID (lowercase slug, e.g. 'notes')" },
    name: { type: "string", valueName: "name", description: "Human-readable display name" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const absDir = resolve(ctx.cwd, dir!);
    const rawId =
      (typeof options.id === "string" && options.id.trim()) ||
      basename(absDir)
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^[^a-z]+/, "")
        .slice(0, 32) ||
      "my-extension";
    const extId = rawId;
    const extName =
      (typeof options.name === "string" && options.name.trim()) ||
      extId
        .split(/[-_]+/)
        .filter(Boolean)
        .map((w) => w[0]!.toUpperCase() + w.slice(1))
        .join(" ");

    const manifest = {
      id: extId,
      name: extName,
      version: "0.1.0",
      description: `${extName} site extension for Flamingo hosted sites.`,
      surfaces: {
        topbar: { label: extName, icon: "puzzle", badge: true },
        sidebar: { entry: "sidebar.html", width: 340, pushOnDesktop: true, eager: false },
      },
      permissions: ["db:namespace", "viewer:identity", "page:scroll"],
      rulesFile: "rules.flg",
      agentGuideFile: "agent-guide.md",
    };

    const rules = `// Security Rules for ${extName} (\`ext:${extId}\`).
// Every top-level match block must be scoped to \`/ext:${extId}/...\`.

function isOrgMember() {
  return request.auth != null && request.auth.token.flamingo.org_member == true;
}

function isAuthorizedWriter() {
  return isOrgMember() && (
    request.auth.token.flamingo.extension == "${extId}"
    || (request.auth.token.flamingo.actor_agent != null && request.auth.token.flamingo.actor_agent.named == true)
  );
}

match /ext:${extId}/{itemId} {
  allow read: if isOrgMember();
  allow create: if isAuthorizedWriter()
    && request.resource.data.author is map
    && request.resource.data.author.id == request.auth.uid;
  allow update, delete: if isAuthorizedWriter()
    && resource.flamingo.owner_id == request.auth.uid;
}
`;

    const guide = `# ${extName} Extension (\`ext:${extId}\`)

## Collection
- \`ext:${extId}/{itemId}\` — stores items with server-stamped \`author: { "$actor": "caller" }\`.

## Agent Usage
- Query or watch \`ext:${extId}\` with \`records_query\` / \`records_watch\`.
- Pass a display name (\`--agent "<Name>"\` or MCP \`clientInfo.name\`) and set \`"author": { "$actor": "caller" }\` when creating records.
`;

    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${extName}</title>
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; height: 100%; background: var(--card, #11131a); color: var(--foreground, #f4f4f6);
    font-family: var(--font-sans, system-ui, sans-serif); font-size: 13px;
  }
  .wrap { display: flex; flex-direction: column; height: 100%; padding: 14px; gap: 10px; }
  .head { display: flex; align-items: center; justify-content: space-between; font-weight: 600; }
  form { display: flex; gap: 6px; }
  input {
    flex: 1; padding: 6px 8px; border-radius: min(var(--radius, 8px), 8px);
    border: 1px solid var(--input, #2e3240); background: var(--background, #0c0e14); color: inherit;
  }
  button {
    padding: 6px 10px; border-radius: min(var(--radius, 8px), 8px); border: 0; cursor: pointer;
    background: var(--primary, #ec4899); color: var(--primary-foreground, #fff); font-weight: 600;
  }
  ul { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 6px; overflow-y: auto; }
  li { padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border, #262936); background: var(--background, #0c0e14); }
</style>
</head>
<body>
<div class="wrap">
  <div class="head"><span>${extName}</span><button id="close" type="button">✕</button></div>
  <form id="form"><input id="text" placeholder="Add an item…" required /><button type="submit">Add</button></form>
  <ul id="list"></ul>
</div>
<script type="module" src="./sidebar.js"></script>
</body>
</html>
`;

    const js = `import { connectExtensionHost } from "/__flamingo/extension-sdk.js";

const ext = await connectExtensionHost();
const info = await ext.info();
const db = ext.database();
const ui = ext.ui();
const items = new Map();

const listEl = document.getElementById("list");
const form = document.getElementById("form");
const input = document.getElementById("text");
document.getElementById("close").addEventListener("click", () => void ui.closeSidebar());

function render() {
  void ui.setBadge(items.size);
  listEl.replaceChildren(...[...items.values()].map((rec) => {
    const li = document.createElement("li");
    li.textContent = String(rec.data.text || "");
    return li;
  }));
}

form.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  const created = await db.create(info.namespace, { text, author: { $actor: "caller" } });
  items.set(created.id, created);
  render();
});

await ext.subscribe(
  { op: "subscribe", subId: "main", collection: info.namespace, limit: 100, includeInitial: true },
  (frame) => {
    if (frame.op === "snapshot") {
      items.clear();
      for (const r of frame.records) items.set(r.id, r);
      render();
    } else if (frame.op === "event") {
      if (frame.event === "delete" || frame.event === "leave") items.delete(frame.record.id);
      else items.set(frame.record.id, frame.record);
      render();
    }
  },
);
`;

    await mkdir(join(absDir, "dist"), { recursive: true });
    await Promise.all([
      writeFile(join(absDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
      writeFile(join(absDir, "rules.flg"), rules, "utf8"),
      writeFile(join(absDir, "agent-guide.md"), guide, "utf8"),
      writeFile(join(absDir, "dist", "sidebar.html"), html, "utf8"),
      writeFile(join(absDir, "dist", "sidebar.js"), js, "utf8"),
    ]);

    printJson(ctx.io, {
      dir: absDir,
      id: extId,
      name: extName,
      files: ["manifest.json", "rules.flg", "agent-guide.md", "dist/sidebar.html", "dist/sidebar.js"],
      next: `npx @semistrict/flamingo extensions push ${dir} --db <databaseId>`,
    });
  },
};

const extensionsPackCommand: CliCommand = {
  path: ["extensions", "pack"],
  category: "Hosted Sites (flamingo:pages)",
  summary: "Pack an extension directory (manifest.json + dist/) into a deployable .tar.gz artifact",
  positionals: [{ name: "dir" }],
  options: {
    out: { type: "string", valueName: "file", description: "Output .tar.gz file path" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const { id, version, entries } = await collectExtensionDirEntries(resolve(ctx.cwd, dir!));
    const tarball = await packTarGz(entries);
    const sha256 = await sha256Hex(tarball);
    const outPath =
      typeof options.out === "string"
        ? resolve(ctx.cwd, options.out)
        : resolve(ctx.cwd, dir!, `flamingo-ext-${id}-v${version}.tar.gz`);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, tarball);
    printJson(ctx.io, { id, version, artifact: outPath, bytes: tarball.byteLength, sha256 });
  },
};

const extensionsPushCommand: CliCommand = {
  path: ["extensions", "push"],
  category: "Hosted Sites (flamingo:pages)",
  summary: "Pack & upload a local extension directory or .tar.gz tarball to a database (or --org-wide)",
  positionals: [{ name: "path" }],
  options: {
    "org-wide": {
      type: "boolean",
      description: "Install across every database in the organization (requires org admin)",
    },
    watch: {
      type: "boolean",
      description: "Watch an extension directory and re-pack & push automatically on save",
    },
  },
  async run(ctx, { positionals: [targetPath], options }) {
    const absPath = resolve(ctx.cwd, targetPath!);
    const st = await stat(absPath);
    const orgWide = options["org-wide"] === true;
    const watchMode = options.watch === true;
    if (watchMode && !st.isDirectory()) {
      throw new FlamingoError("INVALID_QUERY", "--watch requires an extension directory, not a tarball file.");
    }
    const databaseId = orgWide ? undefined : requireDatabaseId(ctx);
    const orgId = await ctx.resolveOrgId();
    const endpoint = orgWide
      ? new URL(`/v1/orgs/${encodeURIComponent(orgId)}/extensions`, ctx.serverUrl)
      : new URL(
          `/v1/orgs/${encodeURIComponent(orgId)}/dbs/${encodeURIComponent(databaseId!)}/extensions`,
          ctx.serverUrl,
        );
    const fetchImpl = ctx.fetch ?? globalThis.fetch;

    const pushOnce = async (): Promise<unknown> => {
      let tarball: Uint8Array;
      if (st.isDirectory()) {
        const { entries } = await collectExtensionDirEntries(absPath);
        tarball = await packTarGz(entries);
      } else {
        tarball = new Uint8Array(await readFile(absPath));
      }
      const sha256 = await sha256Hex(tarball);
      const upload = async (bearer: string) =>
        fetchImpl(endpoint.toString(), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${bearer}`,
            "Content-Type": "application/gzip",
            "X-Flamingo-Extension-Sha256": sha256,
          },
          body: tarball as unknown as BodyInit,
        });

      let token = await ctx.resolveToken();
      let res = await upload(token);
      if (res.status === 401 && !ctx.token) {
        token = await ctx.resolveToken({ refresh: true });
        res = await upload(token);
      }
      const textBody = await res.text();
      let payload: unknown;
      try {
        payload = JSON.parse(textBody);
      } catch {
        payload = { raw: textBody };
      }
      if (!res.ok) {
        const errObj = (payload as { error?: { code?: string; message?: string; hint?: string } })?.error;
        throw new FlamingoError(
          (errObj?.code as "INVALID_QUERY") || "INTERNAL_ERROR",
          errObj?.message || `Extension upload failed (HTTP ${res.status}).`,
          { hint: errObj?.hint },
        );
      }
      return payload;
    };

    const first = await pushOnce();
    printJson(ctx.io, first);
    if (!watchMode) return;

    ctx.io.stderr(`Watching ${absPath} for changes (Ctrl+C to stop)…\n`);
    const signals = withProcessSignals(ctx.signal);
    try {
      await new Promise<void>((resolvePromise) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let running = false;
        let rerun = false;
        const trigger = () => {
          if (timer) clearTimeout(timer);
          timer = setTimeout(async () => {
            if (running) {
              rerun = true;
              return;
            }
            running = true;
            try {
              const updated = await pushOnce();
              printJson(ctx.io, updated);
            } catch (err) {
              ctx.io.stderr(`Push error: ${err instanceof Error ? err.message : String(err)}\n`);
            } finally {
              running = false;
              if (rerun) {
                rerun = false;
                trigger();
              }
            }
          }, 250);
        };
        const watcher = fsWatch(absPath, { recursive: true }, (_ev, filename) => {
          if (filename && (filename.includes("node_modules") || filename.includes("dist-artifact"))) return;
          trigger();
        });
        const stop = () => {
          if (timer) clearTimeout(timer);
          watcher.close();
          resolvePromise();
        };
        if (signals.signal.aborted) stop();
        else signals.signal.addEventListener("abort", stop, { once: true });
      });
    } finally {
      signals.dispose();
    }
  },
};

/* ----------------------------- Database Logs ----------------------------- */

/** One log entry as a terminal line: time, level, source, message, code, route and actor. */
export function formatLogEntry(entry: LogEntry): string {
  const who = entry.actor?.agentName ?? entry.actor?.name ?? entry.actor?.id;
  return [
    entry.ts,
    entry.level.toUpperCase().padEnd(5),
    entry.source.padEnd(7),
    entry.message,
    entry.code ? `[${entry.code}]` : "",
    entry.route ? `@${entry.route}` : "",
    who ? `(${who})` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function parseLogFilter(options: CliArgs["options"]): { minLevel?: LogLevel; sources?: LogSource[] } {
  const filter: { minLevel?: LogLevel; sources?: LogSource[] } = {};
  if (typeof options.level === "string") {
    const level = LogLevelSchema.safeParse(options.level);
    if (!level.success) throw new FlamingoError("INVALID_QUERY", `--level must be one of ${LOG_LEVELS.join(", ")}.`);
    filter.minLevel = level.data;
  }
  if (typeof options.source === "string") {
    const sources = z.array(LogSourceSchema).min(1).safeParse(options.source.split(",").map((s) => s.trim()).filter(Boolean));
    if (!sources.success) throw new FlamingoError("INVALID_QUERY", `--source takes a comma-separated list of ${LOG_SOURCES.join(", ")}.`);
    filter.sources = sources.data;
  }
  return filter;
}

/** Resolves when `signal` aborts (never rejects). */
function aborted(signal: AbortSignal): Promise<void> {
  return signal.aborted ? Promise.resolve() : new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

const logsCommand: CliCommand = {
  path: ["logs"],
  category: "Logs & Errors",
  summary: "Query or follow (-f) a database's log (page console, failed requests, outside API failures)",
  description: [
    "Reads a database's log: hosted pages' console output and uncaught errors ('page'), failed calls ('request'), and outside API failures ('api').",
    "By default prints recent entries (filter with --level, --source, --search, --since, --before-seq; pass --json for raw JSON response).",
    "Pass --follow (-f) to stream new entries as they arrive until interrupted (or --timeout); pass --after-seq to resume without gaps.",
  ].join("\n\n"),
  options: {
    follow: { type: "boolean", short: "f", description: "Follow new log entries as they arrive (long-poll loop)" },
    lines: { type: "string", short: "n", valueName: "number", description: "Recent entries to fetch (default 50, or 20 with --follow; 0 for none; max 200)" },
    level: { type: "string", valueName: "level", description: "Only this level and above (debug, info, warn, error)" },
    source: { type: "string", valueName: "list", description: "Comma-separated sources (page, request, api)" },
    search: { type: "string", valueName: "text", description: "Filter by message substring (case-insensitive; query mode)" },
    since: { type: "string", valueName: "iso", description: "Only entries at or after this ISO timestamp (query mode)" },
    "before-seq": { type: "string", valueName: "seq", description: "Page backwards before this sequence number (query mode)" },
    "after-seq": { type: "string", valueName: "seq", description: "Start following after this sequence number (--follow)" },
    timeout: { type: "string", valueName: "duration", description: "Stop following after duration (e.g. 30s, 5m)" },
    json: { type: "boolean", description: "Print JSON (response object in query mode, NDJSON lines with --follow)" },
  },
  async run(ctx, { options }) {
    const databaseId = requireDatabaseId(ctx);
    const filter = parseLogFilter(options);
    const follow = options.follow === true;
    const defaultLines = follow ? 20 : 50;
    const lines = Math.min(parseNonNegInt(options.lines, "lines") ?? defaultLines, 200);
    const printLine = (entry: LogEntry) => ctx.io.stdout(options.json === true ? JSON.stringify(entry) : formatLogEntry(entry));

    const connection = await ctx.connect();

    if (!follow) {
      const beforeSeq = parsePositiveInt(options["before-seq"], "before-seq");
      const res = (await connection.call("logs_read", {
        databaseId,
        mode: "query",
        ...filter,
        ...(typeof options.search === "string" ? { search: options.search } : {}),
        ...(typeof options.since === "string" ? { since: options.since } : {}),
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        limit: Math.max(lines, 1),
      })) as LogsQueryResponse;
      if (options.json === true) {
        printJson(ctx.io, res);
      } else if (lines > 0) {
        for (const entry of [...res.entries].reverse()) ctx.io.stdout(formatLogEntry(entry));
      }
      return;
    }

    const timeoutMs = typeof options.timeout === "string" ? parseDurationMs(options.timeout) : undefined;
    let afterSeq = parseNonNegInt(options["after-seq"], "after-seq");
    if (afterSeq === undefined) {
      const recent = (await connection.call("logs_read", {
        databaseId,
        mode: "query",
        ...filter,
        limit: Math.max(lines, 1),
      })) as LogsQueryResponse;
      if (lines > 0) for (const entry of [...recent.entries].reverse()) printLine(entry);
      afterSeq = recent.lastSeq;
    }

    const { signal, dispose } = withProcessSignals(ctx.signal);
    const deadline = timeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + timeoutMs;
    const stopped = aborted(signal);
    try {
      while (!signal.aborted && Date.now() < deadline) {
        const next = (await Promise.race([
          connection.call("logs_read", {
            databaseId,
            mode: "watch",
            ...filter,
            afterSeq,
            timeoutMs: Math.min(25_000, Math.max(0, deadline - Date.now())),
          }),
          stopped,
        ])) as LogsWatchResponse | undefined;
        if (!next) break;
        for (const entry of next.entries) printLine(entry);
        afterSeq = next.lastSeq;
      }
    } finally {
      dispose();
    }
  },
};

export const WORKFLOW_COMMANDS: readonly CliCommand[] = [
  loginCommand,
  logoutCommand,
  useCommand,
  statusCommand,
  devCommand,
  initCommand,
  syncCommand,
  diffCommand,
  pullCommand,
  docsCommand,
  docsSearchCommand,
  skillCommand,
  pagesPushCommand,
  pagesPullCommand,
  pagesListCommand,
  extensionsInitCommand,
  extensionsPackCommand,
  extensionsPushCommand,
  watchCommand,
  logsCommand,
  assetsPutCommand,
  assetsDownloadCommand,
  assetsEditCommand,
  recordsGetCommand,
  recordsCreateCommand,
  recordsUpdateCommand,
  recordsDeleteCommand,
  recordsExportCommand,
  recordsImportCommand,
  rulesPullCommand,
  rulesPushCommand,
  rulesFmtCommand,
  orgThemePushCommand,
  orgThemePullCommand,
];
