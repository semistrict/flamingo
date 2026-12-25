import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startEmulator, type EmulatorHandle } from "@flamingo/emulator";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.ts";
import { projectDataDir } from "./project/local-emulator.ts";

function runGit(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      env: {
        ...process.env,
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
    opts: { cwd: string; env: Record<string, string | undefined>; stdinText?: string },
  ) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(argv, {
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

  it("runs pages.build, pushes Git source, deploys compiled dist/, clones via `flamingo clone`, and rejects stale concurrent deploys", async () => {
    const dataDir = await makeDir("flamingo-cli-git-data-");
    const configDir = await makeDir("flamingo-cli-git-cfg-");
    const workspace = await makeDir("flamingo-cli-git-ws-");

    const emu = await startEmulator({ dataDir, port: 0, siteName: "versioned-site" });
    emulators.push(emu);
    const owner = emu.asUser("owner");

    const baseEnv = {
      ...process.env,
      FLAMINGO_CONFIG_DIR: configDir,
      FLAMINGO_URL: emu.url,
      FLAMINGO_ORG_ID: emu.orgId,
      FLAMINGO_SITE_ID: emu.siteId,
      FLAMINGO_TOKEN: owner.oauthToken,
    };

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
      deploy: { commit: string };
    };
    expect(deploy1Json.deployed).toBe(true);
    expect(deploy1Json.pushed).toBe(true);
    expect(deploy1Json.commit).toBe(v1Sha);
    expect(deploy1Json.deploy.commit).toBe(v1Sha);
    // It ends with who the link is for.
    expect(deploy1.stderr.split("\n").at(-1)).toBe("Anyone signed in to Local Emulator Org can open this.");
    expect(JSON.parse(deploy1.stdout)).toMatchObject({ access: "Anyone signed in to Local Emulator Org can open this." });

    const fetchLiveSiteHtml = async () => {
      const shellRes = await fetch(emu.siteUrl);
      expect(shellRes.status).toBe(200);
      const shellHtml = await shellRes.text();
      const sandboxMatch = /data-src="(\/sandbox\/[^"]+)"/.exec(shellHtml);
      expect(sandboxMatch).not.toBeNull();
      const sandboxRes = await fetch(`${emu.url}${sandboxMatch![1]!}`);
      expect(sandboxRes.status).toBe(200);
      return sandboxRes.text();
    };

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

    // 7. Committing a >2 MiB media file fails early in `flamingo deploy` with $asset guidance.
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
});
