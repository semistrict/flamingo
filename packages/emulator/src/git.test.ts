import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startEmulator, type EmulatorHandle } from "./index.ts";

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runGit(args: string[], cwd: string, token?: string): Promise<GitResult> {
  const fullArgs = token
    ? ["-c", `http.extraHeader=Authorization: Bearer ${token}`, ...args]
    : args;
  return new Promise((resolve, reject) => {
    const child = spawn("git", fullArgs, {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_AUTHOR_NAME: "Test Dev",
        GIT_AUTHOR_EMAIL: "dev@example.test",
        GIT_COMMITTER_NAME: "Test Dev",
        GIT_COMMITTER_EMAIL: "dev@example.test",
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

async function gitOk(args: string[], cwd: string, token?: string): Promise<string> {
  const res = await runGit(args, cwd, token);
  if (res.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${res.code}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  }
  return res.stdout.trim();
}

describe("Built-in per-database Git Smart HTTP (real git CLI)", () => {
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

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  it("supports real git clone/push (Protocol v2 + R2 large blobs), role permissions, conflict rejection, rebase, and persistence across restarts", async () => {
    const dataDir = await makeTempDir("flamingo-git-data-");
    const work = await makeTempDir("flamingo-git-work-");

    let emu = await startEmulator({ dataDir, port: 0, siteName: "git-site" });
    emulators.push(emu);

    const owner = emu.asUser("owner");
    const viewer = emu.asUser("viewer");
    const alice = await emu.createUser({
      handle: "alice",
      name: "Alice Owner",
      orgRoles: ["member"],
      siteRoles: ["owner"],
    });

    // 0. Unauthenticated request returns 401 with WWW-Authenticate: Basic for Git credential helpers.
    const unauth = await fetch(`${emu.gitUrl}/info/refs?service=git-upload-pack`, {
      headers: { "Git-Protocol": "version=2" },
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain("Basic");

    // 1. Clone empty repository with real `git clone` (Protocol v2 unborn HEAD).
    const repoA = join(work, "repo-a");
    await gitOk(["clone", emu.gitUrl, repoA], work, owner.oauthToken);
    await gitOk(["checkout", "-B", "main"], repoA);

    // Include a >70 KiB binary blob to exercise R2 SSE-C object storage alongside inline SQLite objects.
    const largeBlob = Buffer.alloc(72 * 1024);
    for (let i = 0; i < largeBlob.length; i++) {
      largeBlob[i] = (i * 31 + 17) & 0xff;
    }
    await writeFile(join(repoA, "README.md"), "# Flamingo Git Site\n", "utf8");
    await writeFile(join(repoA, "asset.bin"), largeBlob);
    await gitOk(["add", "-A"], repoA);
    await gitOk(["commit", "-m", "initial commit with large blob"], repoA);
    const commit1 = await gitOk(["rev-parse", "HEAD"], repoA);

    // Push to remote via modern Smart HTTP receive-pack.
    await gitOk(["push", "-u", "origin", "main"], repoA, owner.oauthToken);

    // Inspect Git status via MCP — deploy metadata is recorded automatically on push to main.
    const status1 = await owner.mcpCall<{
      gitUrl: string;
      head: string;
      refs: Array<{ name: string; oid: string }>;
      objectCount: number;
      deploy: { commit: string; ref: string } | null;
    }>("site_inspect", { siteId: emu.siteId, section: "git" });
    expect(status1.gitUrl).toBe(emu.gitUrl);
    expect(status1.head).toBe("refs/heads/main");
    expect(status1.refs).toEqual([{ name: "refs/heads/main", oid: commit1 }]);
    expect(status1.objectCount).toBeGreaterThanOrEqual(4); // commit + tree + 2 blobs
    expect(status1.deploy?.commit).toBe(commit1);
    expect(status1.deploy?.ref).toBe("refs/heads/main");

    // 2. Viewer (org member) can `git clone` and verify large R2-backed blob byte-for-byte...
    const repoViewer = join(work, "repo-viewer");
    await gitOk(["clone", emu.gitUrl, repoViewer], work, viewer.oauthToken);
    expect(await readFile(join(repoViewer, "README.md"), "utf8")).toBe("# Flamingo Git Site\n");
    expect(Buffer.compare(await readFile(join(repoViewer, "asset.bin")), largeBlob)).toBe(0);

    // ...but viewer CANNOT `git push` (rejected with 403 / permission denied).
    await writeFile(join(repoViewer, "README.md"), "# Unauthorized edit\n", "utf8");
    await gitOk(["add", "-A"], repoViewer);
    await gitOk(["commit", "-m", "viewer attempt"], repoViewer);
    const viewerPush = await runGit(["push", "origin", "main"], repoViewer, viewer.oauthToken);
    expect(viewerPush.code).not.toBe(0);

    // 3. Multi-developer concurrent edit & conflict resolution:
    // Alice clones commit1; owner commits commit2 and pushes; Alice commits divergent work and fails push until rebase!
    const repoAlice = join(work, "repo-alice");
    await gitOk(["clone", emu.gitUrl, repoAlice], work, alice.oauthToken);

    await writeFile(join(repoA, "owner.txt"), "from owner\n", "utf8");
    await gitOk(["add", "owner.txt"], repoA);
    await gitOk(["commit", "-m", "owner change"], repoA);
    const commit2 = await gitOk(["rev-parse", "HEAD"], repoA);
    await gitOk(["push", "origin", "main"], repoA, owner.oauthToken);

    await writeFile(join(repoAlice, "alice.txt"), "from alice\n", "utf8");
    await gitOk(["add", "alice.txt"], repoAlice);
    await gitOk(["commit", "-m", "alice divergent change"], repoAlice);
    const stalePush = await runGit(["push", "origin", "main"], repoAlice, alice.oauthToken);
    expect(stalePush.code).not.toBe(0);

    // Alice pulls with rebase (Protocol v2 incremental fetch with haves/wants!) and pushes cleanly.
    await gitOk(["pull", "--rebase", "origin", "main"], repoAlice, alice.oauthToken);
    const commit3 = await gitOk(["rev-parse", "HEAD"], repoAlice);
    await gitOk(["push", "origin", "main"], repoAlice, alice.oauthToken);

    // 4. Branch creation (with a >64 KiB R2-backed blob) and remote branch deletion triggering GC.
    const statusBeforeBranch = await owner.mcpCall<{ objectCount: number }>(
      "site_inspect",
      { siteId: emu.siteId, section: "git" },
    );
    await gitOk(["checkout", "-b", "feature/demo"], repoAlice);
    const featureLargeBlob = Buffer.alloc(70 * 1024);
    for (let i = 0; i < featureLargeBlob.length; i++) featureLargeBlob[i] = (i * 23 + 7) & 0xff;
    await writeFile(join(repoAlice, "feature.txt"), "branch file\n", "utf8");
    await writeFile(join(repoAlice, "feature-big.bin"), featureLargeBlob);
    await gitOk(["add", "feature.txt", "feature-big.bin"], repoAlice);
    await gitOk(["commit", "-m", "feature commit"], repoAlice);
    await gitOk(["push", "-u", "origin", "feature/demo"], repoAlice, alice.oauthToken);

    const statusWithBranch = await owner.mcpCall<{ refs: Array<{ name: string; oid: string }>; objectCount: number }>(
      "site_inspect",
      { siteId: emu.siteId, section: "git" },
    );
    expect(statusWithBranch.refs.map((r) => r.name)).toEqual(["refs/heads/feature/demo", "refs/heads/main"]);
    expect(statusWithBranch.objectCount).toBeGreaterThan(statusBeforeBranch.objectCount);

    await gitOk(["push", "origin", "--delete", "feature/demo"], repoAlice, alice.oauthToken);
    const statusAfterDelete = await owner.mcpCall<{ refs: Array<{ name: string; oid: string }>; objectCount: number }>(
      "site_inspect",
      { siteId: emu.siteId, section: "git" },
    );
    expect(statusAfterDelete.refs).toEqual([{ name: "refs/heads/main", oid: commit3 }]);
    expect(statusAfterDelete.objectCount).toBe(statusBeforeBranch.objectCount);

    // 5. A push to main is recorded as a deploy. CLI 0.7.0 pushes the files to serve to a ref of their own.
    const statusAfterPush3 = await owner.mcpCall<{
      deploy: { commit: string; ref: string } | null;
    }>("site_inspect", { siteId: emu.siteId, section: "git" });
    expect(statusAfterPush3.deploy?.commit).toBe(commit3);
    expect(statusAfterPush3.deploy?.ref).toBe("refs/heads/main");

    // A deploy of commit1, which does not contain commit3, is refused.
    const { buildGitTreeFromFiles, buildPackfile, concatBytes, createGitCommit, encodePktLine, FLUSH_PKT, ZERO_OID } =
      await import("@flamingo/core/git");
    const pushDeployRef = async (sourceCommit: string, force?: boolean) => {
      const files = new Map<string, string>([
        ["index.html", `<!doctype html><h1>${sourceCommit}</h1>`],
        [".flamingo-deploy.json", JSON.stringify({ sourceCommit, ...(force ? { force: true } : {}) })],
      ]);
      const built = buildGitTreeFromFiles(files);
      const c = createGitCommit({ tree: built.rootTreeOid, parents: [], message: `deploy ${sourceCommit}` });
      const pack = buildPackfile([...built.objects, c]);
      const body = concatBytes([encodePktLine(`${ZERO_OID} ${c.oid} refs/flamingo/deploy\0report-status\n`), FLUSH_PKT, pack]);
      const res = await fetch(`${emu.gitUrl}/git-receive-pack`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${owner.oauthToken}`,
          "Content-Type": "application/x-git-receive-pack-request",
        },
        body: new Uint8Array(body),
      });
      return res.text();
    };

    const staleDeployReply = await pushDeployRef(commit1);
    expect(staleDeployReply).toContain("ng refs/flamingo/deploy");
    expect(staleDeployReply).toContain("not an ancestor");

    // Forced, it goes live as a build. The ref it was pushed to is not kept.
    const forcedDeployReply = await pushDeployRef(commit1, true);
    expect(forcedDeployReply).toContain("ok refs/flamingo/deploy");
    const statusAfterForce = await owner.mcpCall<{
      refs: Array<{ name: string; oid: string }>;
      deploy: { commit: string | null; ref: string | null; buildId: string | null } | null;
    }>("site_inspect", { siteId: emu.siteId, section: "git" });
    expect(statusAfterForce.deploy).toMatchObject({ commit: commit1, ref: null, buildId: expect.any(String) });
    expect(statusAfterForce.refs).toEqual([{ name: "refs/heads/main", oid: commit3 }]);
    expect(commit2).toBeTruthy();

    // 6. Restart emulator on the same `dataDir` and verify full Git + R2 + deploy persistence!
    await emu.close();
    emulators.pop();

    emu = await startEmulator({ dataDir, port: 0, siteName: "git-site" });
    emulators.push(emu);
    const ownerAfterRestart = emu.asUser("owner");

    const repoAfterRestart = join(work, "repo-restarted");
    await gitOk(["clone", emu.gitUrl, repoAfterRestart], work, ownerAfterRestart.oauthToken);
    expect(await gitOk(["rev-parse", "HEAD"], repoAfterRestart)).toBe(commit3);
    expect(await readFile(join(repoAfterRestart, "owner.txt"), "utf8")).toBe("from owner\n");
    expect(await readFile(join(repoAfterRestart, "alice.txt"), "utf8")).toBe("from alice\n");
    expect(Buffer.compare(await readFile(join(repoAfterRestart, "asset.bin")), largeBlob)).toBe(0);

    const statusAfterRestart = await ownerAfterRestart.mcpCall<{
      deploy: { commit: string } | null;
    }>("site_inspect", { siteId: emu.siteId, section: "git" });
    expect(statusAfterRestart.deploy?.commit).toBe(commit1);
  });

  it("compiles the app in a commit, and refuses one that does not compile with every error in Git's own output", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flamingo-git-app-"));
    dirs.push(dir);
    const project = join(dir, "project");
    const emulator = await startEmulator({ dataDir: join(dir, "data"), port: 0 });
    emulators.push(emulator);
    const token = emulator.asUser("owner").oauthToken;
    const push = async (files: Record<string, string>) => {
      await mkdir(join(project, "site"), { recursive: true });
      for (const [path, text] of Object.entries(files)) await writeFile(join(project, path), text);
      await gitOk(["add", "-A"], project);
      await gitOk(["commit", "-m", "app"], project);
      return runGit(["push", emulator.gitUrl, "main"], project, token);
    };
    const servedPage = async () => {
      const shell = await (await fetch(emulator.siteUrl)).text();
      return (await fetch(new URL(/data-src="([^"]+)"/.exec(shell)![1]!, emulator.url))).text();
    };
    await gitOk(["init", "-b", "main", project], dir);

    const good = await push({ "flamingo.jsonc": `{ "name": "app" }`, "site/app.jsx": "export default () => <p>One</p>;\n" });
    expect(good.code, good.stderr).toBe(0);
    const before = await servedPage();
    expect(before).toMatch(/import App from "[^"]+\/app\.jsx"/);

    const bad = await push({ "site/app.jsx": "export default () => <p>;\n", "site/row.jsx": "const = 1;\n" });
    expect(bad.code).not.toBe(0);
    expect(bad.stderr).toMatch(/remote: site\/app\.jsx:1:\d+: /);
    expect(bad.stderr).toMatch(/remote: site\/row\.jsx:1:\d+: /);
    expect(await servedPage()).toContain("/app.jsx");
  });
});
