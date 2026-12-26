import { resolve } from "node:path";
import { gitBlobTooLargeMessage, MAX_GIT_BLOB_BYTES } from "@flamingo/core/git";
import { BUILD_FOLLOWS_HEADER, FlamingoError } from "@flamingo/protocol";
import { PROJECT_CONFIG_FILENAMES } from "../config.ts";
import { installPushHook, NO_PUSH_HOOK } from "../git/push-hook.ts";
import { runGit, type GitRunOptions } from "../git/run-git.ts";
import { configureCredentialHelper, gitCredentialHelperValue, type GitStatusInfo } from "../git/site-repo.ts";

type GitAt = Pick<GitRunOptions, "cwd" | "env">;

/** The commit `flamingo deploy` deploys: the one checked out in `dir`. */
export async function requireHeadCommit(git: GitAt): Promise<string> {
  const dir = resolve(git.cwd);
  const inside = await runGit(["rev-parse", "--is-inside-work-tree"], git);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    throw new FlamingoError("INVALID_QUERY", `'${dir}' is not inside a Git repository.`, {
      details: { dir },
      hint: "Initialize Git (`git init -b main && git add -A && git commit -m 'init'`) before running `npx @semistrict/flamingo deploy`.",
    });
  }

  const head = await runGit(["rev-parse", "--verify", "HEAD"], git);
  if (head.code !== 0 || !/^[0-9a-f]{40}$/i.test(head.stdout.trim())) {
    throw new FlamingoError("INVALID_QUERY", "Git repository has no commits yet (HEAD is unborn).", {
      details: { dir },
      hint: "Create an initial commit (`git add -A && git commit -m 'initial commit'`) before running `deploy`.",
    });
  }
  return head.stdout.trim().toLowerCase();
}

/** Refuse a commit with a file the site's repository would not take, before anything is sent. */
export async function requirePushableFiles(git: GitAt): Promise<void> {
  const tree = await runGit(["ls-tree", "-r", "-l", "HEAD"], git);
  if (tree.code !== 0) return;
  for (const line of tree.stdout.split(/\r?\n/)) {
    const match = /^\d+\s+blob\s+[0-9a-f]+\s+(\d+)\t(.+)$/.exec(line);
    if (!match) continue;
    const sizeBytes = Number(match[1]);
    const path = match[2]!;
    if (sizeBytes <= MAX_GIT_BLOB_BYTES) continue;
    throw new FlamingoError("INVALID_QUERY", gitBlobTooLargeMessage(sizeBytes, MAX_GIT_BLOB_BYTES, path), {
      details: { path, sizeBytes, maxBlobBytes: MAX_GIT_BLOB_BYTES },
      hint: "Remove the large file from Git history, upload it with `npx @semistrict/flamingo assets put` (or `assets_write` / `Asset.fromFile()`), attach `{ \"$asset\": \"ast_...\" }` to a record, and render the expanded `url` in your page.",
    });
  }
}

/** What the repository lists as changed or new, but for the file that links the project to its site. */
export async function uncommittedFiles(git: GitAt): Promise<string[]> {
  const status = await runGit(["status", "--porcelain"], git);
  const isProjectConfigLine = (line: string) =>
    PROJECT_CONFIG_FILENAMES.some((filename) => line.endsWith(` ${filename}`) || line.endsWith(`/${filename}`));
  return status.stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0 && !isProjectConfigLine(line));
}

/** Refuse uncommitted changes. */
export async function requireCleanTree(git: GitAt): Promise<void> {
  const dirtyFiles = await uncommittedFiles(git);
  if (dirtyFiles.length === 0) return;
  throw new FlamingoError("INVALID_QUERY", "Working tree has uncommitted changes.", {
    details: { dir: git.cwd, dirtyFiles },
    hint: "Commit your changes (`git add -A && git commit`) so deployed output matches Git source, or pass --allow-dirty.",
  });
}

