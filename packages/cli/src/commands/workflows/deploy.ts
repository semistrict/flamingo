import { join, resolve } from "node:path";
import { SITE_AUTHORING_HINT, SITE_SET_PREVIEW_HINT, type OrgOverview } from "@flamingo/protocol";
import { printJson, requireSiteId, type CliCommand, type CliContext } from "../../cli-command.ts";
import { PROJECT_CONFIG_FILENAME, updateConfigFile } from "../../config.ts";
import { requireSiteBuilds } from "../../deploy/require-site-builds.ts";
import { planSiteBuild } from "../../deploy/site-build.ts";
import {
  pushSource,
  requireCleanTree,
  requireHeadCommit,
  requirePushableFiles,
  resolvePushRef,
  uncommittedFiles,
} from "../../deploy/source.ts";
import { publishSiteBuild, siteBuildsApi, uploadSiteBuild } from "../../deploy/upload-build.ts";
import { ensureGitExcludeEntry, type GitStatusInfo } from "../../git/site-repo.ts";
import { loadProject, seedProject, validateProjectOffline, type SeedProjectResult } from "../../project.ts";
import { readProjectManifestOnly, runProjectSiteBuild } from "../../project/build.ts";
import { unseenProjectNote, whoCanOpen } from "../../project/deploy-notes.ts";
import { deriveProjectSiteName } from "../../project/site-name.ts";

