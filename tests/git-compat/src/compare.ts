import { expect } from "vitest";
import type { GitResult } from "./git.ts";
import { readContents } from "./history.ts";
import { onBoth, remoteGit, runRemoteGit, type Protocol, type RepoPair, type ServerPair } from "./servers.ts";

/** What `git push --porcelain` says became of each ref, without the server's own words for a refusal. */
export function pushOutcome(result: GitResult): { ok: boolean; refs: string[] } {
  const refs = result.stdout
    .toString("utf8")
    .split("\n")
    .filter((line) => /^[ +\-*=!]\t/.test(line))
    .map((line) => {
      const [flag, spec, summary = ""] = line.split("\t");
      return flag === "!" ? `! ${spec} ${summary.replace(/ \(.*/, "")}` : `${flag} ${spec} ${summary}`;
    })
    .sort();
  return { ok: result.code === 0, refs };
}

/** Push the same thing to both servers and require the same outcome for every ref. */
export async function expectSamePush(
  pair: RepoPair,
  source: string,
  args: readonly string[],
  protocol?: Protocol,
): Promise<{ ok: boolean; refs: string[]; output: string }> {
  const { reference, flamingo } = await onBoth(pair, (repo) =>
    runRemoteGit(repo, source, ["push", "--porcelain", repo.url, ...args], { protocol }),
  );
  const context = `git push ${args.join(" ")}\nreference: ${reference.stderr}\nflamingo: ${flamingo.stderr}`;
  expect(pushOutcome(flamingo), context).toEqual(pushOutcome(reference));
  return { ...pushOutcome(flamingo), output: `${flamingo.stdout.toString("utf8")}${flamingo.stderr}` };
}

export async function expectSameLsRemote(pair: RepoPair, args: readonly string[], protocol?: Protocol): Promise<string> {
  const { reference, flamingo } = await onBoth(pair, async (repo) => {
    const result = await runRemoteGit(repo, "/", ["ls-remote", ...args.slice(0, -1), repo.url, ...args.slice(-1).filter(Boolean)], { protocol });
    return `exit ${result.code}\n${result.stdout.toString("utf8")}`;
  });
  expect(flamingo).toBe(reference);
  return flamingo;
}

/** Clone both repositories the same way and require the same refs, the same objects and no corruption. */
export async function expectSameClone(
  servers: ServerPair,
  pair: RepoPair,
  args: readonly string[] = ["--mirror"],
  protocol?: Protocol,
): Promise<{ reference: string; flamingo: string }> {
  const dirs = await onBoth(pair, async (repo, name) => {
    const dir = servers.workspace.path(`${name}-clone`);
    await remoteGit(repo, "/", ["clone", "--quiet", ...args, repo.url, dir], { protocol });
    return dir;
  });
  await expectSameContents(dirs);
  return dirs;
}

export async function expectSameContents(dirs: { reference: string; flamingo: string }): Promise<void> {
  const [reference, flamingo] = await Promise.all([readContents(dirs.reference), readContents(dirs.flamingo)]);
  expect(flamingo).toEqual(reference);
  expect(flamingo.problems).toBe("");
}
