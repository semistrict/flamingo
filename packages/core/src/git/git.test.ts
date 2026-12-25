import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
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
  readVarintSize,
  ZERO_OID,
  type GitObject,
} from "./index.ts";
import { MemoryGitStore } from "./testing.ts";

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
    const store = new MemoryGitStore();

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

  it("rejects packfile zip-bombs via maxOutputLength and declared-size prechecks without OOM, while allowing empty blobs", async () => {
    // Empty blob (0 bytes) must still parse cleanly with maxOutputLength >= 1.
    const emptyBlob = makeBlob("");
    const emptyPack = buildPackfile([emptyBlob]);
    const parsedEmpty = await parsePackfile(emptyPack);
    expect(parsedEmpty).toHaveLength(1);
    expect(parsedEmpty[0]!.content.byteLength).toBe(0);

    // Build a crafted packfile whose header lies and claims 10 bytes while the zlib payload inflates to 2 MiB.
    const header = new Uint8Array(12);
    header.set([0x50, 0x41, 0x43, 0x4b]); // PACK
    const view = new DataView(header.buffer);
    view.setUint32(4, 2, false);
    view.setUint32(8, 1, false);
    const objHeader = new Uint8Array([(3 << 4) | 10]); // OBJ_BLOB (3), declared size = 10
    const bombDeflated = deflateSync(new Uint8Array(2 * 1024 * 1024));
    const body = concatBytes([
      header,
      objHeader,
      new Uint8Array(bombDeflated.buffer, bombDeflated.byteOffset, bombDeflated.byteLength),
    ]);
    const checksum = createHash("sha1").update(body).digest();
    const bombPack = concatBytes([
      body,
      new Uint8Array(checksum.buffer, checksum.byteOffset, checksum.byteLength),
    ]);

    await expect(parsePackfile(bombPack, { maxTotalBytes: 64 * 1024 })).rejects.toThrow(
      /inflated size exceeds allowed limit/i,
    );

    // Declared size exceeding remaining budget must fail before calling inflateSync.
    const bigBlob = makeBlob("x".repeat(4096));
    const bigPack = buildPackfile([bigBlob]);
    await expect(parsePackfile(bigPack, { maxTotalBytes: 1024 })).rejects.toThrow(
      /declared size 4096 exceeds remaining limit/i,
    );

    // Per-blob limit rejects oversized media/binary blobs with self-healing $asset guidance.
    await expect(parsePackfile(bigPack, { maxBlobBytes: 1024 })).rejects.toThrow(
      /per-file Git limit.*\$asset/i,
    );

    // Delta target size exceeding maxOutputBytes must fail before allocating the target buffer.
    const hugeTargetDelta = new Uint8Array([
      0, // src = 0
      0x80, 0x80, 0x80, 0x40, // dst = 128 MiB
    ]);
    expect(() => applyGitDelta(new Uint8Array(0), hugeTargetDelta, { maxOutputBytes: 1024 })).toThrow(
      /exceeds maximum allowed size/i,
    );
  });

  it("decodes >28-bit delta varint sizes without 32-bit bitwise shift wrap and rejects overflow", () => {
    const encodeVarint = (n: number): Uint8Array => {
      const out: number[] = [];
      let rem = n;
      do {
        let b = rem % 128;
        rem = Math.floor(rem / 128);
        if (rem > 0) b |= 0x80;
        out.push(b);
      } while (rem > 0);
      return new Uint8Array(out);
    };

    const val31 = 2 ** 31; // 2147483648 (would turn negative with 32-bit `<< 28`)
    const val35 = 2 ** 35 + 123; // 34359738491 (would wrap mod 32 with `<< 35`)
    expect(readVarintSize(encodeVarint(val31), 0).value).toBe(val31);
    expect(readVarintSize(encodeVarint(val35), 0).value).toBe(val35);

    // Verify applyGitDelta surfaces the unwrapped base size rather than wrapping mod 32.
    const delta = concatBytes([encodeVarint(val35), new Uint8Array([0])]);
    expect(() => applyGitDelta(new Uint8Array(0), delta)).toThrow(
      new RegExp(`expected ${val35}, got 0`),
    );

    // 8 continuation bytes exceed the 2**42 multiplier bound.
    const overflowVarint = new Uint8Array([0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x01]);
    expect(() => readVarintSize(overflowVarint, 0)).toThrow(/overflow/i);
  });

  it("rejects unreachable want OIDs in upload-pack v2 and v1 while allowing reachable objects", async () => {
    const store = new MemoryGitStore();
    const blob1 = makeBlob("public v1");
    const tree1 = makeTree([{ mode: "100644", name: "a.txt", oid: blob1.oid }]);
    const commit1 = makeCommit(tree1.oid, [], "v1\n");

    const blob2 = makeBlob("public v2");
    const tree2 = makeTree([{ mode: "100644", name: "a.txt", oid: blob2.oid }]);
    const commit2 = makeCommit(tree2.oid, [commit1.oid], "v2\n");

    // Secret orphaned objects that exist in storage (e.g. force-pushed away) but are NOT reachable from any ref.
    const secretBlob = makeBlob("secret orphaned data");
    const secretTree = makeTree([{ mode: "100644", name: "secret.txt", oid: secretBlob.oid }]);
    const secretCommit = makeCommit(secretTree.oid, [], "secret\n");

    await store.putObjects([blob1, tree1, commit1, blob2, tree2, commit2, secretBlob, secretTree, secretCommit]);
    store.refs.set("refs/heads/main", commit2.oid);

    // Protocol v2: unreachable commit and blob are rejected (both with and without `done`).
    const v2UnreachableCommit = concatBytes([
      encodePktLine("command=fetch\n"),
      new Uint8Array([0x30, 0x30, 0x30, 0x31]),
      encodePktLine(`want ${secretCommit.oid}\n`),
      encodePktLine("done\n"),
      FLUSH_PKT,
    ]);
    await expect(
      handleGitUploadPack(store, v2UnreachableCommit, { gitProtocol: "version=2" }),
    ).rejects.toThrow(/not reachable/i);

    const v2UnreachableBlob = concatBytes([
      encodePktLine("command=fetch\n"),
      new Uint8Array([0x30, 0x30, 0x30, 0x31]),
      encodePktLine(`want ${secretBlob.oid}\n`),
      FLUSH_PKT,
    ]);
    await expect(
      handleGitUploadPack(store, v2UnreachableBlob, { gitProtocol: "version=2" }),
    ).rejects.toThrow(/not reachable/i);

    // Protocol v1: unreachable commit and blob are rejected.
    const v1Unreachable = concatBytes([
      encodePktLine(`want ${secretCommit.oid} side-band-64k\n`),
      FLUSH_PKT,
      encodePktLine("done\n"),
    ]);
    await expect(handleGitUploadPack(store, v1Unreachable)).rejects.toThrow(/not reachable/i);

    // Protocol v2 & v1: reachable ancestor commit1 is allowed.
    const v2Ancestor = concatBytes([
      encodePktLine("command=fetch\n"),
      new Uint8Array([0x30, 0x30, 0x30, 0x31]),
      encodePktLine(`want ${commit1.oid}\n`),
      encodePktLine("done\n"),
      FLUSH_PKT,
    ]);
    const v2Res = await handleGitUploadPack(store, v2Ancestor, { gitProtocol: "version=2" });
    expect(new TextDecoder().decode(v2Res.body)).toContain("packfile");

    const v1Ancestor = concatBytes([
      encodePktLine(`want ${commit1.oid} side-band-64k\n`),
      FLUSH_PKT,
      encodePktLine("done\n"),
    ]);
    const v1Res = await handleGitUploadPack(store, v1Ancestor);
    expect(v1Res.body.byteLength).toBeGreaterThan(0);
  });

  it("does not call putObjects when receive-pack fails ref-name or CAS precheck", async () => {
    const store = new MemoryGitStore();
    let putCalls = 0;
    const origPut = store.putObjects.bind(store);
    store.putObjects = async (objs) => {
      putCalls += 1;
      return origPut(objs);
    };

    const blob1 = makeBlob("v1");
    const tree1 = makeTree([{ mode: "100644", name: "a.txt", oid: blob1.oid }]);
    const commit1 = makeCommit(tree1.oid, [], "v1\n");
    const push1 = await handleGitReceivePack(
      store,
      concatBytes([
        encodePktLine(`${ZERO_OID} ${commit1.oid} refs/heads/main\0report-status\n`),
        FLUSH_PKT,
        buildPackfile([commit1, tree1, blob1]),
      ]),
    );
    expect(push1.results).toEqual([{ refName: "refs/heads/main", ok: true }]);
    expect(putCalls).toBe(1);

    const blob2 = makeBlob("v2");
    const tree2 = makeTree([{ mode: "100644", name: "a.txt", oid: blob2.oid }]);
    const commit2 = makeCommit(tree2.oid, [commit1.oid], "v2\n");

    // 1. Stale non-atomic single-ref push: all commands fail CAS precheck -> putObjects NOT called.
    const staleSingle = await handleGitReceivePack(
      store,
      concatBytes([
        encodePktLine(`${ZERO_OID} ${commit2.oid} refs/heads/main\0report-status\n`),
        FLUSH_PKT,
        buildPackfile([commit2, tree2, blob2]),
      ]),
    );
    expect(staleSingle.results[0]?.ok).toBe(false);
    expect(putCalls).toBe(1);
    expect(store.objects.has(commit2.oid)).toBe(false);

    // 2. Atomic multi-ref push where one ref is valid and one is stale -> putObjects NOT called.
    const staleAtomic = await handleGitReceivePack(
      store,
      concatBytes([
        encodePktLine(`${ZERO_OID} ${commit2.oid} refs/heads/new-branch\0report-status atomic\n`),
        encodePktLine(`${ZERO_OID} ${commit2.oid} refs/heads/main\n`),
        FLUSH_PKT,
        buildPackfile([commit2, tree2, blob2]),
      ]),
    );
    expect(staleAtomic.results.every((r) => !r.ok)).toBe(true);
    expect(putCalls).toBe(1);
    expect(store.objects.has(commit2.oid)).toBe(false);

    // 3. Invalid ref name -> putObjects NOT called.
    const invalidRef = await handleGitReceivePack(
      store,
      concatBytes([
        encodePktLine(`${ZERO_OID} ${commit2.oid} refs/heads/../evil\0report-status\n`),
        FLUSH_PKT,
        buildPackfile([commit2, tree2, blob2]),
      ]),
    );
    expect(invalidRef.results[0]?.ok).toBe(false);
    expect(putCalls).toBe(1);
    expect(store.objects.has(commit2.oid)).toBe(false);
  });

  it.each([
    { atomic: true, moved: [] },
    { atomic: false, moved: ["refs/heads/a"] },
  ])("holds to its word when another push gets in between (atomic: $atomic)", async ({ atomic, moved }) => {
    const store = new MemoryGitStore();
    const tree = makeTree([]);
    const [first, second] = [makeCommit(tree.oid, [], "first\n"), makeCommit(tree.oid, [], "second\n")];
    const { results, updatedRefs } = await handleGitReceivePack(
      store,
      concatBytes([
        encodePktLine(`${ZERO_OID} ${first.oid} refs/heads/a\0report-status${atomic ? " atomic" : ""}\n`),
        encodePktLine(`${ZERO_OID} ${first.oid} refs/heads/b\n`),
        FLUSH_PKT,
        buildPackfile([first, second, tree]),
      ]),
      { validateRefUpdates: async () => void store.refs.set("refs/heads/b", second.oid) },
    );
    expect(updatedRefs.map((update) => update.refName)).toEqual(moved);
    expect(results.filter((result) => result.ok).map((result) => result.refName)).toEqual(moved);
    expect([...store.refs.keys()].filter((name) => name !== "refs/heads/b")).toEqual(moved);
    expect(store.refs.get("refs/heads/b")).toBe(second.oid);
  });

  describe("a refused push with more to say than fits its status", () => {
    const push = async (capabilities: string) => {
      const store = new MemoryGitStore();
      const tree = makeTree([]);
      const commit = makeCommit(tree.oid, [], "first\n");
      const { body } = await handleGitReceivePack(
        store,
        concatBytes([
          encodePktLine(`${ZERO_OID} ${commit.oid} refs/heads/main\0${capabilities}\n`),
          FLUSH_PKT,
          buildPackfile([commit, tree]),
        ]),
        {
          validateRefUpdates: async () =>
            new Map([["refs/heads/main", { reason: "a.jsx:1:1: Wrong.", lines: ["a.jsx:1:1: Wrong.", "b.jsx:2:1: \u001b[2JAlso\nwrong."] }]]),
        },
      );
      expect(store.refs.size).toBe(0);
      return body;
    };
    const report = "unpack ok\n,ng refs/heads/main a.jsx:1:1: Wrong.\n";
    const texts = (body: Uint8Array) => decodePktLines(body).lines.flatMap((line) => (line.kind === "data" ? [line.text] : []));

    it("tells it all on the side band, a line each, with nothing that moves the cursor", async () => {
      const [progress, status, ...rest] = texts(await push("report-status side-band-64k"));
      expect(progress).toBe("\u0002a.jsx:1:1: Wrong.\nb.jsx:2:1: [2JAlso wrong.\n");
      expect(texts(new TextEncoder().encode(status!.slice(1))).join()).toBe(report);
      expect(rest).toEqual([]);
    });

    it("sends the status alone without one", async () => {
      expect(texts(await push("report-status")).join()).toBe(report);
      expect((await push("")).byteLength).toBe(0);
    });
  });
});
