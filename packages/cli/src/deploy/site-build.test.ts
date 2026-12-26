import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runGit } from "../git/run-git.ts";
import type { GitStatusInfo } from "../git/site-repo.ts";
import { loadProject } from "../project/load.ts";
import { planSiteBuild } from "./site-build.ts";

const MAIN = "refs/heads/main";
let repoDir: string;

beforeEach(async () => {
  repoDir = await mkdtemp(join(tmpdir(), "flamingo-plan-build-"));
  await git("init", "-b", "main");
});
afterEach(async () => {
  await rm(repoDir, { recursive: true, force: true });
});

async function git(...args: string[]): Promise<string> {
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false"];
  const res = await runGit([...identity, ...args], { cwd: repoDir });
  if (res.code !== 0) throw new Error(res.stderr);
  return res.stdout.trim();
}

async function write(files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(repoDir, path)), { recursive: true });
    await writeFile(join(repoDir, path), content);
  }
}

async function commitAll(): Promise<string> {
  await git("add", "-A");
  await git("commit", "-m", "change");
  return git("rev-parse", "HEAD");
}

const manifest = (site: object) => JSON.stringify({ name: "p", site });
type Repo = Pick<GitStatusInfo, "head" | "refs" | "deploy">;
const repoWith = (refs: Record<string, string>, buildId: string | null = null, deployed = "c".repeat(40)): Repo => ({
  head: MAIN,
  refs: Object.entries(refs).map(([name, oid]) => ({ name, oid })),
  deploy: { commit: deployed, ref: buildId ? null : MAIN, buildId, deployedAt: "", deployedBy: null },
});

async function plan(options: { dir?: string; pushRef?: string | null; repo?: Repo | null } = {}) {
  return planSiteBuild(await loadProject(join(repoDir, options.dir ?? "")), {
    commit: await git("rev-parse", "HEAD"),
    pushRef: options.pushRef === undefined ? MAIN : options.pushRef,
    repo: options.repo ?? null,
  });
}

