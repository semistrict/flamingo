import { buildSite, withCheckout, type BuiltSite } from "@flamingo/site-build";
import { FlamingoError } from "@flamingo/protocol";
import { runGit, type GitRunOptions } from "../git/run-git.ts";
import { readProjectManifestOnly, runProjectSiteBuild } from "../project/build.ts";
import { requireHeadCommit, uncommittedFiles } from "./source.ts";
import { findSiteBuild, uploadSiteBuild, type SiteBuildsApi } from "./upload-build.ts";
import { servedRef } from "./why-build.ts";

const NOTHING = /^0+$/;

/** What Git tells a `pre-push` hook. */
export interface PushedRefs {
  gitUrl: string;
  /** A line for each ref: `<local ref> <local oid> <remote ref> <remote oid>`. */
  lines: string;
}

export interface PrePushOptions {
  /** The top of the repository. */
  git: Pick<GitRunOptions, "cwd" | "env">;
  api: SiteBuildsApi;
  say(text: string): void;
}

/**
 * See to it that the commit a push is about to put live has a build: make and upload one, unless the
 * site has it already, or serves the commit's files as they are.
 */
export async function uploadPushedBuild({ gitUrl, lines }: PushedRefs, { git, api, say }: PrePushOptions): Promise<void> {
  const commit = await commitToServe(gitUrl, lines, { ...git, token: api.token });
  if (!commit) return;
  if (await findSiteBuild(api, commit)) return say(`Flamingo: the site has a build of ${commit.slice(0, 12)} already. The push puts it live.`);
  const built = await buildCommit(commit, git, say);
  if (!built) return;
  const { uploadedFiles } = await uploadSiteBuild({ ...api, sourceCommit: commit, forPush: true, clean: true, settings: built.settings, files: built.files });
  say(`Flamingo: built ${built.entry ?? "the site"} and uploaded ${uploadedFiles} of ${built.files.length} file(s). The push puts it live.`);
}

/** The commit that goes to the branch the site is served from. */
async function commitToServe(gitUrl: string, lines: string, git: GitRunOptions): Promise<string | null> {
  const pushed = lines.split("\n").flatMap((line) => {
    const [, commit, ref] = line.trim().split(" ");
    return commit && ref && !NOTHING.test(commit) ? [{ commit, ref }] : [];
  });
  if (pushed.length === 0) return null;
  const listed = await runGit(["ls-remote", "--symref", gitUrl], git);
  // The push itself is about to say why.
  if (listed.code !== 0) return null;
  const head = /^ref: (\S+)\tHEAD$/m.exec(listed.stdout)?.[1] ?? "refs/heads/main";
  const refs = [...listed.stdout.matchAll(/^([0-9a-f]+)\t(refs\/\S+)$/gm)].map(([, oid, name]) => ({ oid: oid!, name: name! }));
  return pushed.find(({ ref }) => ref === servedRef({ head, refs }, ref))?.commit ?? null;
}

/** What `commit` serves; null when it has no need of a build. */
async function buildCommit(commit: string, git: PrePushOptions["git"], say: (text: string) => void): Promise<BuiltSite | null> {
  const build = await withCheckout({ repo: git.cwd, tree: commit }, async (dir) => {
    const site = (await readProjectManifestOnly(dir))?.manifest.site;
    if (site?.build) return site.build;
    const built = await buildSite({ dir, site });
    return built.entry ? built : null;
  });
  if (typeof build !== "string") return build;

  // It needs what is installed in the project, so it runs there, and there has to be the commit.
  if ((await requireHeadCommit(git)) !== commit || (await uncommittedFiles(git)).length > 0) {
    throw new FlamingoError("INVALID_QUERY", `'site.build' runs in the project's directory, which does not hold commit '${commit.slice(0, 12)}' as it is.`, {
      hint: "Check the commit out, commit or set aside other changes, and push again.",
    });
  }
  say(`Flamingo: running site.build: ${build}`);
  await runProjectSiteBuild(git.cwd, build, { env: git.env, onOutput: say });
  return buildSite({ dir: git.cwd, site: (await readProjectManifestOnly(git.cwd))?.manifest.site });
}
