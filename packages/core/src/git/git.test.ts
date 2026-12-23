import { describe, expect, it } from "vitest";
import {
  applyGitDelta,
  buildPackfile,
  concatBytes,
  decodePktLines,
  encodePktLine,
  FLUSH_PKT,
  handleGitInfoRefs,
  handleGitReceivePack,
  handleGitUploadPack,
  hashGitObject,
  isCommitAncestor,
  isValidRefName,
  parsePackfile,
  ZERO_OID,
  type GitObject,
  type GitRefUpdateCommand,
  type GitRepoStore,
} from "./index.ts";

class InMemoryGitStore implements GitRepoStore {
  head = "refs/heads/main";
  refs = new Map<string, string>();
  objects = new Map<string, GitObject>();

  async getHead(): Promise<string> {
    return this.head;
  }

  async listRefs() {
    return [...this.refs.entries()].map(([name, oid]) => ({ name, oid }));
  }

  async readObject(oid: string): Promise<GitObject | null> {
    return this.objects.get(oid) ?? null;
  }

  async hasObject(oid: string): Promise<boolean> {
    return this.objects.has(oid);
  }

  async putObjects(objs: readonly GitObject[]): Promise<void> {
    for (const obj of objs) this.objects.set(obj.oid, obj);
  }

  async applyRefUpdates(commands: readonly GitRefUpdateCommand[], options?: { atomic?: boolean }) {
    if (options?.atomic) {
      for (const cmd of commands) {
        const current = this.refs.get(cmd.refName) ?? ZERO_OID;
        if (current !== cmd.oldOid) {
          return commands.map((c) => ({ refName: c.refName, ok: false, error: "atomic push failed (stale ref)" }));
        }
      }
    }
    return commands.map((cmd) => {
      const current = this.refs.get(cmd.refName) ?? ZERO_OID;
      if (current !== cmd.oldOid) {
        return { refName: cmd.refName, ok: false, error: "stale ref" };
      }
      if (cmd.newOid === ZERO_OID) {
        this.refs.delete(cmd.refName);
      } else {
        this.refs.set(cmd.refName, cmd.newOid);
      }
      return { refName: cmd.refName, ok: true };
    });
  }
}

function makeBlob(text: string): GitObject {
  const content = new TextEncoder().encode(text);
  return { oid: hashGitObject("blob", content), type: "blob", content };
}

function makeTree(entries: Array<{ mode: string; name: string; oid: string }>): GitObject {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const e of entries) {
    const header = enc.encode(`${e.mode} ${e.name}\0`);
    const oidBytes = new Uint8Array(20);
    for (let i = 0; i < 20; i++) oidBytes[i] = parseInt(e.oid.slice(i * 2, i * 2 + 2), 16);
    chunks.push(header, oidBytes);
  }
  const content = concatBytes(chunks);
  return { oid: hashGitObject("tree", content), type: "tree", content };
}

function makeCommit(treeOid: string, parents: string[], message: string): GitObject {
  const lines = [
    `tree ${treeOid}`,
    ...parents.map((p) => `parent ${p}`),
    "author Dev <dev@local> 1700000000 +0000",
    "committer Dev <dev@local> 1700000000 +0000",
    "",
    message,
  ];
  const content = new TextEncoder().encode(lines.join("\n"));
  return { oid: hashGitObject("commit", content), type: "commit", content };
}

