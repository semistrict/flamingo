import { describe, expect, it } from "vitest";
import { createGitCommit, hashGitObject, type GitObject, type GitObjectReader } from "./objects.ts";
import { isCommitReachable, parseCommitDetails, readCommit, walkHistory } from "./history.ts";

const TREE = "a".repeat(40);

/** A repository of commits, made one after another with `commit`. */
function repository() {
  const objects = new Map<string, GitObject>();
  const store: GitObjectReader = { readObject: async (oid) => objects.get(oid) ?? null };
  const put = (type: GitObject["type"], text: string): string => {
    const content = new TextEncoder().encode(text);
    const oid = hashGitObject(type, content);
    objects.set(oid, { oid, type, content });
    return oid;
  };
  const commit = (message: string, timestampSec: number, parents: string[] = []): string => {
    const object = createGitCommit({ tree: TREE, parents, message, timestampSec });
    objects.set(object.oid, object);
    return object.oid;
  };
  const log = async (root: string): Promise<string[]> => {
    const messages: string[] = [];
    for await (const { message } of walkHistory(store, root)) messages.push(message);
    return messages;
  };
  return { objects, store, put, commit, log };
}

describe("commit details", () => {
  it("reads who, when and the whole message, with the time in UTC", () => {
    const content = new TextEncoder().encode(
      [
        `tree ${TREE}`,
        `parent ${"b".repeat(40)}`,
        "author Ada Lovelace <ada@example.test> 1700000000 +0530",
        "committer CI <> 1700000060 +0000",
        "",
        "Add the engine",
        "",
        "It has\n\ntwo paragraphs.",
        "",
      ].join("\n"),
    );
    expect(parseCommitDetails({ oid: "c".repeat(40), content })).toEqual({
      oid: "c".repeat(40),
      tree: TREE,
      parents: ["b".repeat(40)],
      author: { name: "Ada Lovelace", email: "ada@example.test", date: "2023-11-14T22:13:20.000Z" },
      committer: { name: "CI", email: "", date: "2023-11-14T22:14:20.000Z" },
      message: "Add the engine\n\nIt has\n\ntwo paragraphs.",
    });
  });

  it("reads commits with malformed people, dates or no message", () => {
    const content = new TextEncoder().encode(`tree ${TREE}\nauthor nobody\ncommitter X <x@y> 99999999999999999 +0000`);
    expect(parseCommitDetails({ oid: "c".repeat(40), content })).toMatchObject({
      author: { name: "nobody", email: "", date: null },
      committer: { name: "X", email: "x@y", date: null },
      message: "",
    });
  });

  it("follows annotated tags to their commit, and finds none for other objects", async () => {
    const repo = repository();
    const commit = repo.commit("Release", 1);
    const tag = repo.put("tag", `object ${commit}\ntype commit\ntag v1\n\nv1\n`);
    const tagOfTag = repo.put("tag", `object ${tag}\ntype tag\ntag latest\n\nlatest\n`);
    const blob = repo.put("blob", "text");
    expect((await readCommit(repo.store, tagOfTag))?.oid).toBe(commit);
    expect(await readCommit(repo.store, blob)).toBeNull();
    expect(await readCommit(repo.store, "f".repeat(40))).toBeNull();
  });
});

describe("walking history", () => {
  it("lists both sides of a merge newest first, each commit once", async () => {
    const repo = repository();
    const root = repo.commit("root", 100);
    const left = repo.commit("left", 200, [root]);
    const right = repo.commit("right", 300, [root]);
    const left2 = repo.commit("left 2", 400, [left]);
    const merge = repo.commit("merge", 500, [left2, right]);
    expect(await repo.log(merge)).toEqual(["merge", "left 2", "right", "left", "root"]);
  });

  it("keeps parent order between commits of the same second", async () => {
    const repo = repository();
    const root = repo.commit("root", 100);
    const first = repo.commit("first parent", 100, [root]);
    const second = repo.commit("second parent", 100, [root]);
    const merge = repo.commit("merge", 100, [first, second]);
    expect(await repo.log(merge)).toEqual(["merge", "first parent", "second parent", "root"]);
  });

  it("ends where a shallow push left parents out", async () => {
    const repo = repository();
    expect(await repo.log(repo.commit("tip", 100, ["d".repeat(40)]))).toEqual(["tip"]);
  });

  it("tells reachable commits from others", async () => {
    const repo = repository();
    const root = repo.commit("root", 1);
    const tip = repo.commit("tip", 2, [root]);
    const replaced = repo.commit("replaced", 3, [root]);
    const reachable = (oid: string, maxCommits = 10) => isCommitReachable(repo.store, [tip], oid, maxCommits);
    expect(await reachable(tip)).toBe(true);
    expect(await reachable(root)).toBe(true);
    expect(await reachable(replaced)).toBe(false);
    expect(await reachable("not an id")).toBe(false);
  });
});
