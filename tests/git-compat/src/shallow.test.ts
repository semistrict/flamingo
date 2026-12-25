import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectSameClone, expectSameContents, expectSamePush } from "./compare.ts";
import { git } from "./git.ts";
import { commit, readContents, START_TIME } from "./history.ts";
import { onBoth, PROTOCOLS, remoteGit, runRemoteGit, ServerPair, type RepoPair } from "./servers.ts";

const MAIN = "refs/heads/main";
const SIDE = "refs/heads/side";

let servers: ServerPair;
/** The local repository `pair` was given, and never changed after. */
let source: string;
let pair: RepoPair;

/**
 * Commits a minute apart, `side` merged into `main` once, and tags on the way:
 *
 *     m0 ─ m1 ─ m2 ─ m3 ─ m4 ─ merge ─ m6 ─ m7    main
 *     v0    └─ s0 ─ s1 ─ s2 ─┘─ s3               side
 *                    v1
 */
async function createForkedHistory(repo: string): Promise<void> {
  let minute = 0;
  const add = (ref: string, name: string, parents: readonly string[]) =>
    commit(repo, { ref, parents, message: `${name}\n`, time: START_TIME + 60 * minute++, files: [{ path: name, content: name }] });

  await add(MAIN, "m0", []);
  await git(repo, ["tag", "v0", MAIN]);
  await add(MAIN, "m1", [MAIN]);
  await add(SIDE, "s0", [MAIN]);
  for (const name of ["m2", "m3"]) await add(MAIN, name, [MAIN]);
  await add(SIDE, "s1", [SIDE]);
  await git(repo, ["tag", "-a", "-m", "v1", "v1", SIDE]);
  await add(SIDE, "s2", [SIDE]);
  await add(MAIN, "m4", [MAIN]);
  await add(MAIN, "merge", [MAIN, SIDE]);
  await add(SIDE, "s3", [SIDE]);
  for (const name of ["m6", "m7"]) await add(MAIN, name, [MAIN]);
}

beforeAll(async () => {
  servers = await ServerPair.start();
  source = await servers.workspace.initRepo("source.git", ["--bare"]);
  await createForkedHistory(source);
  pair = await servers.createRepos();
  await expectSamePush(pair, source, ["--mirror"]);
});
afterAll(() => servers?.close());

const minute = (n: number): string => String(START_TIME + 60 * n);