describe("@flamingo/core git protocol & packfile", () => {
  it("validates ref names strictly", () => {
    expect(isValidRefName("refs/heads/main")).toBe(true);
    expect(isValidRefName("refs/tags/v1.0.0")).toBe(true);
    expect(isValidRefName("refs/heads/../evil")).toBe(false);
    expect(isValidRefName("HEAD")).toBe(false);
    expect(isValidRefName("refs/heads/foo.lock")).toBe(false);
  });

  it("applies Git binary delta copy and insert instructions", () => {
    const base = new TextEncoder().encode("Hello Flamingo World!");
    // Delta: src=21, dst=22, copy offset=0 len=6 ("Hello "), insert 10 bytes ("Local Git "), copy offset=15 len=6 ("World!")
    const insert = new TextEncoder().encode("Local Git ");
    const delta = new Uint8Array([
      base.byteLength,
      6 + insert.byteLength + 6,
      0x80 | 0x10, // copy: offset=0 (omitted), size byte 0
      6,
      insert.byteLength, // insert 10 bytes
      ...insert,
      0x80 | 0x01 | 0x10, // copy: offset byte 0, size byte 0
      15,
      6,
    ]);
    const out = applyGitDelta(base, delta);
    expect(new TextDecoder().decode(out)).toBe("Hello Local Git World!");
  });

  it("round-trips packfile v2 and detects checksum corruption", async () => {
    const blob = makeBlob("console.log('hi');\n");
    const tree = makeTree([{ mode: "100644", name: "app.js", oid: blob.oid }]);
    const commit = makeCommit(tree.oid, [], "initial commit\n");

    const pack = buildPackfile([commit, tree, blob]);
    const parsed = await parsePackfile(pack);
    expect(parsed.map((o) => o.oid).sort()).toEqual([blob.oid, tree.oid, commit.oid].sort());

    const corrupted = new Uint8Array(pack);
    corrupted[corrupted.byteLength - 1] = (corrupted[corrupted.byteLength - 1] ?? 0) ^ 0xff;
    await expect(parsePackfile(corrupted)).rejects.toThrow(/checksum/i);
  });

  it("speaks Git Protocol v2 info/refs, ls-refs, receive-pack CAS, upload-pack fetch, and ancestry", async () => {
    const store = new InMemoryGitStore();

    // 1. Protocol v2 info/refs starts directly with `version 2\n`.
    const adv = await handleGitInfoRefs(store, "git-upload-pack", { gitProtocol: "version=2" });
    const advLines = decodePktLines(adv.body).lines;
    expect(advLines[0]).toMatchObject({ kind: "data", text: "version 2\n" });

    // 2. Empty repo ls-refs with `unborn` advertises `unborn HEAD symref-target:refs/heads/main`.
    const lsEmptyReq = concatBytes([
      encodePktLine("command=ls-refs\n"),
      new Uint8Array([0x30, 0x30, 0x30, 0x31]), // 0001 delim
      encodePktLine("symrefs\n"),
      encodePktLine("unborn\n"),
      FLUSH_PKT,
    ]);
    const lsEmptyRes = await handleGitUploadPack(store, lsEmptyReq, { gitProtocol: "version=2" });
    expect(new TextDecoder().decode(lsEmptyRes.body)).toContain("unborn HEAD symref-target:refs/heads/main");

    // 3. Push initial commit via receive-pack.
    const blob1 = makeBlob("v1");
    const tree1 = makeTree([{ mode: "100644", name: "index.html", oid: blob1.oid }]);
    const commit1 = makeCommit(tree1.oid, [], "v1\n");
    const pack1 = buildPackfile([commit1, tree1, blob1]);
    const push1Body = concatBytes([
      encodePktLine(`${ZERO_OID} ${commit1.oid} refs/heads/main\0report-status\n`),
      FLUSH_PKT,
      pack1,
    ]);
    const push1 = await handleGitReceivePack(store, push1Body);
    expect(push1.results).toEqual([{ refName: "refs/heads/main", ok: true }]);
    expect(store.refs.get("refs/heads/main")).toBe(commit1.oid);

    // 4. Stale concurrent push with ZERO_OID is rejected by CAS!
    const blob2 = makeBlob("v2");
    const tree2 = makeTree([{ mode: "100644", name: "index.html", oid: blob2.oid }]);
    const commit2 = makeCommit(tree2.oid, [commit1.oid], "v2\n");
    const stalePush = await handleGitReceivePack(
      store,
      concatBytes([
        encodePktLine(`${ZERO_OID} ${commit2.oid} refs/heads/main\0report-status\n`),
        FLUSH_PKT,
        buildPackfile([commit2, tree2, blob2]),
      ]),
    );
    expect(stalePush.results[0]?.ok).toBe(false);

    // 5. Valid fast-forward push updates main and verifies commit ancestry.
    const push2 = await handleGitReceivePack(
      store,
      concatBytes([
        encodePktLine(`${commit1.oid} ${commit2.oid} refs/heads/main\0report-status\n`),
        FLUSH_PKT,
        buildPackfile([commit2, tree2, blob2]),
      ]),
    );
    expect(push2.results).toEqual([{ refName: "refs/heads/main", ok: true }]);
    expect(await isCommitAncestor(store, commit1.oid, commit2.oid)).toBe(true);
    expect(await isCommitAncestor(store, commit2.oid, commit1.oid)).toBe(false);

    // 6. Protocol v2 fetch with `have commit1` + `want commit2` + `done` returns only delta objects.
    const fetchReq = concatBytes([
      encodePktLine("command=fetch\n"),
      new Uint8Array([0x30, 0x30, 0x30, 0x31]),
      encodePktLine(`want ${commit2.oid}\n`),
      encodePktLine(`have ${commit1.oid}\n`),
      encodePktLine("done\n"),
      FLUSH_PKT,
    ]);
    const fetchRes = await handleGitUploadPack(store, fetchReq, { gitProtocol: "version=2" });
    const fetchLines = decodePktLines(fetchRes.body).lines;
    expect(fetchLines[0]).toMatchObject({ kind: "data", text: "packfile\n" });
    const packChunks = fetchLines
      .slice(1)
      .filter((l): l is { kind: "data"; bytes: Uint8Array; text: string } => l.kind === "data" && l.bytes[0] === 1)
      .map((l) => l.bytes.subarray(1));
    const fetchedObjs = await parsePackfile(concatBytes(packChunks));
    expect(fetchedObjs.map((o) => o.oid).sort()).toEqual([blob2.oid, tree2.oid, commit2.oid].sort());
  });
});
