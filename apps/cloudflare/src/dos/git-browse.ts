import {
  diffTrees,
  findTreeEntry,
  GITLINK_MODE,
  isCommitReachable,
  isFileMode,
  isTreeMode,
  isValidOid,
  parseTreeObject,
  readCommit,
  walkHistory,
  type GitCommitDetails,
  type GitFileVersion,
  type GitRef,
  type ParsedTreeEntry,
} from "@flamingo/core/git";
import { FlamingoError } from "@flamingo/protocol";
import type { GitObjects } from "./git-objects.ts";
import { MAIN_REF, type GitRefs } from "./git-refs.ts";

/** Reading a site's repository as people browse it: directories and files, the log, and what a commit changed. */

export const GIT_LOG_PAGE_SIZE = 50;

/** The largest file whose content is read to show it. */
const MAX_FILE_BYTES = 1024 * 1024;
/** Limits on what one commit's changes load; files beyond them are listed without content. */
const MAX_CHANGED_FILES = 300;
const MAX_CHANGED_FILE_BYTES = 256 * 1024;
const MAX_CHANGED_BYTES = 4 * 1024 * 1024;
/** The most files a commit's tree lists. */
const MAX_TREE_FILES = 5_000;
/** How far back a commit named by its id is looked for. */
const MAX_REACHABLE_COMMITS = 50_000;

export type GitEntryKind = "directory" | "file" | "symlink" | "submodule";

export interface GitDirectoryEntry {
  name: string;
  kind: GitEntryKind;
  /** In bytes; `null` for directories and submodules. */
  size: number | null;
}

/** One side of a file: `content` is `null` when it is too large to show. */
export interface GitFileBody {
  size: number;
  content: Uint8Array | null;
}

interface GitPathBase {
  /** The ref or commit that was read. */
  revision: string;
  commit: GitCommitDetails;
  /** Without leading or trailing slashes; `""` is the root directory. */
  path: string;
}

export type GitPathContent = GitPathBase &
  ({ kind: "directory"; entries: GitDirectoryEntry[] } | ({ kind: "file" | "symlink" } & GitFileBody));

export interface GitLogPage {
  revision: string;
  commits: GitCommitDetails[];
  nextCursor: string | null;
}

/** Every file of a commit, whatever its directory. */
export interface GitTreeListing {
  revision: string;
  /** Full paths of files and symbolic links, without submodules. */
  paths: string[];
  /** Whether the commit has more files than are listed. */
  truncated: boolean;
}

export interface GitChangedFile {
  path: string;
  before: (GitFileBody & { mode: string }) | null;
  after: (GitFileBody & { mode: string }) | null;
}

export interface GitCommitChanges {
  commit: GitCommitDetails;
  files: GitChangedFile[];
  /** Whether more files changed than are listed. */
  truncated: boolean;
}

export interface GitRepoBrowserDeps {
  objects: Pick<GitObjects, "readObject" | "sizesSync">;
  refs: Pick<GitRefs, "headSync" | "listSync">;
}

/** The ref shown when none is asked for: `HEAD`'s branch, or what the site has instead. */
export function defaultGitRef(head: string, refs: readonly GitRef[]): string | null {
  const names = new Set(refs.map((ref) => ref.name));
  return [head, MAIN_REF].find((name) => names.has(name)) ?? refs[0]?.name ?? null;
}

function entryKind(mode: string): GitEntryKind {
  if (isTreeMode(mode)) return "directory";
  if (mode === GITLINK_MODE) return "submodule";
  return isFileMode(mode) ? "file" : "symlink";
}

