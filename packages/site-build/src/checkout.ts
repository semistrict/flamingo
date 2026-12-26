import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * Calls `use` with a directory that holds the files of `tree` (a commit, or `commit:directory`) of
 * the Git repository at `repo`, whatever is checked out there. It is gone afterwards.
 */
export async function withCheckout<T>({ repo, tree }: { repo: string; tree: string }, use: (dir: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "flamingo-checkout-"));
  try {
    const dir = join(root, "files");
    // An index of its own, so that the repository's stays as it is. A hook has variables of Git's for others.
    const { stdout } = await run("git", ["rev-parse", "--absolute-git-dir"], { cwd: repo });
    const env = { ...process.env, GIT_DIR: stdout.trim(), GIT_INDEX_FILE: join(root, "index"), GIT_WORK_TREE: root, GIT_PREFIX: "" };
    await run("git", ["read-tree", tree], { cwd: root, env });
    await run("git", ["checkout-index", "--all", `--prefix=${dir}/`], { cwd: root, env });
    return await use(dir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
