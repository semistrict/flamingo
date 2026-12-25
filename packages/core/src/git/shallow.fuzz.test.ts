import * as fc from "fast-check";
import { expect, it } from "vitest";
import { GitProtocolError } from "./errors.ts";
import { closure, historyArb, pick, readPack, storeOf } from "./fuzz-histories.ts";
import { parseCommitObject, type GitObject } from "./objects.ts";
import { parsePackfile } from "./pack.ts";
import { concatBytes, decodePktLines, DELIM_PKT, encodePktLine, FLUSH_PKT } from "./pkt-line.ts";
import { fuzzParameters, fuzzTimeout } from "./testing.ts";
import { handleGitUploadPack } from "./upload-pack.ts";

/** Fetches into clones cut off at random places, against what `--depth` and the like promise. */

/** Commits are a second apart, the first at this time (`historyArb`). */
const START = 1_700_000_000;

const moveArb = fc.oneof(
  fc.constant({ kind: "stay" as const }),
  fc.constant({ kind: "unshallow" as const }),
  fc.record({ kind: fc.constant("depth" as const), depth: fc.integer({ min: 1, max: 6 }) }),
  fc.record({ kind: fc.constant("deepen" as const), by: fc.integer({ min: 1, max: 4 }) }),
  fc.record({ kind: fc.constant("select" as const), since: fc.option(fc.nat(9)), not: fc.option(fc.nat()) }),
);
type Move = typeof moveArb extends fc.Arbitrary<infer T> ? T : never;

function parentsOf(objects: ReadonlyMap<string, GitObject>, oid: string): readonly string[] {
  return parseCommitObject(objects.get(oid)!.content).parents;
}

/** How far each commit is from the nearest of `tips`, which are at depth 1. */
function depths(objects: ReadonlyMap<string, GitObject>, tips: readonly string[]): Map<string, number> {
  const found = new Map<string, number>();
  const visit = (oid: string, depth: number): void => {
    if ((found.get(oid) ?? Infinity) <= depth) return;
    found.set(oid, depth);
    for (const parent of parentsOf(objects, oid)) visit(parent, depth + 1);
  };
  for (const tip of tips) visit(tip, 1);
  return found;
}

/** The commits that the client is promised, or `null` for a request that selects none. */
function promised(
  objects: ReadonlyMap<string, GitObject>,
  commits: readonly GitObject[],
  wants: readonly string[],
  boundary: ReadonlySet<string>,
  move: Move,
): Set<string> | null {
  const all = depths(objects, wants);
  const within = (limit: number) => new Set([...all].filter(([, depth]) => depth <= limit).map(([oid]) => oid));
  switch (move.kind) {
    case "stay":
      return commitsIn(objects, closure(objects, wants, boundary));
    case "unshallow":
      return within(Infinity);
    case "depth":
      return within(move.depth);
    case "deepen": {
      const nearest = Math.min(...[...boundary].map((oid) => all.get(oid) ?? Infinity));
      return within(nearest + move.by);
    }
    case "select": {
      const excluded = move.not === null ? new Set<string>() : closure(objects, [pick(commits, move.not).oid]);
      const recent = new Set(commits.slice(move.since ?? 0).map((commit) => commit.oid));
      const isKept = (oid: string) => all.has(oid) && recent.has(oid) && !excluded.has(oid);
      const kept = commits.map((commit) => commit.oid).filter(isKept);
      if (kept.length === 0) return null;
      // A commit has all its parents or none, so one that is not kept hides the others of a merge.
      const isWhole = (oid: string) => isKept(oid) && parentsOf(objects, oid).every(isKept);
      const cutOff = new Set([...kept, ...boundary].filter((oid) => !isWhole(oid)));
      return commitsIn(objects, closure(objects, wants, cutOff));
    }
  }
}

function commitsIn(objects: ReadonlyMap<string, GitObject>, oids: Iterable<string>): Set<string> {
  return new Set([...oids].filter((oid) => objects.get(oid)!.type === "commit"));
}