/** Directories first, then by name. */
function compareEntries(a: GitDirectoryEntry, b: GitDirectoryEntry): number {
  const byKind = Number(b.kind === "directory") - Number(a.kind === "directory");
  return byKind || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

export class GitRepoBrowser {
  readonly #deps: GitRepoBrowserDeps;

  constructor(deps: GitRepoBrowserDeps) {
    this.#deps = deps;
  }

  /** The directory or file at `path` as of `revision` (a full ref name or a commit id; default: the default ref). */
  async readPath(input: { revision?: string; path: string }): Promise<GitPathContent> {
    const { revision, commit } = await this.#resolveRevision(input.revision);
    const path = input.path.split("/").filter(Boolean).join("/");
    const base = { revision, commit, path };
    if (!commit.tree) throw this.#noSuchPath(path, revision);
    if (!path) return { ...base, kind: "directory", entries: await this.#listDirectory(commit.tree) };

    const entry = await findTreeEntry(this.#deps.objects, commit.tree, path);
    const kind = entry && entryKind(entry.mode);
    if (!entry || !kind || kind === "submodule") throw this.#noSuchPath(path, revision);
    if (kind === "directory") return { ...base, kind, entries: await this.#listDirectory(entry.oid) };

    const size = this.#deps.objects.sizesSync([entry.oid]).get(entry.oid);
    if (size === undefined) throw this.#noSuchPath(path, revision);
    return { ...base, kind, size, content: size > MAX_FILE_BYTES ? null : await this.#readBlob(entry.oid) };
  }

  /** The paths of all files as of `revision`, to find one without going through its directories. */
  async listFiles(input: { revision?: string }): Promise<GitTreeListing> {
    const { revision, commit } = await this.#resolveRevision(input.revision);
    const { changes, truncated } = await diffTrees(this.#deps.objects, null, commit.tree, { maxChanges: MAX_TREE_FILES });
    const paths = changes.filter(({ after }) => after?.mode !== GITLINK_MODE).map(({ path }) => path);
    return { revision, paths, truncated };
  }

  /**
   * Commits reachable from `revision`, newest first. A `cursor` continues from the commit the first
   * page started at, so pushes in between neither repeat nor skip commits.
   */
  async log(input: { revision?: string; cursor?: string; limit?: number }): Promise<GitLogPage> {
    const limit = input.limit ?? GIT_LOG_PAGE_SIZE;
    const [startOid, afterOid] = input.cursor?.split(":") ?? [];
    const { revision, commit: start } = await this.#resolveRevision(startOid ?? input.revision);

    const commits: GitCommitDetails[] = [];
    let skipping = afterOid !== undefined;
    for await (const commit of walkHistory(this.#deps.objects, start.oid)) {
      if (skipping) {
        skipping = commit.oid !== afterOid;
        continue;
      }
      if (commits.length === limit) {
        return { revision, commits, nextCursor: `${start.oid}:${commits.at(-1)!.oid}` };
      }
      commits.push(commit);
    }
    return { revision, commits, nextCursor: null };
  }

  /** A commit and the files it changed since its first parent (all of them, for a first commit). */
  async readChanges(revision: string): Promise<GitCommitChanges> {
    const { commit } = await this.#resolveRevision(revision);
    const parentOid = commit.parents[0];
    const parent = parentOid ? await readCommit(this.#deps.objects, parentOid) : null;
    const { changes, truncated } = await diffTrees(this.#deps.objects, parent?.tree ?? null, commit.tree, {
      maxChanges: MAX_CHANGED_FILES,
    });

    const versions = changes.flatMap(({ before, after }) => [before, after].filter((v) => v !== null));
    const sizes = this.#deps.objects.sizesSync(versions.map((version) => version.oid));
    let remainingBytes = MAX_CHANGED_BYTES;
    const load = async (version: GitFileVersion | null, readable: boolean) => {
      if (!version) return null;
      const content = readable ? await this.#readBlob(version.oid) : null;
      return { mode: version.mode, size: sizes.get(version.oid) ?? 0, content };
    };
    const files = await Promise.all(
      changes.map(async ({ path, before, after }): Promise<GitChangedFile> => {
        const sides = [before, after].filter((version) => version !== null);
        const sideSizes = sides.map((version) => sizes.get(version.oid) ?? Number.POSITIVE_INFINITY);
        const bytes = sideSizes.reduce((sum, size) => sum + size, 0);
        // Both sides or neither: half a change shows nothing.
        const readable = bytes <= remainingBytes && sideSizes.every((size) => size <= MAX_CHANGED_FILE_BYTES);
        if (readable) remainingBytes -= bytes;
        const [beforeBody, afterBody] = await Promise.all([load(before, readable), load(after, readable)]);
        return { path, before: beforeBody, after: afterBody };
      }),
    );
    return { commit, files, truncated };
  }

  /**
   * The commit a full ref name or commit id names. As for `git fetch`, a commit no ref reaches (one
   * replaced by a force push, or refused) is not found.
   */
  async #resolveRevision(requested: string | undefined): Promise<{ revision: string; commit: GitCommitDetails }> {
    const refs = this.#deps.refs.listSync();
    const revision = requested ?? defaultGitRef(this.#deps.refs.headSync(), refs);
    if (revision === null) {
      throw new FlamingoError("NOT_FOUND", "This site's Git repository has no commits yet.", {
        hint: "Push a commit to the site's Git remote (`npx @semistrict/flamingo deploy`).",
      });
    }
    const ref = refs.find(({ name }) => name === revision);
    const oid = ref?.oid ?? ((await this.#isReachable(refs, revision)) ? revision : null);
    const commit = oid && (await readCommit(this.#deps.objects, oid));
    if (!commit) {
      throw new FlamingoError("NOT_FOUND", `This site's Git repository has no branch, tag or commit '${revision}'.`, {
        details: { revision },
        hint: "Pick another branch: this one may have been deleted, or its history rewritten.",
      });
    }
    return { revision, commit };
  }

  async #isReachable(refs: readonly GitRef[], oid: string): Promise<boolean> {
    if (!isValidOid(oid)) return false;
    const tips = await Promise.all(refs.map((ref) => readCommit(this.#deps.objects, ref.oid)));
    const roots = tips.flatMap((commit) => (commit ? [commit.oid] : []));
    return isCommitReachable(this.#deps.objects, roots, oid, MAX_REACHABLE_COMMITS);
  }

  async #listDirectory(treeOid: string): Promise<GitDirectoryEntry[]> {
    const tree = await this.#deps.objects.readObject(treeOid);
    const entries: ParsedTreeEntry[] = tree?.type === "tree" ? parseTreeObject(tree.content) : [];
    const sizes = this.#deps.objects.sizesSync(entries.map((entry) => entry.oid));
    return entries
      .map(({ name, mode, oid }): GitDirectoryEntry => {
        const kind = entryKind(mode);
        return { name, kind, size: kind === "directory" ? null : (sizes.get(oid) ?? null) };
      })
      .sort(compareEntries);
  }

  async #readBlob(oid: string): Promise<Uint8Array | null> {
    const object = await this.#deps.objects.readObject(oid);
    return object?.type === "blob" ? object.content : null;
  }

  #noSuchPath(path: string, revision: string): FlamingoError {
    return new FlamingoError("NOT_FOUND", `There is no '${path || "/"}' in '${revision}'.`, {
      details: { path, revision },
      hint: "Pick another branch, or go back to the root directory.",
    });
  }
}
