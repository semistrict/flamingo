import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gitBlobTooLargeMessage, MAX_GIT_BLOB_BYTES } from "@flamingo/core/git";
import { FlamingoError, SITE_AUTHORING_HINT, type OrgOverview } from "@flamingo/protocol";
import { resolveBearerToken } from "../../auth/credentials.ts";
import { printJson, requireSiteId, type CliCommand, type CliContext } from "../../cli-command.ts";
import { PROJECT_CONFIG_FILENAME, PROJECT_CONFIG_FILENAMES, updateConfigFile } from "../../config.ts";
import { pushSiteDirectoryToGitDeploy, type PushSiteToGitDeployResult } from "../../git-deploy.ts";
import { loadProject, seedProject, validateProjectOffline, type SeedProjectResult } from "../../project.ts";
import { readProjectManifestOnly, runProjectSiteBuild } from "../../project/build.ts";
import { unseenProjectNote, whoCanOpen } from "../../project/deploy-notes.ts";
import { deriveProjectSiteName } from "../../project/site-name.ts";

interface GitRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface GitStatusInfo {
  orgId: string;
  siteId: string;
  gitUrl: string;
  head: string;
  refs: Array<{ name: string; oid: string }>;
  objectCount: number;
  deploy: {
    commit: string;
    ref: string;
    deployedAt: string;
    deployedBy: string | null;
  } | null;
}

/**
 * Ephemeral Git credential helper that supplies the bearer token from `FLAMINGO_GIT_TOKEN`
 * via stdin/stdout so the token never appears on argv (visible in `ps`).
 */
const GIT_ENV_CREDENTIAL_HELPER =
  '!f() { test "$1" = get && printf "username=flamingo\\npassword=%s\\n" "$FLAMINGO_GIT_TOKEN"; }; f';

