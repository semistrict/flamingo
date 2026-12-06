import { spawn } from "node:child_process";
import { parseRules, printRules } from "@flamingo/core";
import { FlamingoError } from "@flamingo/protocol";
import { login, openBrowser } from "../auth/login.ts";
import { printJson, requireDatabaseId, type CliCommand, type CliContext } from "../cli-command.ts";
import { pushPagesDirectory } from "../pages.ts";
import { pullRules, pushRules, readRulesFile } from "../rules.ts";

/**
 * CLI commands that work with local files or the local machine. Whatever they do on the server
 * goes through the same commands as `flamingo <group> <action>` (the MCP tools).
 */

const RULES_OPTION = { type: "string", valueName: "file", description: "Rules file (default flamingo.rules)" } as const;
const INDEXES_OPTION = {
  type: "string",
  valueName: "file",
  description: "Indexes file (default flamingo.indexes.json)",
} as const;

const loginCommand: CliCommand = {
  path: ["login"],
  summary: "Sign in with OAuth 2.1 in your browser",
  description:
    "Discovers the server's authorization server from its MCP endpoint, registers the CLI as an OAuth client, and has you approve in your browser (authorization code + PKCE). The tokens are stored in your config directory and refreshed as needed.",
  async run(ctx) {
    await login({
      mcpUrl: ctx.mcpUrl,
      store: ctx.store,
      showAuthorizationUrl: (url) => {
        ctx.io.stderr(`Opening your browser to sign in. If it does not open, visit:\n\n  ${url}\n`);
        openBrowser(url.toString());
      },
    });
    ctx.io.stderr(`Signed in to ${ctx.serverUrl}.`);
  },
};

const logoutCommand: CliCommand = {
  path: ["logout"],
  summary: "Forget the stored sign-in for the server",
  async run(ctx) {
    await ctx.store.remove(ctx.mcpUrl);
    ctx.io.stderr(`Signed out of ${ctx.serverUrl}.`);
  },
};

const pagesPushCommand: CliCommand = {
  path: ["pages", "push"],
  summary: "Publish a local directory as the database's live site (flamingo:pages)",
  positionals: [{ name: "dir" }],
  options: {
    spa: { type: "boolean", description: "Serve /index.html for unknown routes" },
    prune: { type: "boolean", description: "Delete pages whose files are gone" },
    "always-asset": { type: "boolean", description: "Store text files as assets too" },
    "cache-control": { type: "string", valueName: "value", description: 'Cache-Control (default "public, max-age=60")' },
  },
  async run(ctx, { positionals: [dir], options }) {
    const databaseId = requireDatabaseId(ctx);
    const result = await pushPagesDirectory(await ctx.connect(), databaseId, dir!, {
      spa: options.spa === true,
      prune: options.prune === true,
      alwaysAsset: options["always-asset"] === true,
      ...(typeof options["cache-control"] === "string" ? { cacheControl: options["cache-control"] } : {}),
    });
    printJson(ctx.io, { ...result, siteUrl: await siteUrl(ctx, databaseId) });
  },
};

/** The live site's URL, when the credential may read the org (to learn its ID). */
async function siteUrl(ctx: CliContext, databaseId: string): Promise<string | undefined> {
  try {
    const { tenantId } = await (await ctx.connect()).call("org_overview", {});
    return new URL(`/sites/${tenantId}/${databaseId}/`, ctx.serverUrl).toString();
  } catch (err) {
    if (err instanceof FlamingoError && err.code === "FORBIDDEN_SCOPE") return undefined;
    throw err;
  }
}

const rulesPullCommand: CliCommand = {
  path: ["rules", "pull"],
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

const rulesAstCommand: CliCommand = {
  path: ["rules", "ast"],
  summary: "Print the JSON AST of a rules file (offline)",
  positionals: [{ name: "rules" }],
  async run(ctx, { positionals: [path] }) {
    const rules = await readRulesFile(path!);
    printJson(ctx.io, typeof rules === "string" ? parseRules(rules) : rules);
  },
};

const rulesFmtCommand: CliCommand = {
  path: ["rules", "fmt"],
  summary: "Print a rules file in canonical form (offline)",
  positionals: [{ name: "rules" }],
  async run(ctx, { positionals: [path] }) {
    const rules = await readRulesFile(path!);
    ctx.io.stdout(printRules(typeof rules === "string" ? parseRules(rules) : rules).trimEnd());
  },
};

const devCommand: CliCommand = {
  path: ["dev"],
  summary: "Run the local Flamingo server (in a Flamingo checkout)",
  run: () =>
    new Promise<number>((resolve) => {
      const child = spawn("pnpm", ["--filter", "@flamingo/cloudflare", "dev"], { stdio: "inherit" });
      child.on("close", (code) => resolve(code ?? 0));
    }),
};

export const WORKFLOW_COMMANDS: readonly CliCommand[] = [
  loginCommand,
  logoutCommand,
  pagesPushCommand,
  rulesPullCommand,
  rulesPushCommand,
  rulesAstCommand,
  rulesFmtCommand,
  devCommand,
];