const deployCommand: CliCommand = {
  path: ["deploy"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "Build the site and push it with its Git source (rules, indexes, APIs, bindings, schedules, triggers)",
  supportsDryRun: true,
  description:
    SITE_AUTHORING_HINT +
    "\n\nGit-native deployment for Flamingo projects: verifies a clean Git working tree, builds the site on this machine, uploads the build, and pushes HEAD to the site's built-in Git repository. The push puts it all live at once: the site, flamingo.rules, flamingo.jsonc indexes/schedules, apis/*, and bindings/*. What cannot be built is not pushed, and what the site refuses changes nothing. Optionally seeds seed.jsonc when --seed is passed." +
    "\n\nA site written in React is built with Vite, which needs nothing in the project; one with site.build runs that command; pages of plain HTML need no build and are served from Git. Plain `git push` does the same through the hook that `flamingo init`, `flamingo clone`, `flamingo deploy` and `flamingo git install-hook` write. Without it, the site refuses a commit it has no build of. Builds are kept outside Git: list them with `flamingo site inspect builds`, and go back to one with `flamingo site publish-build --build-id <id>`.",
  positionals: [{ name: "dir", optional: true }],
  options: {
    create: { type: "boolean", description: "Create a new site from the manifest name and write .flamingo.json" },
    name: { type: "string", valueName: "name", description: "Override site name when using --create" },
    branch: { type: "string", short: "b", valueName: "ref", description: "Target Git branch or ref to push (default: current branch)" },
    "allow-dirty": { type: "boolean", description: "Allow deploying with uncommitted changes in the working tree" },
    "no-push": { type: "boolean", description: "Skip pushing Git source to the site, and only publish a build of the site directory" },
    "no-build": { type: "boolean", description: "Skip running site.build from flamingo.jsonc before deploying" },
    seed: { type: "boolean", description: "Also insert missing records from seed.jsonc / seed.json" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const targetDir = dir ? resolve(ctx.cwd, dir) : ctx.cwd;
    const git = { cwd: targetDir, env: ctx.io.env };
    const isDryRun = options["dry-run"] === true;
    const isForce = options.force === true;
    const willPush = options["no-push"] !== true;
    const wantSeed = options.seed === true;

    const commit = await requireHeadCommit(git);
    if (willPush) await requirePushableFiles(git);
    const targetRef = await resolvePushRef(git, typeof options.branch === "string" ? options.branch : undefined);
    if (options["allow-dirty"] !== true) await requireCleanTree(git);

    const buildCommand = (await readProjectManifestOnly(targetDir))?.manifest.site?.build;
    let didBuild = options["no-build"] === true;
    const runBuildIfNeeded = async () => {
      if (didBuild || !buildCommand) return;
      didBuild = true;
      ctx.io.stderr(`Running site.build: ${buildCommand}`);
      await runProjectSiteBuild(targetDir, buildCommand, { env: ctx.io.env, onOutput: (line) => ctx.io.stderr(line) });
    };
    const planBuild = async (repo: GitStatusInfo | null) =>
      planSiteBuild(await loadProject(targetDir), {
        commit,
        pushRef: willPush ? targetRef : null,
        repo,
        env: ctx.io.env,
      });
    /** What a dry run says would happen. */
    const preview = async (repo: GitStatusInfo | null) => {
      await runBuildIfNeeded();
      const validation = await validateProjectOffline(targetDir, {
        seed: wantSeed ? true : undefined,
        wouldCreateSite: repo === null && options.create === true,
      });
      const build = await planBuild(repo);
      return {
        wouldPush: willPush,
        wouldUploadBuild: build !== null,
        ...(build ? { buildReason: build.reason } : {}),
        validation,
      };
    };

    if (isDryRun && (options.create === true || !ctx.defaultSiteId)) {
      printJson(ctx.io, { dryRun: true, commit, ref: targetRef, ...(await preview(null)) });
      return;
    }

    const unseenNote = options.create === true ? await unseenProjectNote(targetDir, ctx.io.env) : null;
    if (unseenNote) ctx.io.stderr(unseenNote);

    let siteId: string;
    let connection: Awaited<ReturnType<CliContext["connect"]>>;

    if (options.create === true) {
      await runBuildIfNeeded();
      await validateProjectOffline(targetDir, { seed: wantSeed });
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

    const inspectGit = () => connection.call("site_inspect", { siteId, section: "git" }) as Promise<GitStatusInfo>;
    const repo = await inspectGit();
    const { orgId, gitUrl } = repo;

    if (isDryRun) {
      printJson(ctx.io, {
        dryRun: true,
        siteId,
        orgId,
        gitUrl,
        commit,
        ref: targetRef,
        currentDeploy: repo.deploy,
        ...(await preview(repo)),
      });
      return;
    }

    requireSiteBuilds(repo);

    // 1. Build what the commit is to serve, and upload it: the push then puts both live together.
    const token = await ctx.resolveToken();
    const api = siteBuildsApi(gitUrl, { token, fetch: ctx.fetch });
    await runBuildIfNeeded();
    const planned = await planBuild(repo);
    if (planned) ctx.io.stderr(`Uploading a build of ${planned.files.length} file(s): ${planned.reason}.`);
    const uploaded =
      planned &&
      (await uploadSiteBuild({
        ...api,
        sourceCommit: commit,
        force: isForce,
        forPush: planned.forPush,
        clean: options["allow-dirty"] !== true || (await uncommittedFiles(git)).length === 0,
        settings: planned.settings,
        files: planned.files,
      }));

    // 2. Push the commit.
    const buildFollows = planned !== null && !planned.forPush;
    if (willPush) {
      ctx.io.stderr(`Pushing ${commit.slice(0, 12)} → ${gitUrl} (${targetRef})...`);
      await pushSource({ git, repo, token, commit, ref: targetRef, force: isForce, buildFollows });
    }

    // 3. Publish the build by itself when no push does it.
    if (uploaded && buildFollows) await publishSiteBuild(api, uploaded.id);

    // 4. Optional one-shot seed from seed.jsonc / seed.json when --seed is passed.
    let seedResult: SeedProjectResult | undefined;
    if (wantSeed) seedResult = await seedProject(connection, siteId, targetDir);

    // 5. Read what the site recorded of the deploy, and whose site this is.
    const [deployedRepo, org] = await Promise.all([
      inspectGit(),
      // The site is live by now: a credential that may not read the organization is no failure.
      (connection.call("org_inspect", { section: "overview" }) as Promise<OrgOverview>).catch(() => null),
    ]);
    const access = org ? whoCanOpen(org) : null;
    // What a push builds to may be kept already, by another ID.
    const liveBuildId = deployedRepo.deploy?.commit === commit ? deployedRepo.deploy.buildId : null;

    printJson(ctx.io, {
      deployed: true,
      siteId,
      orgId,
      gitUrl,
      commit,
      ref: targetRef,
      pushed: willPush,
      ...(options.create === true ? { createdSite: true } : {}),
      ...(uploaded ? { build: { ...uploaded, id: liveBuildId ?? uploaded.id, sourceCommit: commit, live: liveBuildId !== null } } : {}),
      ...(seedResult ? { seed: seedResult } : {}),
      deploy: deployedRepo.deploy,
      siteUrl: `${ctx.requireServerUrl()}/sites/${encodeURIComponent(orgId)}/${encodeURIComponent(siteId)}/`,
      ...(access ? { access } : {}),
      ...(unseenNote ? { next: unseenNote } : {}),
      previewImage: SITE_SET_PREVIEW_HINT,
    });
    if (access) ctx.io.stderr(access);
  },
};

export const DEPLOY_COMMANDS: readonly CliCommand[] = [deployCommand];