function runGit(
  args: string[],
  opts: { cwd: string; env?: Record<string, string | undefined>; stdin?: string; token?: string },
): Promise<GitRunResult> {
  const fullArgs = opts.token
    ? ["-c", "credential.helper=", "-c", `credential.helper=${GIT_ENV_CREDENTIAL_HELPER}`, ...args]
    : args;
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("git", fullArgs, {
      cwd: opts.cwd,
      env: {
        ...process.env,
        ...opts.env,
        ...(opts.token ? { FLAMINGO_GIT_TOKEN: opts.token } : {}),
        // Never hang waiting for an interactive terminal prompt inside CLI workflows.
        GIT_TERMINAL_PROMPT: "0",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.on("error", (err) => {
      rejectPromise(
        new FlamingoError("INTERNAL_ERROR", `Failed to execute git: ${err.message}`, {
          hint: "Ensure `git` is installed and available on PATH.",
        }),
      );
    });
    child.on("close", (code) => {
      resolvePromise({
        code: code ?? 1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
    if (opts.stdin !== undefined) {
      child.stdin.write(opts.stdin);
    }
    child.stdin.end();
  });
}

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

async function ensureGitExcludeEntry(repoDir: string, entry: string): Promise<void> {
  const infoDir = join(repoDir, ".git", "info");
  const excludePath = join(infoDir, "exclude");
  try {
    await mkdir(infoDir, { recursive: true });
    let existing = "";
    try {
      existing = await readFile(excludePath, "utf8");
    } catch {
      existing = "";
    }
    const lines = existing.split(/\r?\n/).map((line) => line.trim());
    if (lines.includes(entry)) return;
    const suffix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    await writeFile(excludePath, `${existing}${suffix}${entry}\n`, "utf8");
  } catch {
    // Non-fatal if `.git` is a gitdir file (worktree/submodule) or read-only.
  }
}

function normalizeGitRef(raw: string | undefined, fallback: string): string {
  if (!raw || !raw.trim()) return fallback;
  const trimmed = raw.trim();
  if (trimmed.startsWith("refs/")) return trimmed;
  return `refs/heads/${trimmed}`;
}

function gitCredentialHelperValue(custom?: string): string {
  if (custom && custom.trim()) return custom.trim();
  return "!npx @semistrict/flamingo git-credential";
}

/**
 * Have plain `git` in `cwd` ask `helper`, and nobody else, for this site's credentials. The empty
 * value first drops the helpers configured for every host: a keychain would keep each short-lived
 * token, and answer with it before `helper` can once it has expired.
 */
async function configureCredentialHelper(
  gitUrl: string,
  helper: string,
  opts: { cwd: string; env?: Record<string, string | undefined> },
): Promise<void> {
  const key = `credential.${gitUrl}.helper`;
  await runGit(["config", "--replace-all", key, ""], opts);
  await runGit(["config", "--add", key, helper], opts);
}

function isNonFastForwardStderr(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  return (
    lower.includes("non-fast-forward") ||
    lower.includes("fetch first") ||
    lower.includes("rejected") ||
    lower.includes("stale")
  );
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

const deployCommand: CliCommand = {
  path: ["deploy"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "Push Git source (activating rules/indexes/APIs/bindings/schedules/triggers), build site, and deploy",
  supportsDryRun: true,
  description:
    SITE_AUTHORING_HINT +
    "\n\nGit-native deployment for Flamingo projects: verifies a clean Git working tree, pushes HEAD to the site's built-in Git repository (atomically activating flamingo.rules, flamingo.jsonc indexes/schedules, apis/*, and bindings/* while rejecting non-fast-forward conflicts), runs site.build if configured, pushes compiled static output to refs/flamingo/deploy, and optionally seeds seed.jsonc when --seed is passed.",
  positionals: [{ name: "dir", optional: true }],
  options: {
    create: { type: "boolean", description: "Create a new site from the manifest name and write .flamingo.json" },
    name: { type: "string", valueName: "name", description: "Override site name when using --create" },
    branch: { type: "string", short: "b", valueName: "ref", description: "Target Git branch or ref to push (default: current branch)" },
    "allow-dirty": { type: "boolean", description: "Allow deploying with uncommitted changes in the working tree" },
    "no-push": { type: "boolean", description: "Skip pushing Git source to the site remote before deploying static output" },
    "no-build": { type: "boolean", description: "Skip running site.build from flamingo.jsonc before deploying" },
    seed: { type: "boolean", description: "Also insert missing records from seed.jsonc / seed.json" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const targetDir = dir ? resolve(ctx.cwd, dir) : ctx.cwd;
    const isDryRun = options["dry-run"] === true;
    const isForce = options.force === true;
    const skipPush = options["no-push"] === true;
    const skipBuild = options["no-build"] === true;

    const insideCheck = await runGit(["rev-parse", "--is-inside-work-tree"], {
      cwd: targetDir,
      env: ctx.io.env,
    });
    if (insideCheck.code !== 0 || insideCheck.stdout.trim() !== "true") {
      throw new FlamingoError("INVALID_QUERY", `'${targetDir}' is not inside a Git repository.`, {
        details: { dir: targetDir },
        hint: "Initialize Git (`git init -b main && git add -A && git commit -m 'init'`) before running `npx @semistrict/flamingo deploy`.",
      });
    }

    const headRes = await runGit(["rev-parse", "--verify", "HEAD"], {
      cwd: targetDir,
      env: ctx.io.env,
    });
    if (headRes.code !== 0 || !/^[0-9a-f]{40}$/i.test(headRes.stdout.trim())) {
      throw new FlamingoError("INVALID_QUERY", "Git repository has no commits yet (HEAD is unborn).", {
        details: { dir: targetDir },
        hint: "Create an initial commit (`git add -A && git commit -m 'initial commit'`) before running `deploy`.",
      });
    }
    const commit = headRes.stdout.trim().toLowerCase();

    if (!skipPush) {
      const treeRes = await runGit(["ls-tree", "-r", "-l", "HEAD"], {
        cwd: targetDir,
        env: ctx.io.env,
      });
      if (treeRes.code === 0) {
        for (const line of treeRes.stdout.split(/\r?\n/)) {
          if (!line) continue;
          const match = /^\d+\s+blob\s+[0-9a-f]+\s+(\d+)\t(.+)$/.exec(line);
          if (!match) continue;
          const sizeBytes = Number(match[1]);
          const filePath = match[2]!;
          if (Number.isFinite(sizeBytes) && sizeBytes > MAX_GIT_BLOB_BYTES) {
            throw new FlamingoError(
              "INVALID_QUERY",
              gitBlobTooLargeMessage(sizeBytes, MAX_GIT_BLOB_BYTES, filePath),
              {
                details: { path: filePath, sizeBytes, maxBlobBytes: MAX_GIT_BLOB_BYTES },
                hint: "Remove the large file from Git history, upload it with `npx @semistrict/flamingo assets put` (or `assets_write` / `Asset.fromFile()`), attach `{ \"$asset\": \"ast_...\" }` to a record, and render the expanded `url` in your page.",
              },
            );
          }
        }
      }
    }

    const symRefRes = await runGit(["symbolic-ref", "-q", "HEAD"], {
      cwd: targetDir,
      env: ctx.io.env,
    });
    const currentRef = symRefRes.code === 0 && symRefRes.stdout.trim() ? symRefRes.stdout.trim() : "refs/heads/main";
    const targetRef = normalizeGitRef(typeof options.branch === "string" ? options.branch : undefined, currentRef);

    if (options["allow-dirty"] !== true) {
      const statusRes = await runGit(["status", "--porcelain"], {
        cwd: targetDir,
        env: ctx.io.env,
      });
      const isProjectConfigLine = (line: string) =>
        PROJECT_CONFIG_FILENAMES.some(
          (filename) => line.endsWith(` ${filename}`) || line.endsWith(`/${filename}`),
        );
      const dirtyLines = statusRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.length > 0 && !isProjectConfigLine(l));
      if (dirtyLines.length > 0) {
        throw new FlamingoError("INVALID_QUERY", "Working tree has uncommitted changes.", {
          details: { dir: targetDir, dirtyFiles: dirtyLines },
          hint: "Commit your changes (`git add -A && git commit`) so deployed output matches Git source, or pass --allow-dirty.",
        });
      }
    }

    let didBuild = false;
    const runBuildIfNeeded = async () => {
      if (skipBuild || didBuild) return;
      didBuild = true;
      const preflight = await readProjectManifestOnly(targetDir);
      if (preflight?.manifest.site?.build) {
        ctx.io.stderr(`Running site.build: ${preflight.manifest.site.build}`);
        await runProjectSiteBuild(targetDir, preflight.manifest.site.build, {
          env: ctx.io.env,
          onOutput: (line) => ctx.io.stderr(line),
        });
      }
    };

    if (isDryRun && (options.create === true || !ctx.defaultSiteId)) {
      await runBuildIfNeeded();
      const offline = await validateProjectOffline(targetDir, {
        seed: options.seed === true ? true : undefined,
        wouldCreateSite: options.create === true,
      });
      printJson(ctx.io, {
        dryRun: true,
        commit,
        ref: targetRef,
        wouldPush: !skipPush,
        validation: offline,
      });
      return;
    }

    const unseenNote = options.create === true ? await unseenProjectNote(targetDir, ctx.io.env) : null;
    if (unseenNote) ctx.io.stderr(unseenNote);

    let siteId: string;
    let isNewSite = false;
    let connection: Awaited<ReturnType<CliContext["connect"]>>;

    if (options.create === true) {
      await runBuildIfNeeded();
      await validateProjectOffline(targetDir, {
        seed: options.seed === true,
      });
      const loaded = await loadProject(targetDir);
      connection = await ctx.connect();
      const siteName =
        (typeof options.name === "string" && options.name.trim()) ||
        loaded.manifest.name ||
        deriveProjectSiteName(targetDir);
      const created = (await connection.call("site_manage", {
        action: "create",
        name: siteName,
      })) as { id: string };
      siteId = created.id;
      isNewSite = true;
      const orgId = await ctx.resolveOrgId().catch(() => undefined);
      await updateConfigFile(join(targetDir, PROJECT_CONFIG_FILENAME), {
        server: ctx.requireServerUrl(),
        site: siteId,
        ...(orgId ? { org: orgId } : {}),
      });
      await ensureGitExcludeEntry(targetDir, PROJECT_CONFIG_FILENAME);
    } else {
      siteId = await requireSiteId(ctx);
      connection = await ctx.connect();
    }

    const gitStatus = (await connection.call("site_inspect", {
      siteId,
      section: "git",
    })) as GitStatusInfo;

    if (isDryRun) {
      await runBuildIfNeeded();
      const validation = await validateProjectOffline(targetDir, {
        seed: options.seed === true ? true : undefined,
      });
      printJson(ctx.io, {
        dryRun: true,
        siteId,
        orgId: gitStatus.orgId,
        gitUrl: gitStatus.gitUrl,
        commit,
        ref: targetRef,
        currentDeploy: gitStatus.deploy,
        wouldPush: !skipPush,
        validation,
      });
      return;
    }

    // 1. Push Git source FIRST so non-fast-forward conflicts or invalid config fail before touching live output.
    const token = await ctx.resolveToken();
    if (!skipPush) {
      const refspec = `${isForce ? "+" : ""}HEAD:${targetRef}`;
      ctx.io.stderr(`Pushing ${commit.slice(0, 12)} → ${gitStatus.gitUrl} (${targetRef})...`);
      const pushRes = await runGit(["push", gitStatus.gitUrl, refspec], {
        cwd: targetDir,
        env: ctx.io.env,
        token,
      });
      if (pushRes.code !== 0) {
        const stderr = pushRes.stderr.trim();
        if (isNonFastForwardStderr(stderr)) {
          throw new FlamingoError(
            "VERSION_CONFLICT",
            `Git push rejected (remote has newer commits on ${targetRef}): ${stderr}`,
            {
              details: { siteId, gitUrl: gitStatus.gitUrl, commit, ref: targetRef },
              hint: "Pull and rebase onto the latest remote commits (`git pull --rebase`), then re-run `npx @semistrict/flamingo deploy`. Pass --force only to intentionally overwrite remote history.",
            },
          );
        }
        throw new FlamingoError("INTERNAL_ERROR", `Git push failed: ${stderr || `exit ${pushRes.code}`}`, {
          details: { siteId, gitUrl: gitStatus.gitUrl, commit, ref: targetRef, exitCode: pushRes.code },
        });
      }

      // Wire `origin` remote + credential helper if not yet configured.
      const existingOrigin = await runGit(["remote", "get-url", "origin"], {
        cwd: targetDir,
        env: ctx.io.env,
      });
      if (existingOrigin.code !== 0) {
        await runGit(["remote", "add", "origin", gitStatus.gitUrl], { cwd: targetDir, env: ctx.io.env });
        await configureCredentialHelper(gitStatus.gitUrl, gitCredentialHelperValue(), { cwd: targetDir, env: ctx.io.env });
      }
    }

    // 2. Build compiled output (`site.build`) if configured and not already run.
    await runBuildIfNeeded();

    // 3. Push compiled static output (if present) directly to `refs/flamingo/deploy`.
    const loadedForDeploy = await loadProject(targetDir);
    let siteDeploy: PushSiteToGitDeployResult | undefined;
    if (loadedForDeploy.siteDir) {
      const existingDeployRef = gitStatus.refs.find((r) => r.name === "refs/flamingo/deploy")?.oid;
      siteDeploy = await pushSiteDirectoryToGitDeploy({
        gitUrl: gitStatus.gitUrl,
        token,
        dir: loadedForDeploy.siteDir,
        ...(existingDeployRef ? { oldOid: existingDeployRef } : {}),
        force: isForce,
        ignore: loadedForDeploy.manifest.site?.ignore,
        manifest: {
          sourceCommit: commit,
          spa: loadedForDeploy.manifest.site?.spa,
          hideChrome: loadedForDeploy.manifest.site?.hideChrome,
          comments: loadedForDeploy.manifest.site?.comments,
          presence: loadedForDeploy.manifest.site?.presence,
          theme: loadedForDeploy.manifest.site?.theme,
          cacheControl: loadedForDeploy.manifest.site?.cacheControl,
        },
        message: `Deploy ${commit.slice(0, 12)}`,
        fetch: ctx.fetch,
      });
    }

    // 4. Optional one-shot seed from seed.jsonc / seed.json when --seed is passed.
    let seedResult: SeedProjectResult | undefined;
    if (options.seed === true) {
      seedResult = await seedProject(connection, siteId, targetDir);
    }

    // 5. Read the final deploy metadata recorded by git-receive-pack, and whose site this is.
    const [updatedGitStatus, org] = await Promise.all([
      connection.call("site_inspect", { siteId, section: "git" }) as Promise<GitStatusInfo>,
      // The site is live by now: a credential that may not read the organization is no failure.
      (connection.call("org_inspect", { section: "overview" }) as Promise<OrgOverview>).catch(() => null),
    ]);
    const access = org ? whoCanOpen(org) : null;

    const siteUrl = `${ctx.requireServerUrl()}/sites/${encodeURIComponent(gitStatus.orgId)}/${encodeURIComponent(siteId)}/`;
    printJson(ctx.io, {
      deployed: true,
      siteId,
      orgId: gitStatus.orgId,
      gitUrl: gitStatus.gitUrl,
      commit,
      ref: targetRef,
      pushed: !skipPush,
      ...(isNewSite ? { createdSite: true } : {}),
      ...(siteDeploy ? { siteDeploy } : {}),
      ...(seedResult ? { seed: seedResult } : {}),
      deploy: updatedGitStatus.deploy,
      siteUrl,
      ...(access ? { access } : {}),
      ...(unseenNote ? { next: unseenNote } : {}),
    });
    if (access) ctx.io.stderr(access);
  },
};

export const GIT_COMMANDS: readonly CliCommand[] = [gitCredentialCommand, cloneCommand, deployCommand];