/** The ref to push to: `branch` when given, else the branch checked out, else `main`. */
export async function resolvePushRef(git: GitAt, branch: string | undefined): Promise<string> {
  const wanted = branch?.trim();
  if (wanted) return wanted.startsWith("refs/") ? wanted : `refs/heads/${wanted}`;
  const current = await runGit(["symbolic-ref", "-q", "HEAD"], git);
  return (current.code === 0 && current.stdout.trim()) || "refs/heads/main";
}

export interface SourcePush {
  git: GitAt;
  repo: Pick<GitStatusInfo, "siteId" | "gitUrl">;
  token: string;
  commit: string;
  ref: string;
  force: boolean;
  /** A build of this commit will be published: until then the site is to go on serving what it does. */
  buildFollows: boolean;
}

/** Push the commit to the site's repository, and make that `origin` if the project has none. */
export async function pushSource({ git, repo, token, commit, ref, force, buildFollows }: SourcePush): Promise<void> {
  const { siteId, gitUrl } = repo;
  const header = buildFollows ? ["-c", `http.extraHeader=${BUILD_FOLLOWS_HEADER}: 1`] : [];
  const pushed = await runGit([...header, "push", gitUrl, `${force ? "+" : ""}HEAD:${ref}`], {
    ...git,
    token,
    env: { ...git.env, [NO_PUSH_HOOK]: "1" },
  });
  if (pushed.code !== 0) {
    const stderr = pushed.stderr.trim();
    if (isNonFastForwardStderr(stderr)) {
      throw new FlamingoError("VERSION_CONFLICT", `Git push rejected (remote has newer commits on ${ref}): ${stderr}`, {
        details: { siteId, gitUrl, commit, ref },
        hint: "Pull and rebase onto the latest remote commits (`git pull --rebase`), then re-run `npx @semistrict/flamingo deploy`. Pass --force only to intentionally overwrite remote history.",
      });
    }
    const refusal = remoteRefusal(stderr);
    if (refusal) {
      throw new FlamingoError("INVALID_QUERY", `The site refused the commit, and stays as it was:\n${refusal}`, {
        details: { siteId, gitUrl, commit, ref },
        hint: "Fix what is listed, commit it, then re-run `npx @semistrict/flamingo deploy`.",
      });
    }
    throw new FlamingoError("INTERNAL_ERROR", `Git push failed: ${stderr || `exit ${pushed.code}`}`, {
      details: { siteId, gitUrl, commit, ref, exitCode: pushed.code },
    });
  }

  await setUpPlainPush(gitUrl, git);
}

/** Have `git push` do by itself what a deploy does, from a project whose `origin` is the site, or that has none yet. */
async function setUpPlainPush(gitUrl: string, git: GitAt): Promise<void> {
  const origin = await runGit(["remote", "get-url", "origin"], git);
  if (origin.code !== 0) {
    await runGit(["remote", "add", "origin", gitUrl], git);
    await configureCredentialHelper(gitUrl, gitCredentialHelperValue(), git);
  } else if (origin.stdout.trim() !== gitUrl) return;
  // Clones made before there was a hook get it too.
  await installPushHook(git);
}

/** `[rejected]` is Git's own word, and `[remote rejected]` the site's, for which being behind is one reason of many. */
function isNonFastForwardStderr(stderr: string): boolean {
  return /^\s*! \[(?:rejected\]|remote rejected\].*non-fast-forward)/m.test(stderr);
}

/** What the site said on refusing a push; null when it was not the site that did. */
function remoteRefusal(stderr: string): string | null {
  if (!/^\s*! \[remote rejected\]/m.test(stderr)) return null;
  const said = [...stderr.matchAll(/^remote: (.*)$/gm)].map(([, line]) => line!.trimEnd()).filter(Boolean);
  return (said.length > 0 ? said : [stderr]).map((line) => `  ${line}`).join("\n");
}
