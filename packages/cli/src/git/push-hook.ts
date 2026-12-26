import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { runGit, type GitRunOptions } from "./run-git.ts";

/** Set for a `git push` whose build is uploaded already. */
export const NO_PUSH_HOOK = "FLAMINGO_NO_PUSH_HOOK";

const MARK = "Written by `flamingo git install-hook`";
/** What the hook runs, unless told otherwise. */
export const PUSH_HOOK_COMMAND = 'npx --yes @semistrict/flamingo git pre-push "$@"';

const hookScript = (command: string) => `#!/bin/sh
# Builds the site of a commit that is pushed to Flamingo and uploads the build, which the push then
# puts live. Pushes to anywhere else go on as they are. ${MARK}.
case "$2" in */v1/orgs/*/sites/*/git) ;; *) exit 0 ;; esac
[ -n "$${NO_PUSH_HOOK}" ] && exit 0
exec ${command}
`;

export type InstalledHook =
  | { installed: true; path: string }
  /** `theirs`: the repository has a hook of its own, or a tool that manages them. `read_only`: this process may not write there. */
  | { installed: false; reason: "theirs" | "read_only"; path: string; add: string };

/**
 * Have plain `git push` build the site first. A hook that is not ours stays as it is, and one that
 * cannot be written is no error: sandboxes of coding agents keep them from hooks, and `flamingo deploy`
 * needs none. Without `command`, a hook of ours stays too, whatever it was told to run.
 */
export async function installPushHook(git: Pick<GitRunOptions, "cwd" | "env">, command?: string): Promise<InstalledHook> {
  const [place, managed] = await Promise.all([
    runGit(["rev-parse", "--git-path", "hooks/pre-push"], git),
    runGit(["config", "--get", "core.hooksPath"], git),
  ]);
  const path = resolve(git.cwd, place.stdout.trim());
  const existing = await readFile(path, "utf8").catch(() => null);
  const add = command ?? PUSH_HOOK_COMMAND;
  if (managed.stdout.trim() !== "" || (existing !== null && !existing.includes(MARK))) {
    return { installed: false, reason: "theirs", path, add };
  }
  if (existing !== null && command === undefined) return { installed: true, path };
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, hookScript(add));
    await chmod(path, 0o755);
  } catch (err) {
    if (!["EACCES", "EPERM", "EROFS"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
    return { installed: false, reason: "read_only", path, add };
  }
  return { installed: true, path };
}
