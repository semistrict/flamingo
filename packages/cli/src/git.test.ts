import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startEmulator, type EmulatorHandle } from "@flamingo/emulator";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.ts";
import { projectDataDir } from "./project/local-emulator.ts";

function runGit(args: string[], cwd: string, env: Record<string, string | undefined> = process.env): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      env: {
        ...env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_AUTHOR_NAME: "CLI Test",
        GIT_AUTHOR_EMAIL: "cli@example.test",
        GIT_COMMITTER_NAME: "CLI Test",
        GIT_COMMITTER_EMAIL: "cli@example.test",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      }),
    );
  });
}

async function gitOk(args: string[], cwd: string): Promise<string> {
  const res = await runGit(args, cwd);
  if (res.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

/** The network, but for a server that takes no builds. */
const fetchWithoutBuilds: typeof globalThis.fetch = (input, init) =>
  new URL(input instanceof Request ? input.url : input).pathname.includes("/builds")
    ? Promise.reject(new TypeError("fetch failed"))
    : fetch(input, init);

describe("flamingo git-credential, clone, and deploy", () => {
  const dirs: string[] = [];
  const emulators: EmulatorHandle[] = [];

  afterEach(async () => {
    while (emulators.length > 0) {
      await emulators.pop()!.close();
    }
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true });
    }
  });

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  async function execCli(
    argv: string[],
    opts: { cwd: string; env: Record<string, string | undefined>; stdinText?: string; fetch?: typeof globalThis.fetch },
  ) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(argv, {
      fetch: opts.fetch,
      io: {
        stdout: (m) => stdout.push(m),
        stderr: (m) => stderr.push(m),
        cwd: opts.cwd,
        env: opts.env,
        stdinText: opts.stdinText,
      },
    });
    return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  }

  it("answers Git credential helper protocol on `flamingo git-credential get`", async () => {
    const work = await makeDir("flamingo-cred-");
    const res = await execCli(["git-credential", "get"], {
      cwd: work,
      env: {
        FLAMINGO_CONFIG_DIR: work,
        FLAMINGO_TOKEN: "flgo_test_secret_token",
      },
      stdinText: "protocol=https\nhost=flamingo.example.com\npath=v1/orgs/org_1/sites/site_1/git\n\n",
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("username=flamingo\npassword=flgo_test_secret_token");
  });

  /** An emulated site, and what the CLI needs to reach it as its owner. */
  async function startSite() {
    const dataDir = await makeDir("flamingo-cli-git-data-");
    const configDir = await makeDir("flamingo-cli-git-cfg-");
    const workspace = await makeDir("flamingo-cli-git-ws-");
    const emu = await startEmulator({ dataDir, port: 0, siteName: "versioned-site" });
    emulators.push(emu);
    const baseEnv = {
      ...process.env,
      FLAMINGO_CONFIG_DIR: configDir,
      FLAMINGO_URL: emu.url,
      FLAMINGO_ORG_ID: emu.orgId,
      FLAMINGO_SITE_ID: emu.siteId,
      FLAMINGO_TOKEN: emu.asUser("owner").oauthToken,
    };

    const fetchLiveSiteHtml = async () => {
      const shellRes = await fetch(emu.siteUrl);
      expect(shellRes.status).toBe(200);
      const sandboxMatch = /data-src="(\/sandbox\/[^"]+)"/.exec(await shellRes.text());
      expect(sandboxMatch).not.toBeNull();
      const sandboxRes = await fetch(`${emu.url}${sandboxMatch![1]!}`);
      expect(sandboxRes.status).toBe(200);
      return sandboxRes.text();
    };
    /** Run a CLI command that must succeed, and read the JSON it prints. */
    const cliJson = async <T>(argv: string[], cwd: string): Promise<T> => {
      const res = await execCli(argv, { cwd, env: baseEnv });
      expect(res.code, res.stderr).toBe(0);
      return JSON.parse(res.stdout) as T;
    };
    const remoteRefs = async () => {
      const authorization = `http.extraHeader=Authorization: Bearer ${baseEnv.FLAMINGO_TOKEN}`;
      const listed = await gitOk(["-c", authorization, "ls-remote", emu.gitUrl], workspace);
      return listed.split("\n").map((line) => line.split("\t")[1]);
    };
    return { emu, dataDir, workspace, baseEnv, fetchLiveSiteHtml, cliJson, remoteRefs };
  }

  it("runs site.build, pushes Git source, stores dist/ as a build outside Git, clones via `flamingo clone`, and rejects stale concurrent deploys", async () => {
    const { emu, dataDir, workspace, baseEnv, fetchLiveSiteHtml, remoteRefs } = await startSite();

    // 1. Create a Git repo with source in `src/` and a build script that compiles `src/` -> `dist/` (gitignored).
    const devA = join(workspace, "dev-a");
    await mkdir(join(devA, "src"), { recursive: true });
    await writeFile(join(devA, ".gitignore"), "dist/\n.flamingo.json\n", "utf8");
    await writeFile(
      join(devA, "flamingo.jsonc"),
      JSON.stringify(
        {
          name: "versioned-site",
          rules: "flamingo.rules",
          site: {
            dir: "dist",
            build:
              "node -e \"const fs=require('fs');fs.mkdirSync('dist',{recursive:true});const t=fs.readFileSync('src/message.txt','utf8').trim();fs.writeFileSync('dist/index.html','<!doctype html><html><body><h1 id=msg>'+t+'</h1></body></html>');\"",
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    await writeFile(
      join(devA, "flamingo.rules"),
      `match /{col}/{doc} {\n  allow read, write: if request.auth != null;\n}\n`,
      "utf8",
    );
    await writeFile(join(devA, "src/message.txt"), "Version 1 from Git", "utf8");

    await gitOk(["init", "-b", "main"], devA);
    await gitOk(["add", "-A"], devA);
    await gitOk(["commit", "-m", "v1"], devA);
    const v1Sha = await gitOk(["rev-parse", "HEAD"], devA);

    // Dirty tree is rejected unless --allow-dirty is passed.
    await writeFile(join(devA, "src/untracked.txt"), "dirty", "utf8");
    const dirtyRes = await execCli(["deploy", "--json-errors"], { cwd: devA, env: baseEnv });
    expect(dirtyRes.code).toBe(1);
    expect(dirtyRes.stderr).toContain("uncommitted changes");
    await rm(join(devA, "src/untracked.txt"));

    // Untracked `.flamingo.jsonc` is ignored by the dirty-tree check, and `--dry-run` on an existing DB runs `pages.build` before previewing.
    await writeFile(join(devA, ".flamingo.jsonc"), `// local project link\n${JSON.stringify({ site: emu.siteId })}\n`, "utf8");
    const dryRunRes = await execCli(["deploy", "--dry-run"], { cwd: devA, env: baseEnv });
    expect(dryRunRes.code, dryRunRes.stderr).toBe(0);
    const dryRunJson = JSON.parse(dryRunRes.stdout) as { dryRun: boolean; commit: string; siteId: string };
    expect(dryRunJson).toMatchObject({ wouldPush: true, wouldUploadBuild: true, buildReason: "site.build is set" });
    expect(dryRunJson.dryRun).toBe(true);
    expect(dryRunJson.commit).toBe(v1Sha);
    expect(dryRunJson.siteId).toBe(emu.siteId);
    expect(await readFile(join(devA, "dist/index.html"), "utf8")).toContain("Version 1 from Git");
    await rm(join(devA, ".flamingo.jsonc"));
    await rm(join(devA, "dist"), { recursive: true, force: true });

    // Clean deploy succeeds: pushes Git source, runs site.build -> dist/, deploys site, records commit SHA.
    const deploy1 = await execCli(["deploy"], { cwd: devA, env: baseEnv });
    expect(deploy1.code, deploy1.stderr).toBe(0);
    const deploy1Json = JSON.parse(deploy1.stdout) as {
      deployed: boolean;
      commit: string;
      pushed: boolean;
      build: { id: string };
      deploy: { commit: string; ref: string | null; buildId: string | null };
    };
    expect(deploy1Json.deployed).toBe(true);
    expect(deploy1Json.pushed).toBe(true);
    expect(deploy1Json.commit).toBe(v1Sha);
    expect(deploy1Json.build).toMatchObject({ sourceCommit: v1Sha, live: true, fileCount: 1, uploadedFiles: 1 });
    expect(deploy1Json.deploy).toMatchObject({ commit: v1Sha, ref: "refs/heads/main", buildId: deploy1Json.build.id });
    // It ends with who the link is for.
    expect(deploy1.stderr.split("\n").at(-1)).toBe("Anyone signed in to Local Emulator Org can open this.");
    expect(JSON.parse(deploy1.stdout)).toMatchObject({ access: "Anyone signed in to Local Emulator Org can open this." });

    // Verify compiled site is live on the emulator.
    expect(await fetchLiveSiteHtml()).toContain("Version 1 from Git");

    // 2. Second developer clones via `flamingo clone` into `dev-b`.
    const devB = join(workspace, "dev-b");
    const cloneRes = await execCli(["clone", emu.siteId, devB], { cwd: workspace, env: baseEnv });
    expect(cloneRes.code, cloneRes.stderr).toBe(0);
    const cloneJson = JSON.parse(cloneRes.stdout) as { cloned: boolean; gitUrl: string; siteId: string };
    expect(cloneJson.cloned).toBe(true);
    expect(cloneJson.gitUrl).toBe(emu.gitUrl);
    expect(await readFile(join(devB, "src/message.txt"), "utf8")).toBe("Version 1 from Git");
    // Git has the source, and nothing of the build.
    expect(new Set(await remoteRefs())).toEqual(new Set(["HEAD", "refs/heads/main"]));
    expect((await gitOk(["ls-tree", "-r", "--name-only", "origin/main"], devB)).split("\n")).not.toContain("dist/index.html");
    expect(await gitOk(["rev-list", "--all", "--count"], devB)).toBe("1");
    const linkCfg = JSON.parse(await readFile(join(devB, ".flamingo.json"), "utf8")) as { site: string };
    expect(linkCfg.site).toBe(emu.siteId);
    // Plain `git` asks Flamingo alone: the empty value drops a keychain set for every host, which would answer with an expired token.
    const helpers = await gitOk(["config", "--local", "--null", "--get-all", `credential.${emu.gitUrl}.helper`], devB);
    expect(helpers.split("\0")).toEqual(["", "!npx @semistrict/flamingo git-credential", ""]);

    // 3. Dev B edits, commits, and deploys v2!
    await writeFile(join(devB, "src/message.txt"), "Version 2 from Dev B", "utf8");
    await gitOk(["add", "src/message.txt"], devB);
    await gitOk(["commit", "-m", "v2 from dev B"], devB);
    const v2Sha = await gitOk(["rev-parse", "HEAD"], devB);
    const deploy2 = await execCli(["deploy"], { cwd: devB, env: baseEnv });
    expect(deploy2.code, deploy2.stderr).toBe(0);
    expect((JSON.parse(deploy2.stdout) as { commit: string }).commit).toBe(v2Sha);

    // 4. Dev A (stale — still based on v1) commits locally and runs `flamingo deploy`:
    // MUST fail fast with VERSION_CONFLICT BEFORE overwriting Dev B's live site!
    await writeFile(join(devA, "src/message.txt"), "Stale edit from Dev A", "utf8");
    await gitOk(["add", "src/message.txt"], devA);
    await gitOk(["commit", "-m", "stale edit"], devA);
    const staleDeploy = await execCli(["deploy", "-q", "--json-errors"], { cwd: devA, env: baseEnv });
    expect(staleDeploy.code).toBe(1);
    const errEnvelope = JSON.parse(staleDeploy.stderr) as { error: { code: string } };
    expect(errEnvelope.error.code).toBe("VERSION_CONFLICT");

    // Live site must STILL be Dev B's Version 2 (untouched by Dev A's failed deploy!).
    expect(await fetchLiveSiteHtml()).toContain("Version 2 from Dev B");

    // 5. A new site from a project nobody has served locally says so, and only then.
    const deployNew = () => execCli(["deploy", "--create"], { cwd: devA, env: { ...baseEnv, FLAMINGO_EMULATOR_HOME: dataDir } });
    const unseen = await deployNew();
    expect(unseen.code, unseen.stderr).toBe(0);
    expect(unseen.stderr).toContain("nobody has looked at its pages yet");
    expect(JSON.parse(unseen.stdout)).toMatchObject({ createdSite: true, next: expect.stringContaining("flamingo dev'") });
    await mkdir(await projectDataDir(devA, { FLAMINGO_EMULATOR_HOME: dataDir }));
    const seen = await deployNew();
    expect(seen.code, seen.stderr).toBe(0);
    expect(seen.stderr).not.toContain("nobody has looked");
    expect(JSON.parse(seen.stdout)).not.toHaveProperty("next");
    // Every deploy says how to give the site its preview image.
    expect(JSON.parse(seen.stdout)).toMatchObject({ previewImage: expect.stringContaining("site set-preview preview.png") });

    // 6. Committing a >2 MiB media file fails early in `flamingo deploy` with $asset guidance.
    const bigDir = await makeDir("flamingo-big-media-");
    await mkdir(join(bigDir, "site"), { recursive: true });
    await writeFile(join(bigDir, "flamingo.jsonc"), JSON.stringify({ schemaVersion: 1, name: "big-media", site: { dir: "site" } }));
    await writeFile(join(bigDir, "site/index.html"), "<!doctype html><h1>Media</h1>");
    await writeFile(join(bigDir, "site/demo.mp4"), Buffer.alloc(2 * 1024 * 1024 + 128, 0x42));
    await gitOk(["init", "-b", "main"], bigDir);
    await gitOk(["add", "-A"], bigDir);
    await gitOk(["commit", "-m", "add large video"], bigDir);

    const bigDeploy = await execCli(["deploy", "--create", "--dry-run", "-q", "--json-errors"], {
      cwd: bigDir,
      env: baseEnv,
    });
    expect(bigDeploy.code).toBe(1);
    const bigErr = JSON.parse(bigDeploy.stderr) as { error: { code: string; message: string; hint?: string } };
    expect(bigErr.error.code).toBe("INVALID_QUERY");
    expect(bigErr.error.message).toContain("site/demo.mp4");
    expect(bigErr.error.message).toContain("$asset");
    expect(bigErr.error.hint).toContain("assets put");
  });

  it("deploys a project without site.build by the push alone, and uploads a build when Git holds something else", async () => {
    const { workspace, fetchLiveSiteHtml, cliJson, remoteRefs } = await startSite();
    type Deployed = { build?: { id: string }; deploy: { commit: string; ref: string | null; buildId: string | null } };

    const project = join(workspace, "plain");
    const page = join(project, "site/index.html");
    await mkdir(join(project, "site"), { recursive: true });
    await writeFile(join(project, "flamingo.jsonc"), JSON.stringify({ name: "plain", site: { dir: "site" } }));
    await writeFile(page, "<!doctype html><h1>Committed</h1>");
    await gitOk(["init", "-b", "main"], project);
    await gitOk(["add", "-A"], project);
    await gitOk(["commit", "-m", "page"], project);
    const commit = await gitOk(["rev-parse", "HEAD"], project);

    expect(await cliJson(["deploy", "--dry-run"], project)).toMatchObject({ wouldPush: true, wouldUploadBuild: false });
    const pushed = await cliJson<Deployed>(["deploy"], project);
    expect(pushed).not.toHaveProperty("build");
    expect(pushed.deploy).toMatchObject({ commit, ref: "refs/heads/main", buildId: null });
    expect(await fetchLiveSiteHtml()).toContain("Committed");
    expect(await cliJson(["site", "inspect", "builds"], project)).toEqual({ liveBuildId: null, builds: [] });

    await writeFile(page, "<!doctype html><h1>Not committed</h1>");
    const dirty = await cliJson<Deployed>(["deploy", "--allow-dirty"], project);
    expect(dirty.deploy).toMatchObject({ commit, ref: null, buildId: dirty.build!.id });
    expect(await fetchLiveSiteHtml()).toContain("Not committed");
    expect(new Set(await remoteRefs())).toEqual(new Set(["HEAD", "refs/heads/main"]));

    // The site already has the commit, so pushing it again cannot replace the build that is live.
    await gitOk(["checkout", "--", "site/index.html"], project);
    expect(await cliJson<Deployed>(["deploy"], project)).toHaveProperty("build.live", true);
    expect(await fetchLiveSiteHtml()).toContain("Committed");

    // A new commit goes live by its push again.
    await writeFile(page, "<!doctype html><h1>Second commit</h1>");
    await gitOk(["commit", "-am", "second"], project);
    const second = await cliJson<Deployed>(["deploy"], project);
    expect(second).not.toHaveProperty("build");
    expect(second.deploy).toMatchObject({ ref: "refs/heads/main", buildId: null });
    expect(await fetchLiveSiteHtml()).toContain("Second commit");
  });

  it.each([
    { layout: "a page Git ignores", projectDir: ".", ignored: "site/app.js\n" },
    { layout: "a project below the top of its repository", projectDir: "app", ignored: "" },
  ])("keeps the old pages until the build of $layout is stored", async ({ projectDir, ignored }) => {
    const { workspace, baseEnv, fetchLiveSiteHtml, cliJson } = await startSite();
    const repo = join(workspace, "repo");
    const project = join(repo, projectDir);
    await mkdir(join(project, "site"), { recursive: true });
    await writeFile(join(repo, ".gitignore"), ignored);
    await writeFile(join(project, "flamingo.jsonc"), JSON.stringify({ name: "partial", site: { dir: "site" } }));
    await writeFile(join(project, "site/app.js"), "");
    await gitOk(["init", "-b", "main"], repo);
    const commitPage = async (text: string) => {
      await writeFile(join(project, "site/index.html"), `<!doctype html><h1>${text}</h1><script src="./app.js"></script>`);
      await gitOk(["add", "-A"], repo);
      await gitOk(["commit", "-m", text], repo);
    };
    /** Deploy while the server cannot be reached for builds. */
    const deployWithoutUpload = async () => {
      const res = await execCli(["deploy", "--json-errors"], {
        cwd: project,
        env: baseEnv,
        fetch: fetchWithoutBuilds,
      });
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("UPSTREAM_UNAVAILABLE");
    };

    await commitPage("First");
    await cliJson(["deploy"], project);
    expect(await fetchLiveSiteHtml()).toContain("First");

    await commitPage("Second");
    await deployWithoutUpload();
    expect(await fetchLiveSiteHtml()).toContain("First");

    await cliJson(["deploy"], project);
    expect(await fetchLiveSiteHtml()).toContain("Second");
  });

  it("pushes nothing when the build cannot be uploaded", async () => {
    const { workspace, baseEnv, fetchLiveSiteHtml, cliJson } = await startSite();
    const project = join(workspace, "plain");
    const page = join(project, "site/index.html");
    await mkdir(join(project, "site"), { recursive: true });
    await writeFile(join(project, "flamingo.jsonc"), JSON.stringify({ name: "plain", site: { dir: "site" } }));
    await writeFile(page, "<!doctype html><h1>First</h1>");
    await gitOk(["init", "-b", "main"], project);
    await gitOk(["add", "-A"], project);
    await gitOk(["commit", "-m", "first"], project);
    expect(await cliJson(["deploy"], project)).not.toHaveProperty("build");

    await writeFile(page, "<!doctype html><h1>Second</h1>");
    await gitOk(["commit", "-am", "second"], project);
    await writeFile(join(project, "site/extra.html"), "not committed");
    const failed = await execCli(["deploy", "--allow-dirty"], {
      cwd: project,
      env: baseEnv,
      fetch: fetchWithoutBuilds,
    });
    expect(failed.code).toBe(1);
    expect(await fetchLiveSiteHtml()).toContain("First");

    await rm(join(project, "site/extra.html"));
    expect(await cliJson(["deploy"], project)).not.toHaveProperty("build");
    expect(await fetchLiveSiteHtml()).toContain("Second");
  });

  /** A repository with an app in it, and a commit of that. */
  async function makeApp(workspace: string) {
    const project = join(workspace, "app");
    const entry = join(project, "site/app.jsx");
    await mkdir(join(project, "site"), { recursive: true });
    await writeFile(join(project, "flamingo.jsonc"), JSON.stringify({ name: "app" }));
    await writeFile(entry, "export default () => <h1>First</h1>;\n");
    await gitOk(["init", "-b", "main"], project);
    await gitOk(["add", "-A"], project);
    await gitOk(["commit", "-m", "app"], project);
    return { project, entry };
  }

  /** The app that the page of the site loads, in one text. */
  async function appOf(html: string, url: string): Promise<string> {
    const modules = [...html.matchAll(/(?:href|src)="([^"]*\/assets\/[^"]+\.js)"/g)].map(([, path]) => path!);
    expect(modules).not.toEqual([]);
    return (await Promise.all(modules.map(async (path) => (await fetch(new URL(path, url))).text()))).join("\n");
  }

  it("builds an app before the push, which puts both live, and pushes none that cannot be built", async () => {
    const { emu, workspace, cliJson, baseEnv, fetchLiveSiteHtml } = await startSite();
    type Deployed = { build: { id: string; live: boolean }; deploy: { commit: string; ref: string | null; buildId: string | null } };
    const { project, entry } = await makeApp(workspace);

    expect(await cliJson(["deploy", "--dry-run"], project)).toMatchObject({
      wouldUploadBuild: true,
      buildReason: "app.jsx is an app",
      validation: { site: { app: "app.jsx" } },
    });
    const first = await cliJson<Deployed>(["deploy"], project);
    expect(first).toMatchObject({ build: { live: true }, deploy: { ref: "refs/heads/main", buildId: first.build.id } });
    expect(await appOf(await fetchLiveSiteHtml(), emu.url)).toContain("First");

    await writeFile(entry, "export default () => <h1>Not committed</h1>;\n");
    const dirty = await cliJson<Deployed>(["deploy", "--allow-dirty"], project);
    expect(dirty).toMatchObject({ build: { live: true }, deploy: { ref: null, buildId: dirty.build.id } });
    expect(await appOf(await fetchLiveSiteHtml(), emu.url)).toContain("Not committed");

    await writeFile(entry, "export default () => <h1>;\n");
    await gitOk(["commit", "-am", "broken"], project);
    for (const args of [["deploy", "--dry-run"], ["deploy"]]) {
      const refused = await execCli(args, { cwd: project, env: baseEnv });
      expect(refused.code).not.toBe(0);
      expect(refused.stderr).toContain("site/app.jsx:1:");
      expect(refused.stderr).not.toContain("Pushing");
    }
    expect((await cliJson<{ deploy: unknown }>(["site", "inspect", "git"], project)).deploy).toEqual(dirty.deploy);
  });

  /** An app that is live, and changed since. Its hook runs the CLI of this repository, and not the published one. */
  async function changedApp() {
    const site = await startSite();
    const { project, entry } = await makeApp(site.workspace);
    await site.cliJson(["deploy"], project);
    const cli = `node ${JSON.stringify(join(import.meta.dirname, "bin.ts"))}`;
    const signedIn = '!f() { echo username=flamingo; echo "password=$FLAMINGO_TOKEN"; }; f';
    await gitOk(["config", "--replace-all", `credential.${site.emu.gitUrl}.helper`, signedIn], project);
    const installHook = async () =>
      expect(await site.cliJson(["git", "install-hook", "--command", `${cli} git pre-push "$@"`], project)).toMatchObject({ installed: true });
    const commit = async (source: string) => {
      await writeFile(entry, source);
      await gitOk(["commit", "-am", "change"], project);
    };
    await commit("export default () => <h1>Second</h1>;\n");
    return {
      ...site,
      project,
      entry,
      commit,
      installHook,
      push: (option: string | null = null, refspec = "main") =>
        runGit(["push", ...(option ? [option] : []), "origin", refspec], project, site.baseEnv),
      liveApp: async () => appOf(await site.fetchLiveSiteHtml(), site.emu.url),
    };
  }

  it("refuses a plain `git push` of an app that nobody built", async () => {
    const { project, push, liveApp } = await changedApp();
    expect(await readFile(join(project, ".git/hooks/pre-push"), "utf8")).toContain('npx --yes @semistrict/flamingo git pre-push "$@"');
    const unbuilt = await push("--no-verify");
    expect(unbuilt.code).not.toBe(0);
    expect(unbuilt.stderr).toContain("[remote rejected]");
    expect(unbuilt.stderr).toMatch(/remote: .*npx @semistrict\/flamingo\S* deploy/);
    expect(await liveApp()).toContain("First");
  });

  it("has a plain `git push` build the commit first, with the hook", async () => {
    const { entry, installHook, push, liveApp } = await changedApp();
    await installHook();
    // The commit is what is built, and not what the working tree holds.
    await writeFile(entry, "not even JavaScript");
    const built = await push();
    expect(built.code, built.stderr).toBe(0);
    expect(built.stderr).toContain("Flamingo: built app.jsx and uploaded");
    expect(await liveApp()).toContain("Second");
  });

  it("has a plain `git push` build nothing that the site has a build of, with the hook", async () => {
    const { project, cliJson, installHook, push, liveApp } = await changedApp();
    await installHook();
    await cliJson(["deploy"], project);
    const back = await push("--force", "HEAD~1:main");
    expect(back.code, back.stderr).toBe(0);
    expect(back.stderr).toMatch(/Flamingo: the site has a build of \w+ already/);
    expect(await liveApp()).toContain("First");
  });

  it("has the hook stop a push of an app that cannot be built", async () => {
    const { commit, installHook, push } = await changedApp();
    await installHook();
    await commit("export default () => <h1>;\n");
    const broken = await push();
    expect(broken.code).not.toBe(0);
    expect(broken.stderr).toContain("site/app.jsx:1:");
    expect(broken.stderr).not.toContain("[remote rejected]");
  });

  it("leaves a pre-push hook of the project's own, and says what to add to it", async () => {
    const { workspace, baseEnv } = await startSite();
    const { project } = await makeApp(workspace);
    const hook = join(project, ".git/hooks/pre-push");
    await mkdir(join(project, ".git/hooks"), { recursive: true });
    await writeFile(hook, "#!/bin/sh\n");
    const res = await execCli(["git", "install-hook"], { cwd: project, env: baseEnv });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('npx --yes @semistrict/flamingo git pre-push "$@"');
    expect(await readFile(hook, "utf8")).toBe("#!/bin/sh\n");
  });

  it("deploys where hooks may not be written", async () => {
    const { workspace, cliJson, baseEnv } = await startSite();
    const { project } = await makeApp(workspace);
    const hooks = join(project, ".git/hooks");
    await rm(hooks, { recursive: true, force: true });
    await mkdir(hooks, { mode: 0o555 });
    expect(await cliJson(["deploy"], project)).toMatchObject({ deployed: true });
    expect(await readdir(hooks)).toEqual([]);
    const refused = await execCli(["git", "install-hook"], { cwd: project, env: baseEnv });
    expect(refused).toMatchObject({ code: 1, stderr: expect.stringContaining("flamingo deploy") });
  });

  it("goes back to an earlier build, and deploys normally after that", async () => {
    const { workspace, fetchLiveSiteHtml, cliJson } = await startSite();
    const project = join(workspace, "built");
    await mkdir(project, { recursive: true });
    const build = "node -e \"const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.copyFileSync('page.html','dist/index.html')\"";
    await writeFile(join(project, ".gitignore"), "dist/\n");
    await writeFile(join(project, "flamingo.jsonc"), JSON.stringify({ name: "built", site: { dir: "dist", build } }));
    await gitOk(["init", "-b", "main"], project);

    const deployPage = async (text: string) => {
      await writeFile(join(project, "page.html"), `<!doctype html><h1>${text}</h1>`);
      await gitOk(["add", "-A"], project);
      await gitOk(["commit", "-m", text], project);
      const { build } = await cliJson<{ build: { id: string } }>(["deploy"], project);
      expect(await fetchLiveSiteHtml()).toContain(text);
      return build.id;
    };
    const first = await deployPage("First build");
    const second = await deployPage("Second build");

    expect(await cliJson(["site", "publish-build", "--build-id", first], project)).toMatchObject({ id: first, live: true });
    expect(await fetchLiveSiteHtml()).toContain("First build");
    const kept = await cliJson<{ liveBuildId: string; builds: Array<{ id: string }> }>(["site", "inspect", "builds"], project);
    expect(kept.liveBuildId).toBe(first);
    expect(kept.builds.map((b) => b.id).sort()).toEqual([first, second].sort());

    await deployPage("Third build");
  });
});
