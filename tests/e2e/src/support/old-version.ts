import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildWorker, REPO_DIR, run } from "./worker-process.ts";

/**
 * The last version of Flamingo that stored data in plaintext, built in a `git worktree` of its
 * own in a temporary directory, for the upgrade test:
 * - {@link LAST_PLAINTEXT_COMMIT} unless `FLAMINGO_E2E_OLD_REF` names another commit.
 * - The worktree is removed afterwards, unless `FLAMINGO_E2E_KEEP_OLD_BUILD=1` keeps it (and a
 *   later run with the same commit reuses its build).
 */

/** `main` right before every database started encrypting its data (an ancestor of this checkout). */
export const LAST_PLAINTEXT_COMMIT = "0b9528cca4bb900c3b129847cd4ccf5bb8be4c70";
const BUILT_MARKER = ".flamingo-e2e-built";

export interface OldVersion {
  ref: string;
  sha: string;
  appDir: string;
  dispose(): Promise<void>;
}

async function resolveCommit(ref: string, logFile: string): Promise<string | null> {
  try {
    return (await run("git", ["rev-parse", "--verify", `${ref}^{commit}`], { cwd: REPO_DIR, logFile })).trim();
  } catch {
    return null;
  }
}

export async function prepareOldVersion(logFile: string): Promise<OldVersion> {
  const ref = process.env.FLAMINGO_E2E_OLD_REF ?? LAST_PLAINTEXT_COMMIT;
  const sha = await resolveCommit(ref, logFile);
  if (!sha) throw new Error(`Cannot resolve the old version's git ref '${ref}' (see ${logFile}).`);

  const keep = process.env.FLAMINGO_E2E_KEEP_OLD_BUILD === "1";
  const dir = path.join(os.tmpdir(), `flamingo-e2e-old-${sha.slice(0, 12)}`);
  const marker = path.join(dir, BUILT_MARKER);
  if (!(keep && existsSync(marker))) {
    await removeWorktree(dir, logFile);
    mkdirSync(path.dirname(dir), { recursive: true });
    await run("git", ["worktree", "add", "--detach", dir, sha], { cwd: REPO_DIR, logFile });
    await run("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], { cwd: dir, logFile, env: { CI: "1" } });
    await buildWorker(dir, logFile);
    writeFileSync(marker, `${sha}\n`);
  }
  return {
    ref,
    sha,
    appDir: path.join(dir, "apps/cloudflare"),
    dispose: async () => {
      if (!keep) await removeWorktree(dir, logFile);
    },
  };
}

async function removeWorktree(dir: string, logFile: string): Promise<void> {
  if (existsSync(dir)) {
    await run("git", ["worktree", "remove", "--force", dir], { cwd: REPO_DIR, logFile }).catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
  await run("git", ["worktree", "prune"], { cwd: REPO_DIR, logFile }).catch(() => undefined);
}