function moveLines(move: Move, refOf: (n: number) => string, v2: boolean): string[] {
  switch (move.kind) {
    case "stay":
      return [];
    case "unshallow":
      return ["deepen 2147483647"];
    case "depth":
      return [`deepen ${move.depth}`];
    case "deepen":
      return [`deepen ${move.by}`, ...(v2 ? ["deepen-relative"] : [])];
    case "select":
      return [
        ...(move.since === null ? [] : [`deepen-since ${START + move.since}`]),
        ...(move.not === null ? [] : [`deepen-not ${refOf(move.not)}`]),
      ];
  }
}

it("cuts a history where asked, and sends what the client lacks up to there and nothing else", { timeout: fuzzTimeout(60_000) }, async () => {
  const requestArb = fc.record({
    wants: fc.array(fc.nat(), { minLength: 1, maxLength: 3 }),
    haves: fc.array(fc.nat(), { maxLength: 3 }),
    /** How deep the client's clone of `haves` is, `null` for a complete one. */
    cloned: fc.option(fc.integer({ min: 1, max: 4 }), { freq: 4 }),
    move: moveArb,
    v2: fc.boolean(),
  });
  await fc.assert(
    fc.asyncProperty(historyArb, requestArb, async (history, { wants, haves, cloned, move, v2 }) => {
      const store = await storeOf(history);
      const commitAt = (n: number) => pick(history.commits, n);
      const wanted = wants.map((n) => commitAt(n).oid);
      const had = haves.map((n) => commitAt(n).oid);
      const boundary = new Set([...depths(store.objects, had)].filter(([, depth]) => depth === cloned).map(([oid]) => oid));
      const owned = closure(store.objects, had, boundary);

      const refOf = (n: number) => [...store.refs].find(([, oid]) => oid === commitAt(n).oid)![0].slice("refs/tags/".length);
      const args = [
        ...wanted.map((oid, i) => `want ${oid}${!v2 && i === 0 ? ` side-band-64k${move.kind === "deepen" ? " deepen-relative" : ""}` : ""}`),
        ...[...boundary].map((oid) => `shallow ${oid}`),
        ...moveLines(move, refOf, v2),
      ].map((line) => encodePktLine(`${line}\n`));
      const offers = [...had.map((oid) => `have ${oid}\n`), "done\n"].map(encodePktLine);
      const fetch = handleGitUploadPack(
        store,
        concatBytes(v2 ? [encodePktLine("command=fetch"), DELIM_PKT, ...args, ...offers, FLUSH_PKT] : [...args, FLUSH_PKT, ...offers]),
        { gitProtocol: v2 ? "version=2" : null },
      );
      const asksNothing = move.kind === "select" && move.since === null && move.not === null;
      const expected = promised(store.objects, history.commits, wanted, boundary, asksNothing ? { kind: "stay" } : move);
      if (!expected) {
        await expect(fetch).rejects.toBeInstanceOf(GitProtocolError);
        return;
      }

      const { body } = await fetch;
      const after = new Set(boundary);
      for (const line of decodePktLines(body).lines) {
        const [, verb, oid] = (line.kind === "data" && /^(shallow|unshallow) (\S+)\n$/.exec(line.text)) || [];
        if (verb === "shallow") {
          expect(after.has(oid!)).toBe(false);
          after.add(oid!);
        }
        if (verb === "unshallow") expect(after.delete(oid!)).toBe(true);
      }

      // Nothing is sent twice or in vain, and with it the client has all its tips lead to up to its boundary, which is
      // where it was promised to be.
      const received = await parsePackfile(readPack(body, true));
      expect(received.filter((object) => owned.has(object.oid))).toEqual([]);
      const holds = new Map([...owned].map((oid) => [oid, store.objects.get(oid)!]));
      for (const object of received) holds.set(object.oid, object);
      const reachable = closure(holds, [...had, ...wanted], after);
      expect(received.filter((object) => !reachable.has(object.oid))).toEqual([]);
      // Selecting may put the boundary at a commit that a merge above it hides.
      if (move.kind !== "select") expect([...after].filter((oid) => !holds.has(oid))).toEqual([]);
      expect(commitsIn(store.objects, closure(holds, wanted, after))).toEqual(expected);
    }),
    fuzzParameters(1_000),
  );
});
