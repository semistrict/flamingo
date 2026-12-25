import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectSameClone, expectSameContents, expectSameLsRemote, expectSamePush } from "./compare.ts";
import { git } from "./git.ts";
import { commit, createKitchenSink, lines, readContents } from "./history.ts";
import { onBoth, PROTOCOLS, remoteGit, runRemoteGit, ServerPair, type RepoPair } from "./servers.ts";

let servers: ServerPair;
/** The local repository both servers were given, and never changed after. */
let source: string;
let pair: RepoPair;

beforeAll(async () => {
  servers = await ServerPair.start();
  source = await servers.workspace.initRepo("source.git", ["--bare"]);
  await createKitchenSink(source);
  pair = await servers.createRepos();
  await expectSamePush(pair, source, ["--mirror"]);
});
afterAll(() => servers?.close());

describe.each(PROTOCOLS)("reading over protocol v%s", (protocol) => {
  it("clones an empty repository", async () => {
    const empty = await servers.createRepos();
    const dirs = await expectSameClone(servers, empty, [], protocol);
    const heads = await Promise.all([dirs.reference, dirs.flamingo].map((dir) => git(dir, ["symbolic-ref", "HEAD"])));
    expect(heads).toEqual(["refs/heads/main", "refs/heads/main"]);
  });

  it("mirrors every kind of ref and object unchanged", async () => {
    const dirs = await expectSameClone(servers, pair, ["--mirror"], protocol);
    const [mirrored, original] = await Promise.all([readContents(dirs.flamingo), readContents(source)]);
    expect(mirrored).toEqual(original);
  });

  it.each([
    ["a work tree", []],
    ["one branch and its tags", ["--single-branch"]],
    ["another branch", ["--branch", "feature/one"]],
    ["one other branch", ["--single-branch", "--branch", "feature/two"]],
    ["an annotated tag", ["--branch", "nested"]],
    ["one tag", ["--single-branch", "--branch", "annotated"]],
    ["no tags", ["--no-tags"]],
    ["blobs on demand", ["--no-checkout", "--filter=blob:none", "--config", "remote.origin.promisor=false"]],
  ])("clones %s", async (_, args) => {
    const dirs = await expectSameClone(servers, pair, args, protocol);
    if (!args.includes("--no-checkout")) {
      expect(await git(dirs.flamingo, ["status", "--porcelain"])).toBe("");
    }
  });

  it.each([
    [[""]],
    [["--symref", ""]],
    [["--heads", ""]],
    [["--tags", ""]],
    [["--refs", ""]],
    [["HEAD"]],
    [["refs/heads/feature/*"]],
    [["annotated*"]],
    [["--exit-code", "refs/heads/none"]],
  ])("lists refs: ls-remote %j", async (args) => {
    await expectSameLsRemote(pair, args, protocol);
  });

  it("fetches only what is new, with the tags that point into it", async () => {
    const own = await servers.createRepos();
    const work = await servers.workspace.initRepo("work.git", ["--bare"]);
    const main = "refs/heads/main";
    await commit(work, { ref: main, message: "0\n", files: [{ path: "f", content: lines(500) }] });
    await expectSamePush(own, work, ["--mirror"], protocol);
    const dirs = await expectSameClone(servers, own, [], protocol);

    for (let i = 1; i <= 3; i++) {
      await commit(work, { ref: main, parents: [main], message: `${i}\n`, files: [{ path: "f", content: lines(500, i) }] });
      await git(work, ["tag", "-a", "-m", `v${i}`, `v${i}`, main]);
      await git(work, ["tag", `light${i}`, main]);
    }
    await commit(work, { ref: "refs/heads/side", parents: [`${main}~2`], message: "side\n", files: [{ path: "g", content: "g" }] });
    await expectSamePush(own, work, ["--mirror"], protocol);
    await onBoth(own, (repo, name) => remoteGit(repo, dirs[name], ["fetch", "--quiet", "origin", "refs/heads/main:refs/remotes/origin/main"], { protocol }));
    await expectSameContents(dirs);
    expect(await git(dirs.flamingo, ["tag"])).toBe("light1\nlight2\nlight3\nv1\nv2\nv3");

    await git(work, ["update-ref", "-d", "refs/heads/side"]);
    await git(work, ["tag", "-d", "v2"]);
    await commit(work, { ref: main, parents: [`${main}~1`], message: "rewritten\n", files: [{ path: "h", content: "h" }] });
    await expectSamePush(own, work, ["--mirror"], protocol);
    await onBoth(own, (repo, name) => remoteGit(repo, dirs[name], ["fetch", "--quiet", "--prune", "--prune-tags", "--force", "--tags", "origin"], { protocol }));
    await expectSameContents(dirs);
  });

  it("negotiates from a clone with hundreds of commits the server has never seen", async () => {
    const own = await servers.createRepos();
    const work = await servers.workspace.initRepo("work.git", ["--bare"]);
    const main = "refs/heads/main";
    await commit(work, { ref: main, message: "base\n", files: [{ path: "f", content: "base" }] });
    await expectSamePush(own, work, ["--mirror"], protocol);
    const dirs = await expectSameClone(servers, own, ["--bare"], protocol);
    // Enough unknown commits for several rounds of `have` lines, and a gzipped request.
    const unpushed = Array.from({ length: 600 }, (_, i) =>
      `commit refs/heads/local\ncommitter L <l@example.test> ${1700000000 + i} +0000\ndata 6\nlocal\n${i === 0 ? "from refs/heads/main^0\n" : ""}\n`,
    ).join("");
    await Promise.all([dirs.reference, dirs.flamingo].map((dir) => git(dir, ["fast-import", "--quiet"], { input: unpushed })));
    await commit(work, { ref: main, parents: [main], message: "new\n", files: [{ path: "f", content: "new" }] });
    await expectSamePush(own, work, ["--mirror"], protocol);
    await onBoth(own, (repo, name) => remoteGit(repo, dirs[name], ["fetch", "--quiet", repo.url, "+main:main"], { protocol }));
    await expectSameContents(dirs);
  });

  it("refuses a shallow clone, which it does not support, with Git's own words", async () => {
    const dir = servers.workspace.path("shallow");
    const result = await runRemoteGit(pair.flamingo, "/", ["clone", "--depth", "1", pair.flamingo.url, dir], { protocol });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/does not support shallow/);
  });

  it("agrees on which commits may be asked for by ID", async () => {
    const reachable = await git(source, ["rev-parse", "refs/heads/main~3"]);
    const results = await onBoth(pair, async (repo, name) => {
      const dir = await servers.workspace.initRepo(`${name}-by-id`, ["--bare"]);
      return (await runRemoteGit(repo, dir, ["fetch", "--quiet", repo.url, `${reachable}:refs/heads/got`], { protocol })).code;
    });
    expect(results.flamingo).toBe(results.reference);
  });
});
