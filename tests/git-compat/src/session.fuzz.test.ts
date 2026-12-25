import * as fc from "fast-check";
import { afterAll, beforeAll, expect, it } from "vitest";
import { expectSameClone, expectSameContents, expectSameLsRemote, expectSamePush } from "./compare.ts";
import { fuzzParameters, fuzzTimeout } from "@flamingo/core/git/testing";
import { git, runGit } from "./git.ts";
import { commit, lines, noise, START_TIME } from "./history.ts";
import { onBoth, PROTOCOLS, runRemoteGit, ServerPair, type RepoPair } from "./servers.ts";

/**
 * Days in the life of a repository: a random history is written, pushed in every way `git push`
 * knows and fetched by a clone that keeps up now and then. After every step Flamingo must have
 * answered as Git's own server did, and at the end both must hold the same repository.
 */

let servers: ServerPair;
beforeAll(async () => {
  servers = await ServerPair.start();
});
afterAll(() => servers?.close());

const MAIN = "refs/heads/main";
/** `x` and `x/y` cannot exist at once, but one can replace the other. */
const branchArb = fc.constantFrom(MAIN, "refs/heads/x", "refs/heads/x/y", "refs/heads/z");
const tagArb = fc.constantFrom("refs/tags/v1", "refs/tags/v2", "refs/tags/v2/rc");
const refArb = fc.oneof(branchArb, tagArb);
const protocol = fc.constantFrom(...PROTOCOLS);

const stepArb = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      do: fc.constant("commit" as const),
      branch: branchArb,
      merge: fc.option(fc.nat(), { freq: 3 }),
      file: fc.constantFrom("f", "g", "dir/f", "dir/g"),
      /** Made into content only when written, so that a failure prints as steps and not as files. */
      content: fc.oneof(
        fc.record({ editedLine: fc.nat(400) }),
        fc.record({ noiseBytes: fc.constantFrom(0, 1, 65_536, 70_000), seed: fc.nat(3) }),
        fc.constant("deleted" as const),
      ),
    }),
  },
  { weight: 2, arbitrary: fc.record({ do: fc.constant("point" as const), ref: refArb, at: fc.nat(), annotated: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("delete" as const), ref: refArb }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("repack" as const) }) },
  {
    weight: 5,
    arbitrary: fc.record({
      do: fc.constant("push" as const),
      args: fc.constantFrom(
        ["refs/heads/*:refs/heads/*"],
        ["--force", "refs/heads/*:refs/heads/*", "refs/tags/*:refs/tags/*"],
        ["--atomic", "refs/heads/*:refs/heads/*", "refs/tags/*:refs/tags/*"],
        ["--atomic", "--force", "--prune", "refs/heads/*:refs/heads/*"],
        ["--follow-tags", "refs/heads/*:refs/heads/*"],
        ["--mirror"],
        ["--no-thin", "--force", "refs/heads/*:refs/heads/copy/*"],
        [":refs/heads/x", ":refs/tags/v1"],
      ),
      protocol,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      do: fc.constant("fetch" as const),
      args: fc.constantFrom(
        ["+refs/heads/*:refs/remotes/origin/*"],
        ["--prune", "+refs/heads/*:refs/remotes/origin/*"],
        ["--no-tags", "+refs/heads/main:refs/remotes/origin/main"],
        ["--prune", "--force", "--tags", "+refs/heads/*:refs/remotes/origin/*"],
        ["--depth=1", "+refs/heads/main:refs/remotes/origin/main"],
        ["--depth=2", "+refs/heads/*:refs/remotes/origin/*"],
        ["--depth=4", "--tags", "--force", "+refs/heads/*:refs/remotes/origin/*"],
        [`--shallow-since=${START_TIME + 5}`, "+refs/heads/*:refs/remotes/origin/*"],
        ["--shallow-exclude=x", "+refs/heads/*:refs/remotes/origin/*"],
        // Refused by a complete clone.
        ["--unshallow", "+refs/heads/*:refs/remotes/origin/*"],
      ),
      protocol,
    }),
  },
);
const cloneArgsArb = fc.constantFrom([], ["--depth=1"]);
type Step = typeof stepArb extends fc.Arbitrary<infer T> ? T : never;

function contentOf(content: Extract<Step, { do: "commit" }>["content"]): string | Uint8Array | null {
  if (content === "deleted") return null;
  return "editedLine" in content ? lines(400, content.editedLine) : noise(content.noiseBytes, content.seed);
}

async function commitsOf(repo: string): Promise<string[]> {
  return (await git(repo, ["rev-list", "--all"])).split("\n").filter(Boolean);
}

async function take(step: Step, work: string, pair: RepoPair, clones: { reference: string; flamingo: string }, time: number): Promise<void> {
  switch (step.do) {
    case "commit": {
      const tip = (await runGit(work, ["rev-parse", "--verify", "--quiet", `${step.branch}^0`])).stdout.toString().trim();
      const others = step.merge === null ? [] : await commitsOf(work);
      const merged = others.length > 0 ? others[step.merge! % others.length]! : null;
      const parents = [...new Set([tip || MAIN, merged].filter((p): p is string => Boolean(p)))];
      // A ref in the way (`x` for `x/y`) makes fast-import fail: then nothing was committed.
      await commit(work, { ref: step.branch, parents, message: "step\n", time, files: [{ path: step.file, content: contentOf(step.content) }] }).catch(() => {});
      return;
    }
    case "point": {
      const commits = await commitsOf(work);
      const target = commits[step.at % commits.length]!;
      if (step.annotated && step.ref.startsWith("refs/tags/")) {
        await runGit(work, ["tag", "--force", "-a", "-m", "tag", step.ref.slice("refs/tags/".length), target]);
      } else await runGit(work, ["update-ref", step.ref, target]);
      return;
    }
    case "delete":
      // Refused if the ref does not exist and another is in its place, as `x/y` is in that of `x`.
      if (step.ref !== MAIN) await runGit(work, ["update-ref", "-d", step.ref]);
      return;
    case "repack":
      await git(work, ["repack", "-adfq", "--window=50"]);
      return;
    case "push":
      await expectSamePush(pair, work, step.args, step.protocol);
      return;
    case "fetch": {
      const codes = await onBoth(pair, async (repo, name) =>
        (await runRemoteGit(repo, clones[name], ["fetch", "--quiet", repo.url, ...step.args], { protocol: step.protocol })).code,
      );
      expect(codes.flamingo).toBe(codes.reference);
      await expectSameContents(clones);
    }
  }
}

it("serves random histories, pushes and fetches as Git's own server does", { timeout: fuzzTimeout(180_000) }, async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(stepArb, { minLength: 4, maxLength: 25 }), protocol, cloneArgsArb, async (steps, version, cloneArgs) => {
      const pair = await servers.createRepos();
      const work = await servers.workspace.initRepo("work.git", ["--bare"]);
      await commit(work, { ref: MAIN, message: "root\n", files: [{ path: "f", content: lines(400) }] });
      await expectSamePush(pair, work, [MAIN], version);
      const clones = await expectSameClone(servers, pair, ["--bare", ...cloneArgs], version);

      for (const [i, step] of steps.entries()) await take(step, work, pair, clones, START_TIME + 1 + i);

      await expectSameLsRemote(pair, ["--symref", ""], version);
      await expectSameClone(servers, pair, ["--mirror"], version);
    }),
    fuzzParameters(15),
  );
});
