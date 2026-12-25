import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { GitProtocolError } from "./errors.ts";
import { collectReachableOids } from "./graph.ts";
import { createGitBlob, createGitCommit, createGitTree, hashGitObject, isValidRefName, objectLinks, type GitObject } from "./objects.ts";
import { buildPackfile, parsePackfile } from "./pack.ts";
import { concatBytes, decodePktLines, DELIM_PKT, encodePktLine, FLUSH_PKT, ZERO_OID } from "./pkt-line.ts";
import { handleGitReceivePack } from "./receive-pack.ts";
import { fuzzParameters, fuzzTimeout, MemoryGitStore } from "./testing.ts";
import { handleGitUploadPack } from "./upload-pack.ts";

/** Clients that send anything at all, against what must be true of a repository whatever they send. */

function createTag(target: GitObject, name: string): GitObject {
  const content = new TextEncoder().encode(`object ${target.oid}\ntype ${target.type}\ntag ${name}\ntagger T <t@example.test> 1700000000 +0000\n\n${name}\n`);
  return { oid: hashGitObject("tag", content), type: "tag", content };
}

interface History {
  commits: GitObject[];
  /** Every object, each after all it leads to. */
  objects: GitObject[];
}

/** A random graph of commits sharing trees and blobs, with tags on some, and tags on tags. */
const historyArb: fc.Arbitrary<History> = fc
  .array(fc.record({ parents: fc.array(fc.nat(), { maxLength: 3 }), files: fc.array(fc.nat(5), { maxLength: 4 }), nested: fc.boolean(), tagged: fc.nat(3) }), { minLength: 1, maxLength: 10 })
  .map((plans) => {
    const objects = new Map<string, GitObject>();
    const add = (object: GitObject) => (objects.set(object.oid, object), object);
    const commits: GitObject[] = [];
    for (const [i, { parents, files, nested, tagged }] of plans.entries()) {
      let tree = add(createGitTree([...new Set(files)].map((n) => ({ mode: "100644", name: `f${n}`, oid: add(createGitBlob(`file ${n}\n`)).oid }))));
      if (nested) {
        const module = { mode: "160000", name: "module", oid: "1".repeat(40) };
        tree = add(createGitTree([{ mode: "40000", name: "dir", oid: tree.oid }, module]));
      }
      const chosen = i === 0 ? [] : [...new Set(parents.map((p) => commits[p % i]!.oid))];
      const commit = add(createGitCommit({ tree: tree.oid, parents: chosen, message: `commit ${i}`, timestampSec: 1_700_000_000 + i }));
      commits.push(commit);
      let target = commit;
      for (let n = 0; n < tagged - 1; n++) target = add(createTag(target, `t${i}-${n}`));
    }
    return { commits, objects: [...objects.values()] };
  });

const pick = <T>(items: readonly T[], n: number): T => items[n % items.length]!;

/** Everything `roots` lead to, by definition rather than by the code under test. */
function closure(objects: ReadonlyMap<string, GitObject>, roots: Iterable<string>): Set<string> {
  const seen = new Set<string>();
  const visit = (oid: string): void => {
    if (seen.has(oid)) return;
    const object = objects.get(oid);
    if (!object) throw new Error(`Object ${oid} is missing.`);
    seen.add(oid);
    for (const link of objectLinks(object)) visit(link.oid);
  };
  for (const root of roots) visit(root);
  return seen;
}

const refNameArb = fc.constantFrom(
  "refs/heads/main", "refs/heads/a", "refs/heads/a/b", "refs/heads/a/b/c", "refs/heads/a.b", "refs/tags/v1", "refs/tags/v1/x",
  "refs/notes/n", "refs/heads/wide\u3000space", "refs/heads/two words", "refs/heads/..", "refs/heads", "HEAD", "refs/heads/x.lock",
);

const pushArb = fc.record({
  commands: fc.array(
    fc.record({
      refName: refNameArb,
      old: fc.oneof({ weight: 6, arbitrary: fc.constant("current" as const) }, { weight: 1, arbitrary: fc.constantFrom("none" as const, "other" as const) }),
      target: fc.option(fc.nat(), { freq: 5 }),
    }),
    { minLength: 1, maxLength: 5 },
  ),
  atomic: fc.boolean(),
  /** Which objects the client forgets to send. */
  forgets: fc.array(fc.nat(), { maxLength: 2 }),
  shallow: fc.array(fc.nat(), { maxLength: 2 }),
  sideband: fc.boolean(),
});

