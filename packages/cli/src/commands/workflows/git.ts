import { join, resolve } from "node:path";
import { FlamingoError } from "@flamingo/protocol";
import { resolveBearerToken } from "../../auth/credentials.ts";
import { printJson, type CliCommand, type CliContext } from "../../cli-command.ts";
import { PROJECT_CONFIG_FILENAME, updateConfigFile } from "../../config.ts";
import { uploadPushedBuild } from "../../deploy/pre-push.ts";
import { siteBuildsApi } from "../../deploy/upload-build.ts";
import { installPushHook, PUSH_HOOK_COMMAND } from "../../git/push-hook.ts";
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

const tokenFor = ({ token, store }: CliContext, mcpUrl: string) => resolveBearerToken({ mcpUrl, token, store });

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
    const token = targetMcpUrl && (await tokenFor(ctx, targetMcpUrl).catch(() => undefined));
    if (!token) return;
    ctx.io.stdout("username=flamingo");
    ctx.io.stdout(`password=${token}`);
  },
};

const prePushCommand: CliCommand = {
  path: ["git", "pre-push"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "What the hook of `flamingo git install-hook` runs: build the pushed commit and upload the build, unless the site has one",
  description:
    "Implements Git's `pre-push` hook protocol. The site is built from the commit itself, whatever the working tree holds; only `site.build` runs in the working tree, which then has to be at the commit. A site that cannot be built stops the push.",
  positionals: [{ name: "remote" }, { name: "url" }],
  async run(ctx, { positionals: [, url] }) {
    const gitUrl = url!;
    const token = await tokenFor(ctx, new URL("/mcp", gitUrl).href);
    await uploadPushedBuild(
      { gitUrl, lines: await readStdinText(ctx) },
      { git: { cwd: ctx.cwd, env: ctx.io.env }, api: siteBuildsApi(gitUrl, { token, fetch: ctx.fetch }), say: ctx.io.stderr },
    );
  },
};

const installHookCommand: CliCommand = {
  path: ["git", "install-hook"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "Have plain `git push` build the site and upload the build first",
  description:
    "Writes `.git/hooks/pre-push`, which `flamingo init`, `flamingo clone` and `flamingo deploy` do by themselves. A site is served from a build of its live commit, and refuses a push without one. The hook makes that build on this machine, unless the site has one of the commit already; pushes to other places go on as they are. `flamingo deploy` needs no hook. A repository with a hook of its own, or a tool that manages them, keeps it: this then prints the line to add.",
  options: {
    command: { type: "string", valueName: "cmd", description: "Override the command that the hook runs" },
  },
  async run(ctx, { options }) {
    const command = typeof options.command === "string" ? options.command : PUSH_HOOK_COMMAND;
    const hook = await installPushHook({ cwd: ctx.cwd, env: ctx.io.env }, command);
    printJson(ctx.io, hook);
    if (!hook.installed) {
      ctx.io.stderr(
        hook.reason === "read_only"
          ? `This process may not write ${hook.path}. \`npx @semistrict/flamingo deploy\` builds and pushes without a hook.`
          : `This repository has a pre-push hook of its own, or a tool that manages them. Add this line to it, for pushes to Flamingo:\n  ${hook.add}`,
      );
      return 1;
    }
  },
};

const cloneCommand: CliCommand = {
  path: ["clone"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "Clone a site's built-in Git repository and link .flamingo.json",
  description:
    "Clones the site's built-in Git Smart HTTP repository into [dir], configures the Flamingo Git credential helper in .git/config and the hook that builds the site before a push, and writes .flamingo.json (ignored via .git/info/exclude) so `flamingo dev` and `flamingo deploy` work immediately.",
  positionals: [
    { name: "site", optional: true },
    { name: "dir", optional: true },
  ],
  options: {
    branch: { type: "string", short: "b", valueName: "name", description: "Check out a specific branch after cloning" },
    "no-link": { type: "boolean", description: "Do not write .flamingo.json in the cloned directory" },
    "no-hook": { type: "boolean", description: "Do not write .git/hooks/pre-push, which builds the site before a push" },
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

    if (options["no-hook"] !== true) await installPushHook({ cwd: targetDir, env: ctx.io.env });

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

export const GIT_COMMANDS: readonly CliCommand[] = [gitCredentialCommand, prePushCommand, installHookCommand, cloneCommand];
