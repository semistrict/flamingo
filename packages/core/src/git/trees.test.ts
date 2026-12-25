import { describe, expect, it } from "vitest";
import {
  buildGitTreeFromFiles,
  createGitBlob,
  createGitTree,
  type GitObject,
  type GitObjectReader,
  type ParsedTreeEntry,
} from "./objects.ts";
import { diffTrees, findTreeEntry } from "./trees.ts";

function repository() {
  const objects = new Map<string, GitObject>();
  const reads: string[] = [];
  const store: GitObjectReader = {
    readObject: async (oid) => {
      reads.push(oid);
      return objects.get(oid) ?? null;
    },
  };
  const put = (object: GitObject): string => {
    objects.set(object.oid, object);
    return object.oid;
  };
  return {
    store,
    reads,
    blob: (text: string) => put(createGitBlob(text)),
    tree: (entries: ParsedTreeEntry[]) => put(createGitTree(entries)),
    files(files: Record<string, string>): string {
      const { rootTreeOid, objects: built } = buildGitTreeFromFiles(files);
      built.forEach(put);
      return rootTreeOid;
    },
  };
}

const ALL = { maxChanges: 100 };

describe("finding a tree entry", () => {
  it("finds files and directories by path, and nothing below a file", async () => {
    const repo = repository();
    const root = repo.files({ "README.md": "hi", "site/js/app.js": "1" });
    expect(await findTreeEntry(repo.store, root, "site/js/app.js")).toMatchObject({ name: "app.js", mode: "100644" });
    expect(await findTreeEntry(repo.store, root, "/site/js/")).toMatchObject({ name: "js", mode: "40000" });
    expect(await findTreeEntry(repo.store, root, "README.md/x")).toBeNull();
    expect(await findTreeEntry(repo.store, root, "site/missing")).toBeNull();
  });
});

describe("comparing trees", () => {
  it("lists added, changed and deleted files by path, reading only what differs", async () => {
    const repo = repository();
    const before = repo.files({ "a.txt": "1", "gone/x.txt": "x", "same/deep/y.txt": "y" });
    const after = repo.files({ "a.txt": "2", "new/z.txt": "z", "same/deep/y.txt": "y" });
    const same = (await findTreeEntry(repo.store, before, "same"))!.oid;
    repo.reads.length = 0;

    const { changes, truncated } = await diffTrees(repo.store, before, after, ALL);
    expect(changes.map(({ path, before: b, after: a }) => [path, Boolean(b), Boolean(a)])).toEqual([
      ["a.txt", true, true],
      ["gone/x.txt", true, false],
      ["new/z.txt", false, true],
    ]);
    expect(truncated).toBe(false);
    expect(repo.reads).not.toContain(same);
  });

  it("compares with the empty tree", async () => {
    const repo = repository();
    const root = repo.files({ "a.txt": "1", "dir/b.txt": "2" });
    const { changes } = await diffTrees(repo.store, null, root, ALL);
    expect(changes.map(({ path, before }) => [path, before])).toEqual([["a.txt", null], ["dir/b.txt", null]]);
  });

  it("sees mode changes, and a file replaced by a directory of the same name", async () => {
    const repo = repository();
    const script = repo.blob("#!/bin/sh");
    const before = repo.tree([
      { mode: "100644", name: "run", oid: script },
      { mode: "100644", name: "thing", oid: repo.blob("file") },
    ]);
    const after = repo.tree([
      { mode: "100755", name: "run", oid: script },
      { mode: "40000", name: "thing", oid: repo.files({ "inside.txt": "i" }) },
    ]);
    const { changes } = await diffTrees(repo.store, before, after, ALL);
    expect(changes).toMatchObject([
      { path: "run", before: { mode: "100644" }, after: { mode: "100755" } },
      { path: "thing", after: null },
      { path: "thing/inside.txt", before: null },
    ]);
  });

  it("stops after as many changes as asked for", async () => {
    const repo = repository();
    const root = repo.files({ a: "1", b: "2", "c/d": "3" });
    expect(await diffTrees(repo.store, null, root, { maxChanges: 2 })).toMatchObject({
      changes: [{ path: "a" }, { path: "b" }],
      truncated: true,
    });
    expect((await diffTrees(repo.store, null, root, { maxChanges: 3 })).truncated).toBe(false);
  });
});