describe("fuzzing a repository", { timeout: fuzzTimeout(60_000) }, () => {
  it("moves exactly the refs it says it moved, and never to an incomplete history", async () => {
    await fc.assert(
      fc.asyncProperty(historyArb, fc.array(pushArb, { minLength: 1, maxLength: 6 }), async (history, pushes) => {
        const store = new MemoryGitStore();
        for (const { commands, atomic, forgets, shallow, sideband } of pushes) {
          const before = new Map(store.refs);
          const forgotten = new Set(forgets.map((n) => pick(history.objects, n).oid));
          const sent = history.objects.filter((object) => !forgotten.has(object.oid));
          const available = new Map([...store.objects.values(), ...sent].map((object) => [object.oid, object]));
          const updates = commands.map(({ refName, old, target }) => ({
            refName,
            oldOid: old === "current" ? (before.get(refName) ?? ZERO_OID) : old === "none" ? ZERO_OID : history.commits[0]!.oid,
            newOid: target === null ? ZERO_OID : pick(history.objects, target).oid,
          }));

          const capabilities = `report-status${atomic ? " atomic" : ""}${sideband ? " side-band-64k" : ""}`;
          const { results, body, updatedRefs } = await handleGitReceivePack(store, concatBytes([
            ...shallow.map((n) => encodePktLine(`shallow ${pick(history.commits, n).oid}`)),
            ...updates.map((u, i) => encodePktLine(`${u.oldOid} ${u.newOid} ${u.refName}${i === 0 ? `\0${capabilities}` : ""}`)),
            FLUSH_PKT,
            buildPackfile(sent),
          ]));

          // The report covers every command, and the refs are where it says.
          expect(results.map((r) => r.refName)).toEqual(updates.map((u) => u.refName));
          expect(updatedRefs).toEqual(updates.filter((_, i) => results[i]!.ok));
          if (atomic) expect(new Set(results.map((r) => r.ok)).size).toBe(1);
          const expected = new Map(before);
          for (const { refName, newOid } of updatedRefs) {
            if (newOid === ZERO_OID) expected.delete(refName);
            else expected.set(refName, newOid);
          }
          expect(store.refs).toEqual(expected);
          const text = new TextDecoder().decode(body);
          for (const { refName, ok } of results) expect(text).toContain(`${ok ? "ok" : "ng"} ${refName}`);

          // Whatever was asked, a clone still works: names fit side by side, histories are whole.
          for (const [name, oid] of store.refs) {
            expect(isValidRefName(name)).toBe(true);
            expect([...store.refs.keys()].filter((other) => other.startsWith(`${name}/`))).toEqual([]);
            if (name.startsWith("refs/heads/")) expect(store.objects.get(oid)?.type).toBe("commit");
          }
          for (const oid of store.objects.keys()) closure(store.objects, [oid]);

          // A push with nothing wrong with it must not be refused.
          const names = updates.map((u) => u.refName);
          const nothingWrong = updates.every(({ refName, oldOid, newOid }) => {
            const taken = [...before.keys(), ...names].some((other) => other.startsWith(`${refName}/`) || refName.startsWith(`${other}/`));
            const complete = newOid === ZERO_OID || isComplete(available, newOid);
            const fits = newOid === ZERO_OID || !refName.startsWith("refs/heads/") || available.get(newOid)?.type === "commit";
            return isValidRefName(refName) && !taken && complete && fits && oldOid === (before.get(refName) ?? ZERO_OID);
          });
          if (nothingWrong && new Set(names).size === names.length) expect(results.filter((r) => !r.ok)).toEqual([]);
        }
      }),
      fuzzParameters(300),
    );
  });

  it("sends a fetch all it lacks and nothing it has, over v0 and v2", async () => {
    const requestArb = fc.record({
      wants: fc.array(fc.nat(), { minLength: 1, maxLength: 3 }),
      haves: fc.array(fc.nat(), { maxLength: 4 }),
      unknown: fc.boolean(),
      includeTag: fc.boolean(),
      v2: fc.boolean(),
      band: fc.constantFrom("", " side-band", " side-band-64k"),
    });
    await fc.assert(
      fc.asyncProperty(historyArb, requestArb, async (history, { wants, haves, unknown, includeTag, v2, band }) => {
        const store = new MemoryGitStore();
        await store.putObjects(history.objects);
        for (const [i, object] of history.objects.entries()) {
          if (object.type === "commit" || object.type === "tag") store.refs.set(`refs/tags/${i}`, object.oid);
        }
        const wanted = wants.map((n) => pick(history.objects, n).oid);
        const had = haves.map((n) => pick(history.commits, n).oid);
        const lines = [
          ...wanted.map((oid, i) => `want ${oid}${!v2 && i === 0 ? `${band} ofs-delta${includeTag ? " include-tag" : ""}` : ""}`),
          ...(v2 && includeTag ? ["include-tag"] : []),
          ...(unknown ? [`have ${"2".repeat(40)}`] : []),
          ...had.map((oid) => `have ${oid}`),
        ];
        const encoded = lines.map((line) => encodePktLine(`${line}\n`));
        const { body } = await handleGitUploadPack(
          store,
          concatBytes(v2 ? [encodePktLine("command=fetch"), DELIM_PKT, ...encoded, encodePktLine("done\n"), FLUSH_PKT] : [...encoded, FLUSH_PKT, encodePktLine("done\n")]),
          { gitProtocol: v2 ? "version=2" : null },
        );

        const objects = await parsePackfile(readPack(body, v2 || band !== ""));
        const received = new Set(objects.map((object) => object.oid));
        const known = closure(store.objects, had);
        const needed = new Set([...closure(store.objects, wanted)].filter((oid) => !known.has(oid)));
        expect([...needed].filter((oid) => !received.has(oid))).toEqual([]);
        const extra = objects.filter((object) => !needed.has(object.oid));
        if (!includeTag) expect(extra).toEqual([]);
        for (const tag of extra) {
          expect(tag.type).toBe("tag");
          expect(known.has(tag.oid)).toBe(false);
        }
        if (includeTag) {
          for (const tag of history.objects.filter((object) => object.type === "tag")) {
            let target = tag;
            while (target.type === "tag") target = store.objects.get(objectLinks(target)[0]!.oid)!;
            if (needed.has(target.oid) && !known.has(tag.oid)) expect(received.has(tag.oid)).toBe(true);
          }
        }
      }),
      fuzzParameters(300),
    );
  });

  it("answers garbage as the client's mistake and leaves the repository alone", async () => {
    const wordArb = fc.constantFrom("want", "have", "done", "command=fetch", "command=ls-refs", "command=x", "ref-prefix", "peel", "shallow", "deepen 1", " ", "\n", "\0", "refs/heads/main", ZERO_OID, "3".repeat(40), "é", "report-status", "atomic");
    const lineArb = fc.oneof(
      { weight: 6, arbitrary: fc.array(wordArb, { maxLength: 6 }).map((words) => encodePktLine(words.join(" "))) },
      { weight: 1, arbitrary: fc.constantFrom(FLUSH_PKT, DELIM_PKT) },
      { weight: 1, arbitrary: fc.uint8Array({ maxLength: 20 }) },
    );
    await fc.assert(
      fc.asyncProperty(fc.array(lineArb, { maxLength: 10 }), fc.constantFrom("version=2", "version=1", null), async (chunks, gitProtocol) => {
        const store = new MemoryGitStore();
        const commit = createGitCommit({ tree: createGitTree([]).oid, message: "kept", timestampSec: 0 });
        await store.putObjects([commit, createGitTree([])]);
        store.refs.set("refs/heads/kept", commit.oid);
        const refs = new Map(store.refs);
        const body = concatBytes(chunks);
        for (const handle of [() => handleGitUploadPack(store, body, { gitProtocol }), () => handleGitReceivePack(store, body)]) {
          await handle().catch((err) => expect(err).toBeInstanceOf(GitProtocolError));
        }
        expect(store.refs).toEqual(refs);
      }),
      fuzzParameters(2_000),
    );
  });

  it("stops looking for objects as soon as it has found them all", async () => {
    await fc.assert(
      fc.asyncProperty(historyArb, fc.nat(), async (history, n) => {
        const store = new MemoryGitStore();
        await store.putObjects(history.objects);
        const target = pick(history.objects, n).oid;
        const roots = history.commits.map((commit) => commit.oid);
        const found = await collectReachableOids(store, roots, { stopWhenFound: new Set([target]) });
        expect(found.has(target)).toBe(closure(store.objects, roots).has(target));
      }),
      fuzzParameters(200),
    );
  });
});

function isComplete(objects: ReadonlyMap<string, GitObject>, oid: string): boolean {
  try {
    closure(objects, [oid]);
    return true;
  } catch {
    return false;
  }
}

/** The pack in an answer: after its first line, in sideband lines or bare. */
function readPack(body: Uint8Array, sideband: boolean): Uint8Array {
  if (!sideband) return body.subarray(Number.parseInt(new TextDecoder().decode(body.subarray(0, 4)), 16));
  const { lines } = decodePktLines(body);
  return concatBytes(lines.slice(1).map((line) => (line.kind === "data" ? line.bytes.subarray(1) : new Uint8Array())));
}
