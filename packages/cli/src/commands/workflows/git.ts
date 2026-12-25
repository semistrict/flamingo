import { join, resolve } from "node:path";
import { FlamingoError } from "@flamingo/protocol";
import { resolveBearerToken } from "../../auth/credentials.ts";
import { printJson, type CliCommand, type CliContext } from "../../cli-command.ts";
import { PROJECT_CONFIG_FILENAME, updateConfigFile } from "../../config.ts";
import { runGit } from "../../git/run-git.ts";
import { configureCredentialHelper, ensureGitExcludeEntry, gitCredentialHelperValue, type GitStatusInfo } from "../../git/site-repo.ts";

async function readStdinText(ctx: CliContext): Promise<string> {
  if (ctx.io.stdinText !== undefined) return ctx.io.stdinText;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseGitCredentialInput(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    if (!line) break;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1);
    if (key) result[key] = value;
  }
  return result;
}

const gitCredentialCommand: CliCommand = {
  path: ["git-credential"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "Git credential helper providing your Flamingo OAuth token to `git clone` / `git push`",
  description:
    "Implements the standard Git credential helper protocol (`get`, `store`, `erase`). Configured automatically by `flamingo clone` and `flamingo deploy`, or manually via `git config credential.<url>.helper '!npx @semistrict/flamingo git-credential'`.",
  positionals: [{ name: "action", optional: true }],
  async run(ctx, { positionals: [action] }) {
    if (action !== "get") {
      // `store` and `erase` are intentional no-ops — Flamingo manages OAuth tokens via `flamingo login`.
      return;
    }
    const input = parseGitCredentialInput(await readStdinText(ctx));
    const protocol = input.protocol;
    const host = input.host;
    let targetMcpUrl = ctx.mcpUrl;
    if (protocol && host) {
      targetMcpUrl = `${protocol}://${host}/mcp`;
    }
    if (!targetMcpUrl) return;

    const token = await resolveBearerToken({
      mcpUrl: targetMcpUrl,
      token: ctx.token,
      store: ctx.store,
    }).catch(() => undefined);

    if (!token) return;
    ctx.io.stdout("username=flamingo");
    ctx.io.stdout(`password=${token}`);
  },
};

const cloneCommand: CliCommand = {
  path: ["clone"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "Clone a site's built-in Git repository and link .flamingo.json",
  description:
    "Clones the site's built-in Git Smart HTTP repository into [dir], configures the Flamingo Git credential helper in .git/config, and writes .flamingo.json (ignored via .git/info/exclude) so `flamingo dev` and `flamingo deploy` work immediately.",
  positionals: [
    { name: "site", optional: true },
    { name: "dir", optional: true },
  ],
  options: {
    branch: { type: "string", short: "b", valueName: "name", description: "Check out a specific branch after cloning" },
    "no-link": { type: "boolean", description: "Do not write .flamingo.json in the cloned directory" },
    "no-credential-helper": {
      type: "boolean",
      description: "Do not configure credential.<url>.helper in the cloned repo's .git/config",
    },
    "credential-helper": {
      type: "string",
      valueName: "cmd",
      description: "Override the Git credential helper command written to .git/config",
    },
  },
  async run(ctx, { positionals: [siteArg, dirArg], options }) {
    const siteId = await ctx.resolveSiteId(siteArg);
    const connection = await ctx.connect();
    const status = (await connection.call("site_inspect", {
      siteId,
      section: "git",
    })) as GitStatusInfo;

    const defaultDirName = siteArg && !siteArg.startsWith("site_") ? siteArg : siteId;
    const targetDir = resolve(ctx.cwd, dirArg || defaultDirName);
    const token = await ctx.resolveToken();

    const cloneArgs = [
      "clone",
      ...(typeof options.branch === "string" && options.branch.trim() ? ["--branch", options.branch.trim()] : []),
      status.gitUrl,
      targetDir,
    ];
    const cloned = await runGit(cloneArgs, { cwd: ctx.cwd, env: ctx.io.env, token });
    if (cloned.code !== 0) {
      throw new FlamingoError("INTERNAL_ERROR", `git clone failed: ${cloned.stderr.trim() || `exit ${cloned.code}`}`, {
        details: { siteId, gitUrl: status.gitUrl, exitCode: cloned.code },
      });
    }

    if (options["no-credential-helper"] !== true) {
      const helper = gitCredentialHelperValue(
        typeof options["credential-helper"] === "string" ? options["credential-helper"] : undefined,
      );
      await configureCredentialHelper(status.gitUrl, helper, { cwd: targetDir, env: ctx.io.env });
    }

    if (options["no-link"] !== true) {
      await updateConfigFile(join(targetDir, PROJECT_CONFIG_FILENAME), {
        server: ctx.requireServerUrl(),
        org: status.orgId,
        site: siteId,
      });
      await ensureGitExcludeEntry(targetDir, PROJECT_CONFIG_FILENAME);
    }

    printJson(ctx.io, {
      cloned: true,
      dir: targetDir,
      orgId: status.orgId,
      siteId,
      gitUrl: status.gitUrl,
      head: status.head,
      refs: status.refs,
      deploy: status.deploy,
    });
  },
};

export const GIT_COMMANDS: readonly CliCommand[] = [gitCredentialCommand, cloneCommand];
