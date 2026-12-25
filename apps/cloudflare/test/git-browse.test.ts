import { describe, expect, it } from "vitest";
import { buildPackfile, concatBytes, createGitCommit, createGitTree, encodePktLine, FLUSH_PKT, ZERO_OID } from "@flamingo/core/git";
import { createId, doNames, type AuthContext } from "@flamingo/protocol";
import type { GitCommitChanges, GitPathContent } from "../src/dos/git-browse.ts";
import {
  diffChangedFile,
  readInspectorGitCommit,
  readInspectorGitPath,
  readInspectorGitRepo,
} from "../src/server/inspector-git.ts";
import { env } from "./env.ts";
import { rejection, setupOrg } from "./encryption-helpers.ts";
import { useFakeSsec } from "./fake-r2-ssec.ts";
import { pushTestFilesDo, type TestSiteFiles } from "./git-site-helper.ts";

useFakeSsec();

const MAIN = "refs/heads/main";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

async function setupRepo(label: string) {
  const org = await setupOrg(label);
  const { databaseId } = await org.createDatabase(label);
  const db = env.DATABASE_DO.getByName(doNames.site(org.orgId, databaseId));
  const push = async (message: string, files: TestSiteFiles, ref = MAIN): Promise<string> =>
    (await pushTestFilesDo(db, org.owner, files, { ref, message })).commitOid;
  const messages = async (input: { revision?: string; cursor?: string; limit?: number } = {}) => {
    const page = await db.readGitLog(org.owner, input);
    return { messages: page.commits.map((commit) => commit.message), nextCursor: page.nextCursor };
  };
  return { ...org, db, push, messages };
}

