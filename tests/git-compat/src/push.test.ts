import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectSameClone, expectSameLsRemote, expectSamePush } from "./compare.ts";
import { git } from "./git.ts";
import { commit, lines, noise } from "./history.ts";
import { remoteGit, ServerPair, type RepoPair } from "./servers.ts";

let servers: ServerPair;
let pair: RepoPair;
let work: string;
const main = "refs/heads/main";

beforeAll(async () => {
  servers = await ServerPair.start();
});
afterAll(() => servers?.close());

/** Both servers with one commit on `main`, and the bare repository it came from. */
async function start(): Promise<void> {
  pair = await servers.createRepos();
  work = await servers.workspace.initRepo("work.git", ["--bare"]);
  await commit(work, { ref: main, message: "0\n", files: [{ path: "f", content: lines(3_000) }] });
  await expectSamePush(pair, work, [`${main}:${main}`]);
}

async function expectSameRepos(): Promise<void> {
  await expectSameLsRemote(pair, ["--symref", ""]);
  await expectSameClone(servers, pair);
}

describe("pushing", () => {
  it("fast-forwards, refuses to rewrite without force, and rewrites with it", async () => {
    await start();
    const old = await git(work, ["rev-parse", main]);
    await commit(work, { ref: main, parents: [main], message: "1\n", files: [{ path: "f", content: lines(3_000, 7) }] });
    expect((await expectSamePush(pair, work, [main])).ok).toBe(true);
    await commit(work, { ref: main, parents: [old], message: "2\n", files: [{ path: "f", content: lines(3_000, 8) }] });
    expect((await expectSamePush(pair, work, [main])).ok).toBe(false);
    expect((await expectSamePush(pair, work, [`--force-with-lease=${main}:${old}`, main])).ok).toBe(false);
    expect((await expectSamePush(pair, work, ["--force", main])).ok).toBe(true);
    await expectSameRepos();
  });

  it("creates, moves and deletes several refs at once", async () => {
    await start();
    await commit(work, { ref: "refs/heads/a", parents: [main], message: "a\n", files: [{ path: "a", content: "a" }] });
    await commit(work, { ref: "refs/heads/b", parents: [main], message: "b\n", files: [{ path: "b", content: "b" }] });
    await git(work, ["tag", "-a", "-m", "v1", "v1", "a"]);
    await expectSamePush(pair, work, ["a", "b", "v1", "a:refs/custom/place"]);
    await expectSamePush(pair, work, [":a", "+b:v1", "main:c"]);
    await expectSamePush(pair, work, ["--delete", "refs/custom/place", "v1"]);
    await expectSamePush(pair, work, ["--delete", "missing"]);
    await expectSameRepos();
    await expectSamePush(pair, work, ["--mirror"]);
    await expectSamePush(pair, work, ["--delete", "main"]);
    await expectSameLsRemote(pair, [""]);
  });

  it("applies an atomic push whole or not at all", async () => {
    await start();
    const base = await git(work, ["rev-parse", main]);
    await commit(work, { ref: main, parents: [main], message: "1\n" });
    await expectSamePush(pair, work, [main]);
    await commit(work, { ref: "refs/heads/new", parents: [base], message: "new\n" });
    expect((await expectSamePush(pair, work, ["--atomic", "new", "new:main"])).ok).toBe(false);
    await expectSameRepos();
    expect((await expectSamePush(pair, work, ["--atomic", "new", "+new:main"])).ok).toBe(true);
    await expectSameRepos();
  });

  it("pushes with --follow-tags, notes and set-upstream-free refspecs", async () => {
    await start();
    await commit(work, { ref: main, parents: [main], message: "1\n" });
    await git(work, ["tag", "-a", "-m", "v1", "v1", main]);
    await git(work, ["tag", "light", main]);
    await git(work, ["notes", "add", "-m", "note", main]);
    await expectSamePush(pair, work, ["--follow-tags", main]);
    await expectSamePush(pair, work, ["refs/notes/*:refs/notes/*"]);
    await expectSamePush(pair, work, ["--tags"]);
    await expectSameRepos();
  });

  it.each([
    ["thin packs", ["--thin"], {}],
    ["self-contained packs", ["--no-thin"], {}],
    ["deltas against object IDs", [], { "repack.useDeltaBaseOffset": "false" }],
    ["deep delta chains", [], { "pack.depth": "250", "pack.window": "250" }],
    ["no compression", [], { "pack.compression": "0" }],
    ["requests sent in chunks", [], { "http.postBuffer": "65536" }],
  ])("takes %s", async (_, args, config) => {
    await start();
    for (let i = 0; i < 30; i++) {
      await commit(work, { ref: main, parents: [main], message: `${i}\n`, files: [{ path: "f", content: lines(3_000, i * 50) }] });
    }
    await commit(work, { ref: main, parents: [main], message: "big\n", files: [{ path: "big", content: noise(1_500_000, 1) }] });
    for (const [key, value] of Object.entries(config)) await git(work, ["config", key, value]);
    expect((await expectSamePush(pair, work, [...args, main])).ok).toBe(true);
    await expectSameRepos();
  });

  it("refuses refs that no clone could hold side by side", async () => {
    await start();
    await expectSamePush(pair, work, ["main:refs/heads/dir/file"]);
    expect((await expectSamePush(pair, work, ["main:refs/heads/dir"])).ok).toBe(false);
    expect((await expectSamePush(pair, work, ["main:refs/heads/dir/file/deeper"])).ok).toBe(false);
    await expectSameRepos();
  });

  it("refuses to point a branch at anything but a commit", async () => {
    await start();
    await git(work, ["tag", "-a", "-m", "v1", "v1", main]);
    const push = (source: string, ref: string) => expectSamePush(pair, work, [`${source}:${ref}`]);
    expect((await push("main^{tree}", "refs/heads/tree")).ok).toBe(false);
    expect((await push("main:f", "refs/heads/blob")).ok).toBe(false);
    expect((await push("refs/tags/v1", "refs/heads/tag")).ok).toBe(false);
    expect((await push("main^{tree}", "refs/tags/tree")).ok).toBe(true);
    await expectSameRepos();
  });

  it("takes any branch name Git allows", async () => {
    await start();
    const names = ["@", "a.b", "x./y", "-dash", "#1", "quote'", "ideographic\u3000space", "no\u00a0break", "\ufeffbom", "🦩", "a!b%c$d&e(f)", "x".repeat(200)];
    for (const name of names) await git(work, ["update-ref", `refs/heads/${name}`, main]);
    expect((await expectSamePush(pair, work, ["refs/heads/*:refs/heads/*"])).ok).toBe(true);
    await expectSameRepos();
  });

  it("takes a push from a shallow clone only when the server has the rest of the history", async () => {
    await start();
    for (let i = 0; i < 3; i++) await commit(work, { ref: main, parents: [main], message: `${i}\n` });
    await expectSamePush(pair, work, [main]);
    const shallow = servers.workspace.path("shallow.git");
    await remoteGit(pair.reference, "/", ["clone", "--quiet", "--bare", "--depth", "1", pair.reference.url, shallow]);
    await commit(shallow, { ref: main, parents: [main], message: "from shallow\n", files: [{ path: "s", content: "s" }] });
    expect((await expectSamePush(pair, shallow, [main])).ok).toBe(true);
    await expectSameRepos();

    const elsewhere = await servers.createRepos();
    const refused = await expectSamePush(elsewhere, shallow, [main]);
    expect(refused.ok).toBe(false);
    expect(refused.output).toContain("shallow update not allowed");
    await expectSameLsRemote(elsewhere, [""]);
  });
});
