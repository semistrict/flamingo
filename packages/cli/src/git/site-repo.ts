import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runGit, type GitRunOptions } from "./run-git.ts";

/** What `site_inspect({ section: "git" })` answers. */
export interface GitStatusInfo {
  orgId: string;
  siteId: string;
  gitUrl: string;
  /** The branch the site is configured, and without a build served, from. */
  head: string;
  refs: Array<{ name: string; oid: string }>;
  objectCount: number;
  deploy: {
    /** Null when an old CLI deployed without naming it. */
    commit: string | null;
    /** Null while a build is live. */
    ref: string | null;
    /** Null while the site serves its files from `ref`. */
    buildId: string | null;
    deployedAt: string;
    deployedBy: string | null;
  } | null;
}

/** The credential helper written to a clone's `.git/config`. */
export function gitCredentialHelperValue(custom?: string): string {
  return custom?.trim() || "!npx @semistrict/flamingo git-credential";
}

/**
 * Have plain `git` in the repository ask `helper`, and nobody else, for this site's credentials. The
 * empty value first drops the helpers configured for every host: a keychain would keep each
 * short-lived token, and answer with it before `helper` can once it has expired.
 */
export async function configureCredentialHelper(
  gitUrl: string,
  helper: string,
  git: Pick<GitRunOptions, "cwd" | "env">,
): Promise<void> {
  const key = `credential.${gitUrl}.helper`;
  await runGit(["config", "--replace-all", key, ""], git);
  await runGit(["config", "--add", key, helper], git);
}

export async function ensureGitExcludeEntry(repoDir: string, entry: string): Promise<void> {
  const infoDir = join(repoDir, ".git", "info");
  const excludePath = join(infoDir, "exclude");
  try {
    await mkdir(infoDir, { recursive: true });
    const existing = await readFile(excludePath, "utf8").catch(() => "");
    const lines = existing.split(/\r?\n/).map((line) => line.trim());
    if (lines.includes(entry)) return;
    const suffix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    await writeFile(excludePath, `${existing}${suffix}${entry}\n`, "utf8");
  } catch {
    // Non-fatal if `.git` is a gitdir file (worktree/submodule) or read-only.
  }
}
