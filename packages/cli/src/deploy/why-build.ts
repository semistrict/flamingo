import { readFile } from "node:fs/promises";
import { basename, relative, sep } from "node:path";
import { createGitBlob } from "@flamingo/core/git";
import { isIgnoredSiteFile } from "@flamingo/protocol";
import type { BuiltSite } from "@flamingo/site-build";
import { runGit } from "../git/run-git.ts";
import type { GitStatusInfo } from "../git/site-repo.ts";
import type { LoadedProject } from "../project/types.ts";

const MAIN_REF = "refs/heads/main";

export interface DeployFacts {
  project: Pick<LoadedProject, "dir" | "manifestPath" | "manifest"> & { siteDir: string };
  /** What the site directory makes now, after `site.build`. */
  built: Pick<BuiltSite, "files" | "entry">;
  commit: string;
  /** The ref the commit is pushed to; null when it is not pushed. */
  pushRef: string | null;
  /** The site's repository before the push; null for a site still to be created. */
  repo: Pick<GitStatusInfo, "head" | "refs" | "deploy"> | null;
  env?: Record<string, string | undefined>;
}

/**
 * Why deploying takes a build, in words for people; null when pushing the commit is enough, because
 * the site then serves exactly the project's files from its repository.
 */
export async function whyBuildIsNeeded(facts: DeployFacts): Promise<string | null> {
  const { project, pushRef, commit, repo } = facts;
  const site = project.manifest.site;
  if (site?.build) return "site.build is set";
  if (facts.built.entry) return `${facts.built.entry} is an app`;
  if (site?.dir?.split("/").includes("..")) return `the site cannot find '${site.dir}' in Git, because of its '..'`;

  if (pushRef === null) return "the commit is not pushed";
  const served = servedRef(repo, pushRef);
  if (pushRef !== served) return `the commit goes to ${pushRef}, and the site is served from ${served}`;
  const servesFiles = repo?.deploy?.commit === commit && repo.deploy.ref !== null && repo.deploy.buildId === null;
  if (hasCommit(repo, served, commit) && !servesFiles) return "the site already has this commit, and serves something else";

  const git = { cwd: project.dir, env: facts.env };
  const prefix = await runGit(["rev-parse", "--show-prefix"], git);
  if (prefix.stdout.trim() !== "") return "the project is not at the top of its Git repository";
  if (!(await isManifestCommitted(facts))) return `${basename(project.manifestPath)} differs from the commit`;
  if (!(await areFilesCommitted(facts))) return "the site directory differs from the commit";
  return null;
}

/** Whether pushing the commit puts it live: only a push that moves the branch the site is served from does. */
export function goesLiveWithPush({ pushRef, commit, repo }: Pick<DeployFacts, "commit" | "pushRef" | "repo">): boolean {
  return pushRef !== null && pushRef === servedRef(repo, pushRef) && !hasCommit(repo, pushRef, commit);
}

function hasCommit(repo: DeployFacts["repo"], ref: string, commit: string): boolean {
  return repo?.refs.some(({ name, oid }) => name === ref && oid === commit) ?? false;
}

/** The branch the site serves files from once `pushRef` is pushed: `main`, else `HEAD`, which a first branch becomes. */
export function servedRef(repo: Pick<GitStatusInfo, "head" | "refs"> | null, pushRef: string): string {
  const exists = (name: string) => repo?.refs.some((ref) => ref.name === name) ?? false;
  if (pushRef === MAIN_REF || exists(MAIN_REF)) return MAIN_REF;
  const head = repo?.head ?? MAIN_REF;
  return !exists(head) && pushRef.startsWith("refs/heads/") ? pushRef : head;
}

async function isManifestCommitted({ project, commit, env }: DeployFacts): Promise<boolean> {
  const committed = await runGit(["rev-parse", "--verify", "--quiet", `${commit}:${basename(project.manifestPath)}`], {
    cwd: project.dir,
    env,
  });
  return committed.stdout.trim() === createGitBlob(await readFile(project.manifestPath)).oid;
}

/** Whether the commit's site directory holds the very same files, apart from those a site leaves out. */
async function areFilesCommitted({ project, built: { files }, commit, env }: DeployFacts): Promise<boolean> {
  const siteDir = relative(project.dir, project.siteDir).split(sep).join("/");
  const tree = await runGit(["ls-tree", "-r", "-z", `${commit}:${siteDir}`], { cwd: project.dir, env });
  if (tree.code !== 0) return files.length === 0;

  const ignore = project.manifest.site?.ignore ?? [];
  const committed = new Map<string, string>();
  for (const line of tree.stdout.split("\0")) {
    const entry = /^(\d+) \w+ ([0-9a-f]+)\t([^]+)$/.exec(line);
    if (!entry) continue;
    const [, mode, oid, path] = entry;
    if (!isIgnoredSiteFile(path!, ignore, { isProjectDir: siteDir === "" })) committed.set(path!, isRegularFile(mode!) ? oid! : "");
  }
  return (
    committed.size === files.length && files.every((file) => committed.get(file.path) === createGitBlob(file.bytes).oid)
  );
}

/** Not a symbolic link or a submodule, which a site directory's files never are. */
function isRegularFile(mode: string): boolean {
  return mode.startsWith("100");
}