describe.each(PROTOCOLS)("shallow clones over protocol v%s", (protocol) => {
  /** Fetch into both clones and require the same objects and the same boundary. */
  async function fetchBoth(from: RepoPair, dirs: { reference: string; flamingo: string }, args: readonly string[]): Promise<void> {
    await onBoth(from, (repo, name) => remoteGit(repo, dirs[name], ["fetch", "--quiet", "origin", ...args], { protocol }));
    await expectSameContents(dirs);
  }

  it("gets the last commit alone with --depth 1", async () => {
    const { flamingo } = await expectSameClone(servers, pair, ["--depth", "1"], protocol);
    expect(await git(flamingo, ["log", "--format=%s"])).toBe("m7");
    expect(await git(flamingo, ["status", "--porcelain"])).toBe("");
    expect((await readContents(flamingo)).shallow).toEqual([await git(source, ["rev-parse", MAIN])]);
  });

  it.each([
    [["--depth", "3"]],
    [["--depth", "4"]],
    [["--depth", "4", "--no-single-branch"]],
    // Exactly to the first commit, and past it.
    [["--depth", "8", "--no-single-branch"]],
    [["--depth", "100"]],
    [["--depth", "2", "--branch", "v1"]],
    [["--depth", "2", "--mirror"]],
    [["--shallow-since", minute(5)]],
    [["--shallow-since", minute(5), "--no-single-branch"]],
    // Among others the tags, which are older: they come with their history.
    [["--shallow-since", minute(5), "--mirror"]],
    [["--shallow-exclude", "v0"]],
    [["--shallow-exclude", "v1"]],
    [["--shallow-exclude", "refs/tags/v1", "--shallow-since", minute(2)]],
    [["--shallow-exclude", "side", "--no-single-branch"]],
  ])("clones with %j", async (args) => {
    await expectSameClone(servers, pair, args, protocol);
  });

  it.each([
    [["--depth", "1"], ["--deepen=1"], ["--deepen=2"], ["--unshallow"]],
    [["--depth", "2"], ["--depth=5"], ["--depth=1"], ["--depth=3"], ["--unshallow"]],
    [["--depth", "4", "--no-single-branch"], ["--depth=2"], ["--depth=6"]],
    [["--shallow-since", minute(8)], [`--shallow-since=${minute(3)}`], ["--shallow-exclude=v0"], ["--unshallow"]],
    [["--depth", "3"], ["--shallow-exclude=v1"], ["--depth=2147483647"]],
    // A complete clone has nothing to deepen, and stays complete.
    [[], ["--deepen=1"], ["--depth=1"], ["--depth=4"], ["--unshallow"]],
  ])("clones with %j, then fetches with %j, %j…", async (cloneArgs, ...fetches) => {
    const dirs = await expectSameClone(servers, pair, cloneArgs, protocol);
    for (const args of fetches) await fetchBoth(pair, dirs, args);
  });

  it("keeps its boundary through later fetches, whatever the new commits build on", async () => {
    const own = await servers.createRepos();
    const work = await servers.workspace.initRepo("work.git", ["--bare"]);
    await createForkedHistory(work);
    await expectSamePush(own, work, ["--mirror"], protocol);
    const dirs = await expectSameClone(servers, own, ["--depth", "2", "--no-single-branch"], protocol);
    const { shallow } = await readContents(dirs.flamingo);

    await commit(work, { ref: MAIN, parents: [MAIN], message: "next\n", files: [{ path: "next", content: "next" }] });
    await expectSamePush(own, work, ["--mirror"], protocol);
    await fetchBoth(own, dirs, []);
    expect((await readContents(dirs.flamingo)).shallow).toEqual(shallow);

    // On commits the clone was cut off from: their history has to come along, or the clone breaks.
    await commit(work, { ref: "refs/heads/late", parents: ["v0"], message: "late\n", files: [{ path: "late", content: "late" }] });
    await commit(work, { ref: MAIN, parents: [MAIN, "refs/heads/late", "v1"], message: "merge late\n" });
    await expectSamePush(own, work, ["--mirror"], protocol);
    await fetchBoth(own, dirs, []);
    await fetchBoth(own, dirs, ["--depth=1"]);
    await fetchBoth(own, dirs, ["--unshallow"]);
    expect((await readContents(dirs.flamingo)).shallow).toEqual([]);
  });

  it("negotiates a new depth with a clone that has much to say", async () => {
    const dirs = await expectSameClone(servers, pair, ["--depth", "2"], protocol);
    // Enough commits for several rounds of `have` lines, each answered with the boundary over v0.
    const unpushed = Array.from({ length: 600 }, (_, i) =>
      `commit refs/heads/local\ncommitter L <l@example.test> ${START_TIME + 10_000 + i} +0000\ndata 6\nlocal\n${i === 0 ? "from refs/heads/main^0\n" : ""}\n`,
    ).join("");
    await Promise.all([dirs.reference, dirs.flamingo].map((dir) => git(dir, ["fast-import", "--quiet"], { input: unpushed })));
    await fetchBoth(pair, dirs, ["--depth=4", "+refs/heads/*:refs/remotes/origin/*"]);
    await fetchBoth(pair, dirs, ["--unshallow"]);
  });

  it.each([
    ["no commit is that new", ["--shallow-since", minute(1_000)]],
    ["there is no such ref", ["--shallow-exclude", "nothing"]],
    ["everything is excluded", ["--shallow-exclude", "main"]],
  ])("refuses when %s", async (_, args) => {
    const codes = await onBoth(pair, async (repo, name) => {
      const dir = servers.workspace.path(`${name}-refused`);
      return (await runRemoteGit(repo, "/", ["clone", "--quiet", ...args, repo.url, dir], { protocol })).code;
    });
    expect(codes).toEqual({ reference: 128, flamingo: 128 });
  });
});
