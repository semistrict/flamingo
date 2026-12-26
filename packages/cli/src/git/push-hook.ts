import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { runGit, type GitRunOptions } from "./run-git.ts";

/** Set for a `git push` whose build is uploaded already. */
export const NO_PUSH_HOOK = "FLAMINGO_NO_PUSH_HOOK";

const MARK = "Written by `flamingo git install-hook`";
const COMMAND = 'npx --yes @semistrict/flamingo git pre-push "$@"';

const hookScript = (command: string) => `#!/bin/sh
# Builds the site of a commit that is pushed to Flamingo and uploads the build, which the push then
# puts live. Pushes to anywhere else go on as they are. ${MARK}.
case "$2" in */v1/orgs/*/sites/*/git) ;; *) exit 0 ;; esac
[ -n "$${NO_PUSH_HOOK}" ] && exit 0
exec ${command}
`;

export type InstalledHook =
  | { installed: true; path: string }
  /** The repository has a hook of its own, or a tool that manages them. */
  | { installed: false; path: string; add: string };

/** Have plain `git push` build the site first. A hook that is not ours stays as it is. */
export async function installPushHook(git: Pick<GitRunOptions, "cwd" | "env">, command = COMMAND): Promise<InstalledHook> {
  const [place, managed] = await Promise.all([
    runGit(["rev-parse", "--git-path", "hooks/pre-push"], git),
    runGit(["config", "--get", "core.hooksPath"], git),
  ]);
  const path = resolve(git.cwd, place.stdout.trim());
  const existing = await readFile(path, "utf8").catch(() => null);
  if (managed.stdout.trim() !== "" || (existing !== null && !existing.includes(MARK))) {
    return { installed: false, path, add: command };
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, hookScript(command));
  await chmod(path, 0o755);
  return { installed: true, path };
}