describe("browsing a site's Git repository", () => {
  it("lists directories before files with sizes, and reads files as of a branch or an older commit", async () => {
    const { owner, db, push } = await setupRepo("git-browse-tree");
    const first = await push("first", { "index.html": "<h1>One</h1>", "assets/app.js": "1" });
    const second = await push("second", { "index.html": "<h1>Two</h1>", "assets/app.js": "1", "a.txt": "" });

    const root = (await db.readGitPath(owner, { path: "" })) as GitPathContent;
    expect(root).toMatchObject({
      revision: MAIN,
      commit: { oid: second, message: "second" },
      kind: "directory",
      entries: [
        { name: "assets", kind: "directory", size: null },
        { name: "a.txt", kind: "file", size: 0 },
        { name: "index.html", kind: "file", size: 12 },
      ],
    });
    expect(await readInspectorGitPath(owner, db, { path: "/assets/" })).toMatchObject({
      path: "assets",
      entries: [{ name: "app.js" }],
    });
    expect(await readInspectorGitPath(owner, db, { revision: first, path: "index.html" })).toMatchObject({
      revision: first,
      kind: "file",
      file: { kind: "text", text: "<h1>One</h1>" },
    });
    expect(await rejection(db.readGitPath(owner, { path: "nope/x" }))).toMatchObject({ code: "NOT_FOUND" });
  });

  it("lists every file of a revision, whatever its directory", async () => {
    const { owner, db, push } = await setupRepo("git-browse-files");
    const first = await push("first", { "site/index.html": "1", "README.md": "1" });
    await push("second", { "site/index.html": "1", "site/js/app.js": "1", "README.md": "1" });

    expect(await db.readGitTree(owner, {})).toEqual({
      revision: MAIN,
      paths: ["README.md", "site/index.html", "site/js/app.js"],
      truncated: false,
    });
    expect(await db.readGitTree(owner, { revision: first })).toMatchObject({ paths: ["README.md", "site/index.html"] });
  });

  it("shows images, other binary files, files kept in R2, and leaves out those too large", async () => {
    const { owner, db, push } = await setupRepo("git-browse-kinds");
    const long = "line\n".repeat(20_000);
    await push("files", {
      "logo.png": PNG,
      "data.bin": PNG,
      "long.txt": long,
      "huge.txt": "x".repeat(1024 * 1024 + 1),
    });
    const read = async (path: string) => {
      const content = await readInspectorGitPath(owner, db, { path });
      return content.kind === "directory" ? null : content.file;
    };
    expect(await read("logo.png")).toEqual({
      kind: "image",
      dataUrl: `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`,
    });
    expect(await read("data.bin")).toEqual({ kind: "binary" });
    expect(await read("long.txt")).toEqual({ kind: "text", text: long });
    expect(await read("huge.txt")).toEqual({ kind: "too_large" });
  });

  it("pages through the log from the commit it started at, whatever is pushed meanwhile", async () => {
    const { push, messages } = await setupRepo("git-browse-log");
    for (const n of [1, 2, 3, 4, 5]) await push(`commit ${n}`, { "n.txt": String(n) });

    const newest = await messages({ limit: 2 });
    expect(newest.messages).toEqual(["commit 5", "commit 4"]);
    await push("commit 6", { "n.txt": "6" });
    const older = await messages({ cursor: newest.nextCursor!, limit: 2 });
    expect(older.messages).toEqual(["commit 3", "commit 2"]);
    expect(await messages({ cursor: older.nextCursor!, limit: 2 })).toEqual({ messages: ["commit 1"], nextCursor: null });
  });

  it("shows what a commit changed since its parent, and all of a first commit", async () => {
    const { owner, db, push } = await setupRepo("git-browse-diff");
    const first = await push("first", { "a.txt": "one\ntwo\nthree\n", "gone.txt": "bye\n", "logo.png": PNG });
    const second = await push("second", {
      "a.txt": "one\n2\nthree\n",
      "new.txt": "hello",
      "logo.png": concatBytes([PNG, PNG]),
    });

    const commit = await readInspectorGitCommit(owner, db, second);
    expect(commit).toMatchObject({ commit: { oid: second, parents: [first] }, truncated: false });
    expect(commit.files).toEqual([
      {
        path: "a.txt",
        status: "modified",
        modeChange: null,
        additions: 1,
        deletions: 1,
        body: { kind: "patch", patch: "@@ -1,3 +1,3 @@\n one\n-two\n+2\n three\n", reachesEnd: true },
      },
      expect.objectContaining({ path: "gone.txt", status: "deleted", additions: 0, deletions: 1 }),
      expect.objectContaining({ path: "logo.png", status: "modified", body: { kind: "binary" } }),
      expect.objectContaining({
        path: "new.txt",
        status: "added",
        additions: 1,
        body: { kind: "patch", patch: "@@ -0,0 +1,1 @@\n+hello\n\\ No newline at end of file\n", reachesEnd: true },
      }),
    ]);
    const initial = await readInspectorGitCommit(owner, db, first);
    expect(initial.files.map(({ path, status }) => [path, status])).toEqual([
      ["a.txt", "added"],
      ["gone.txt", "added"],
      ["logo.png", "added"],
    ]);
  });

  it("says whether unchanged lines follow a file's last hunk", async () => {
    const { owner, db, push } = await setupRepo("git-browse-diff-end");
    const text = (first: string, last: string) => [first, "2", "3", "4", last, ""].join("\n");
    await push("first", { "start.txt": text("1", "5"), "end.txt": text("1", "5") });
    const oid = await push("second", { "start.txt": text("one", "5"), "end.txt": text("1", "five") });

    expect((await readInspectorGitCommit(owner, db, oid)).files).toMatchObject([
      { path: "end.txt", body: { reachesEnd: true } },
      { path: "start.txt", body: { reachesEnd: false } },
    ]);
  });

  it("does not load changed files that are too large to compare", async () => {
    const { owner, db, push } = await setupRepo("git-browse-large-diff");
    const oid = await push("large", { "large.txt": "x\n".repeat(200_000), "small.txt": "s" });
    const { files } = (await db.readGitChanges(owner, oid)) as GitCommitChanges;
    expect(files).toMatchObject([
      { path: "large.txt", after: { size: 400_000, content: null } },
      { path: "small.txt", after: { size: 1 } },
    ]);
    expect(diffChangedFile(files[0]!).body).toEqual({ kind: "too_large" });
  });

  it("lists refs with the default one and the deployed commit, also while the repository is empty", async () => {
    const { owner, db, push } = await setupRepo("git-browse-repo");
    expect(await readInspectorGitRepo(owner, db)).toEqual({ refs: [], defaultRef: null, deployedCommit: null });
    expect(await rejection(db.readGitLog(owner, {}))).toMatchObject({ code: "NOT_FOUND" });

    const oid = await push("live", { "index.html": "hi" });
    await push("draft", { "index.html": "draft" }, "refs/heads/draft");
    expect(await readInspectorGitRepo(owner, db)).toEqual({
      refs: ["refs/heads/draft", MAIN],
      defaultRef: MAIN,
      deployedCommit: oid,
    });
  });

  it("does not find commits that no branch reaches any more, like git fetch", async () => {
    const { owner, db, push } = await setupRepo("git-browse-unreachable");
    const kept = await push("kept", { "a.txt": "1" });
    const replaced = await push("secret", { "a.txt": "password" }, "refs/heads/draft");
    expect(await db.readGitChanges(owner, replaced)).toMatchObject({ commit: { oid: replaced } });

    const deletion = concatBytes([encodePktLine(`${replaced} ${ZERO_OID} refs/heads/draft\0report-status\n`), FLUSH_PKT]);
    await db.gitReceivePack(owner, deletion);
    for (const read of [
      () => db.readGitChanges(owner, replaced),
      () => db.readGitLog(owner, { revision: replaced }),
      () => db.readGitLog(owner, { cursor: `${replaced}:${kept}` }),
      () => db.readGitPath(owner, { revision: replaced, path: "a.txt" }),
      () => db.readGitTree(owner, { revision: replaced }),
    ]) {
      expect(await rejection(read())).toMatchObject({ code: "NOT_FOUND" });
    }
    expect(await db.readGitChanges(owner, kept)).toMatchObject({ commit: { oid: kept } });
  });

  it("does not read a tree, blob or submodule by its id", async () => {
    const { owner, db } = await setupRepo("git-browse-objects");
    const tree = createGitTree([{ mode: "160000", name: "lib", oid: "b".repeat(40) }]);
    const commit = createGitCommit({ tree: tree.oid, message: "submodule", timestampSec: 1 });
    await db.gitReceivePack(
      owner,
      concatBytes([
        encodePktLine(`${ZERO_OID} ${commit.oid} ${MAIN}\0report-status\n`),
        FLUSH_PKT,
        buildPackfile([tree, commit]),
      ]),
    );
    expect(await db.readGitPath(owner, { path: "" })).toMatchObject({
      entries: [{ name: "lib", kind: "submodule", size: null }],
    });
    expect(await db.readGitTree(owner, {})).toMatchObject({ paths: [] });
    expect(await rejection(db.readGitPath(owner, { path: "lib" }))).toMatchObject({ code: "NOT_FOUND" });
    expect(await rejection(db.readGitChanges(owner, tree.oid))).toMatchObject({ code: "NOT_FOUND" });
    expect((await readInspectorGitCommit(owner, db, commit.oid)).files).toMatchObject([
      { path: "lib", body: { kind: "submodule" } },
    ]);
  });

  it("is open to whoever may clone: members, not guests of other sites or credentials without data:read", async () => {
    const { orgId, owner, db, push } = await setupRepo("git-browse-access");
    const oid = await push("first", { "index.html": "hi" });
    const as = (principal: Partial<AuthContext>): AuthContext => ({ ...owner, uid: createId("user"), ...principal });
    const memberId = createId("user");
    const member = as({ uid: memberId, member: { id: `mem_${orgId}:${memberId}`, roles: ["member"], siteGrants: ["*"] } });
    const guest = as({ member: { id: `mem_${orgId}:guest`, roles: ["guest"], siteGrants: ["site_other"], isGuest: true } });

    expect(await db.readGitLog(member, {})).toMatchObject({ commits: [{ oid }] });
    for (const outsider of [guest, { ...member, scopes: ["org:read"] }]) {
      for (const read of [
        () => db.readGitLog(outsider, {}),
        () => db.readGitPath(outsider, { path: "" }),
        () => db.readGitTree(outsider, {}),
        () => db.readGitChanges(outsider, oid),
      ]) {
        expect((await rejection(read())).code).toMatch(/^(FORBIDDEN|RULE_DENIED|NOT_FOUND)/);
      }
    }
  });
});