describe("planSiteBuild", () => {
  it("uploads nothing when the pushed commit holds the site", async () => {
    await write({ "flamingo.jsonc": manifest({ dir: "web" }), "web/index.html": "hi", "web/ä b/c.html": "sub" });
    await commitAll();
    expect(await plan()).toBeNull();
  });

  it("uploads the site directory and its settings when site.build is set, committed or not", async () => {
    await write({ "flamingo.jsonc": manifest({ build: "true", spa: false, redirects: { "/a": "/b" } }), "site/index.html": "hi" });
    await commitAll();
    expect(await plan()).toMatchObject({
      reason: "site.build is set",
      files: [{ path: "index.html" }],
      settings: { spa: false, redirects: { "/a": "/b" } },
    });
  });

  describe("for an app", () => {
    const app = { "site/app.jsx": `import { Row } from "./row";\nexport default () => <Row />;\n`, "site/row.jsx": "export const Row = () => <p>1</p>;\n" };

    it("uploads what it is built to, which the push puts live", async () => {
      await write({ "flamingo.jsonc": manifest({ hideChrome: true }), ...app });
      await commitAll();
      const build = (await plan())!;
      expect(build).toMatchObject({
        reason: "app.jsx is an app",
        forPush: true,
        settings: { hideChrome: true, app: { entry: expect.stringMatching(/^assets\/app-.*\.js$/) } },
      });
      expect(build.files.map(({ bytes }) => new TextDecoder().decode(bytes)).join()).not.toContain("<p>");
    });

    it("has it published when the push does not move the branch the site is served from", async () => {
      await write({ "flamingo.jsonc": "{}", ...app });
      const commit = await commitAll();
      expect(await plan({ pushRef: null })).toMatchObject({ forPush: false });
      expect(await plan({ pushRef: "refs/heads/topic", repo: repoWith({ [MAIN]: "b".repeat(40) }) })).toMatchObject({ forPush: false });
      expect(await plan({ repo: repoWith({ [MAIN]: commit }) })).toMatchObject({ forPush: false });
    });

    it("says what is wrong, and where", async () => {
      await write({ "flamingo.jsonc": "{}", ...app, "site/row.jsx": "export const Row = () => <p>;\n" });
      await commitAll();
      const message = expect.stringMatching(/cannot be built:\n {2}site\/row\.jsx:1:\d+: /);
      await expect(plan({ pushRef: null })).rejects.toMatchObject({ code: "INVALID_QUERY", message });
    });

    it("leaves an app.jsx that site.build wrote as it is", async () => {
      await write({ "flamingo.jsonc": manifest({ build: "true" }), "site/app.jsx": "as it is" });
      await commitAll();
      const build = (await plan())!;
      expect(build.settings.app).toBeUndefined();
      expect(new TextDecoder().decode(build.files[0]!.bytes)).toBe("as it is");
    });
  });

  it("refuses a site.build that wrote nothing", async () => {
    await write({ "flamingo.jsonc": manifest({ build: "true" }), "site/.gitkeep": "" });
    await commitAll();
    await expect(plan()).rejects.toMatchObject({ code: "INVALID_QUERY", message: expect.stringContaining("left no files") });
  });

  it("uploads nothing for a project without site files", async () => {
    await write({ "flamingo.jsonc": "{}" });
    await commitAll();
    expect(await plan({ pushRef: null })).toBeNull();
  });

  describe("by where the commit goes", () => {
    beforeEach(async () => {
      await write({ "flamingo.jsonc": manifest({}), "site/index.html": "hi" });
      await commitAll();
    });

    it("uploads when the commit is not pushed", async () => {
      expect(await plan({ pushRef: null })).toMatchObject({ reason: "the commit is not pushed" });
    });

    it("uploads when it goes to a branch the site is not served from", async () => {
      const reason = expect.stringContaining("served from refs/heads/main");
      expect(await plan({ pushRef: "refs/heads/topic", repo: repoWith({ [MAIN]: "b".repeat(40) }) })).toMatchObject({ reason });
      expect(await plan({ pushRef: "refs/tags/v1" })).toMatchObject({ reason });
    });

    it("uploads nothing for the first branch of an empty repository, or the HEAD of one without main", async () => {
      expect(await plan({ pushRef: "refs/heads/trunk", repo: repoWith({}) })).toBeNull();
      const trunk = { ...repoWith({ "refs/heads/trunk": "b".repeat(40) }), head: "refs/heads/trunk" };
      expect(await plan({ pushRef: "refs/heads/trunk", repo: trunk })).toBeNull();
      expect(await plan({ pushRef: "refs/heads/topic", repo: trunk })).not.toBeNull();
    });

    it("uploads when the push has nothing to move, and something else is live", async () => {
      const commit = await git("rev-parse", "HEAD");
      const reason = expect.stringContaining("serves something else");
      expect(await plan({ repo: repoWith({ [MAIN]: commit }, "bld_1", commit) })).toMatchObject({ reason });
      // The branch moved for a build that never came: the site still serves the commit before it.
      expect(await plan({ repo: repoWith({ [MAIN]: commit }) })).toMatchObject({ reason });
      expect(await plan({ repo: { ...repoWith({ [MAIN]: commit }), deploy: null } })).toMatchObject({ reason });
      expect(await plan({ repo: repoWith({ [MAIN]: commit }, null, commit) })).toBeNull();
      expect(await plan({ repo: repoWith({ [MAIN]: "b".repeat(40) }, "bld_1") })).toBeNull();
    });
  });

  it("uploads for a site.dir with '..', which the site does not resolve in Git", async () => {
    await write({ "flamingo.jsonc": manifest({ dir: "x/../web" }), "web/index.html": "hi" });
    await commitAll();
    expect(await plan()).toMatchObject({ reason: expect.stringContaining("x/../web") });
    await write({ "flamingo.jsonc": manifest({ dir: "./web/" }) });
    await commitAll();
    expect(await plan()).toBeNull();
  });

  it("leaves the project's own files out of a site.dir of '.', in Git and in a build", async () => {
    await write({ "flamingo.jsonc": manifest({ dir: "." }), "flamingo.rules": "", "bindings/a.ts": "export default class A {}", "index.html": "hi", "docs/flamingo.jsonc": "{}" });
    await commitAll();
    expect(await plan()).toBeNull();
    expect(await plan({ pushRef: null })).toMatchObject({ files: [{ path: "docs/flamingo.jsonc" }, { path: "index.html" }] });
  });

  it("uploads for a project in a subdirectory of its repository", async () => {
    await write({ "app/flamingo.jsonc": manifest({}), "app/site/index.html": "hi" });
    await commitAll();
    expect(await plan({ dir: "app" })).toMatchObject({ reason: "the project is not at the top of its Git repository" });
  });

  describe("by what the commit holds", () => {
    beforeEach(async () => {
      await write({
        ".gitignore": "site/generated.js\n",
        "flamingo.jsonc": manifest({ ignore: ["*.map"] }),
        "site/index.html": "hi",
        "site/about.html": "about",
      });
      await commitAll();
    });

    const differs = { reason: "the site directory differs from the commit" };

    it.each([
      ["a changed file", () => write({ "site/index.html": "changed" })],
      ["an untracked file", () => write({ "site/new.html": "new" })],
      ["a file Git ignores", () => write({ "site/generated.js": "1" })],
      ["a deleted file", () => rm(join(repoDir, "site/about.html"))],
    ])("uploads for %s", async (_, change) => {
      await change();
      expect(await plan()).toMatchObject(differs);
    });

    it("uploads for a committed symbolic link, which a site leaves out", async () => {
      await symlink("index.html", join(repoDir, "site/link.html"));
      await commitAll();
      expect(await plan()).toMatchObject({ ...differs, files: [{ path: "about.html" }, { path: "index.html" }] });
    });

    it("uploads for settings that are not committed", async () => {
      await write({ "flamingo.jsonc": manifest({ ignore: ["*.map"], spa: false }) });
      expect(await plan()).toMatchObject({ reason: "flamingo.jsonc differs from the commit", settings: { spa: false } });
    });

    it("uploads nothing for changes a site leaves out, or elsewhere in the project", async () => {
      await write({ "site/app.js.map": "{}", "site/.env": "X=1", "notes.txt": "n" });
      expect(await plan()).toBeNull();
    });
  });
});
