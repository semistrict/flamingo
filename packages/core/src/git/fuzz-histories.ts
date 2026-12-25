import * as fc from "fast-check";
import { createGitBlob, createGitCommit, createGitTree, hashGitObject, objectLinks, type GitObject } from "./objects.ts";
import { concatBytes, decodePktLines } from "./pkt-line.ts";
import { MemoryGitStore } from "./testing.ts";

/** Random histories, and what must be true of them, for the fuzz tests in this directory. */

function createTag(target: GitObject, name: string): GitObject {
  const content = new TextEncoder().encode(`object ${target.oid}\ntype ${target.type}\ntag ${name}\ntagger T <t@example.test> 1700000000 +0000\n\n${name}\n`);
  return { oid: hashGitObject("tag", content), type: "tag", content };
}

export interface History {
  commits: GitObject[];
  /** Every object, each after all it leads to. */
  objects: GitObject[];
}

/** A random graph of commits sharing trees and blobs, with tags on some, and tags on tags. */
export const historyArb: fc.Arbitrary<History> = fc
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

export const pick = <T>(items: readonly T[], n: number): T => items[n % items.length]!;

/**
 * Everything `roots` lead to, by definition rather than by the code under test. The commits in
 * `boundary` count as having no parents.
 */
export function closure(
  objects: ReadonlyMap<string, GitObject>,
  roots: Iterable<string>,
  boundary: ReadonlySet<string> = new Set(),
): Set<string> {
  const seen = new Set<string>();
  const visit = (oid: string): void => {
    if (seen.has(oid)) return;
    const object = objects.get(oid);
    if (!object) throw new Error(`Object ${oid} is missing.`);
    seen.add(oid);
    for (const link of objectLinks(object)) {
      if (link.type !== "commit" || object.type !== "commit" || !boundary.has(oid)) visit(link.oid);
    }
  };
  for (const root of roots) visit(root);
  return seen;
}

/** A store of the whole history, with a ref to every commit and tag. */
export async function storeOf(history: History): Promise<MemoryGitStore> {
  const store = new MemoryGitStore();
  await store.putObjects(history.objects);
  for (const [i, object] of history.objects.entries()) {
    if (object.type === "commit" || object.type === "tag") store.refs.set(`refs/tags/${i}`, object.oid);
  }
  return store;
}

/** The pack in the answer to a fetch, in sideband lines or bare. */
export function readPack(body: Uint8Array, sideband: boolean): Uint8Array {
  if (!sideband) return body.subarray(Number.parseInt(new TextDecoder().decode(body.subarray(0, 4)), 16));
  const { lines } = decodePktLines(body);
  const start = lines.findIndex((line) => line.kind === "data" && /^(packfile|NAK|ACK )/.test(line.text));
  return concatBytes(lines.slice(start + 1).map((line) => (line.kind === "data" ? line.bytes.subarray(1) : new Uint8Array())));
}
