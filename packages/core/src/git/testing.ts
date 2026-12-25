import type { GitObject } from "./objects.ts";
import { ZERO_OID } from "./pkt-line.ts";
import { planRefUpdates } from "./ref-updates.ts";
import type { GitRefUpdateCommand, GitRepoStore } from "./repo-store.ts";

/** What tests of the Git code share, here and in `tests/git-compat`. */

export class MemoryGitStore implements GitRepoStore {
  head = "refs/heads/main";
  readonly refs = new Map<string, string>();
  readonly objects = new Map<string, GitObject>();

  async getHead() {
    return this.head;
  }

  async listRefs() {
    return [...this.refs].map(([name, oid]) => ({ name, oid }));
  }

  async readObject(oid: string) {
    return this.objects.get(oid) ?? null;
  }

  async objectType(oid: string) {
    return this.objects.get(oid)?.type ?? null;
  }

  async putObjects(objects: readonly GitObject[]) {
    for (const object of objects) this.objects.set(object.oid, object);
  }

  async applyRefUpdates(commands: readonly GitRefUpdateCommand[], options?: { atomic?: boolean }) {
    const results = planRefUpdates(await this.listRefs(), commands, options);
    for (const [i, { refName, newOid }] of commands.entries()) {
      if (!results[i]!.ok) continue;
      if (newOid === ZERO_OID) this.refs.delete(refName);
      else this.refs.set(refName, newOid);
    }
    return results;
  }
}

const scale = Number(process.env.GIT_FUZZ_SCALE ?? "1");

/**
 * How many cases a fuzz test tries, and from which seed. A plain run is the same every time, so it
 * cannot fail a deploy that changed nothing; `GIT_FUZZ_SEED=random GIT_FUZZ_SCALE=50` goes looking
 * for new failures, and fast-check prints the seed and path of one it finds.
 */
export function fuzzParameters(runs: number): { numRuns: number; seed: number } {
  const seed = process.env.GIT_FUZZ_SEED ?? "1";
  return { numRuns: Math.ceil(runs * scale), seed: seed === "random" ? Date.now() | 0 : Number(seed) };
}

/** A test's time limit, for as many more cases as `GIT_FUZZ_SCALE` asks for. */
export function fuzzTimeout(ms: number): number {
  return ms * Math.max(1, scale);
}
