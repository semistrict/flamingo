import { structuredPatch } from "diff";
import { GITLINK_MODE, type GitCommitDetails } from "@flamingo/core/git";
import type { AuthContext } from "@flamingo/protocol";
import type { DatabaseDO } from "../dos/database-do.ts";
import {
  defaultGitRef,
  type GitChangedFile,
  type GitCommitChanges,
  type GitDirectoryEntry,
  type GitFileBody,
  type GitLogPage,
  type GitPathContent,
} from "../dos/git-browse.ts";
import { inferSiteContentType } from "../dos/git-site-serving.ts";

/** What the Inspector's Source tab shows of a site's repository, shaped here so that the site's Durable Object only reads. */

type DatabaseStub = DurableObjectStub<DatabaseDO>;

/** The most edited lines a file's diff may take to compute and show. */
const MAX_FILE_DIFF_LINES = 2_000;
/** The most diff lines shown for one commit; later files are listed without theirs. */
const MAX_COMMIT_DIFF_LINES = 20_000;
/** How much of a file is searched for a NUL byte, Git's own test for binary content. */
const BINARY_SNIFF_BYTES = 8_000;

export interface InspectorGitRepo {
  /** Full names, e.g. `refs/heads/main`; empty before the first push. */
  refs: string[];
  defaultRef: string | null;
  /** The commit the site was last deployed from. */
  deployedCommit: string | null;
}

export type InspectorGitFile =
  | { kind: "text"; text: string }
  | { kind: "image"; dataUrl: string }
  | { kind: "binary" }
  | { kind: "too_large" };

interface InspectorGitPathBase {
  revision: string;
  path: string;
  commit: GitCommitDetails;
}

export type InspectorGitPath = InspectorGitPathBase &
  (
    | { kind: "directory"; entries: GitDirectoryEntry[] }
    | { kind: "file" | "symlink"; size: number; file: InspectorGitFile }
  );

export interface InspectorGitHunk {
  oldStart: number;
  newStart: number;
  /** As in a unified diff: each starts with ` `, `+`, `-` or `\`. */
  lines: string[];
}

export interface InspectorGitFileDiff {
  path: string;
  status: "added" | "modified" | "deleted";
  /** Set when the file's mode changed, e.g. became executable. */
  modeChange: { from: string; to: string } | null;
  additions: number;
  deletions: number;
  body: { kind: "hunks"; hunks: InspectorGitHunk[] } | { kind: "binary" | "too_large" | "submodule" };
}

export interface InspectorGitCommit {
  commit: GitCommitDetails;
  files: InspectorGitFileDiff[];
  truncated: boolean;
}

function isBinary(content: Uint8Array): boolean {
  return content.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

function decodeText(content: Uint8Array): string {
  return new TextDecoder().decode(content);
}

function fileView(path: string, { content }: GitFileBody): InspectorGitFile {
  if (!content) return { kind: "too_large" };
  if (!isBinary(content)) return { kind: "text", text: decodeText(content) };
  const contentType = inferSiteContentType(path);
  return contentType.startsWith("image/")
    ? { kind: "image", dataUrl: `data:${contentType};base64,${Buffer.from(content).toString("base64")}` }
    : { kind: "binary" };
}

function diffBody({ before, after }: GitChangedFile): InspectorGitFileDiff["body"] {
  if (before?.mode === GITLINK_MODE || after?.mode === GITLINK_MODE) return { kind: "submodule" };
  if ((before && !before.content) || (after && !after.content)) return { kind: "too_large" };
  const [old, now] = [before?.content ?? new Uint8Array(), after?.content ?? new Uint8Array()];
  if (isBinary(old) || isBinary(now)) return { kind: "binary" };
  const patch = structuredPatch("", "", decodeText(old), decodeText(now), undefined, undefined, {
    context: 3,
    maxEditLength: MAX_FILE_DIFF_LINES,
  });
  if (!patch) return { kind: "too_large" };
  return {
    kind: "hunks",
    hunks: patch.hunks.map(({ oldStart, newStart, lines }) => ({ oldStart, newStart, lines })),
  };
}

/** A file's change as a unified diff. */
export function diffChangedFile(file: GitChangedFile): InspectorGitFileDiff {
  const { path, before, after } = file;
  const body = diffBody(file);
  const lines = body.kind === "hunks" ? body.hunks.flatMap((hunk) => hunk.lines) : [];
  return {
    path,
    status: !before ? "added" : !after ? "deleted" : "modified",
    modeChange: before && after && before.mode !== after.mode ? { from: before.mode, to: after.mode } : null,
    additions: lines.filter((line) => line.startsWith("+")).length,
    deletions: lines.filter((line) => line.startsWith("-")).length,
    body,
  };
}

export async function readInspectorGitRepo(auth: AuthContext, db: DatabaseStub): Promise<InspectorGitRepo> {
  const { head, refs, deploy } = await db.getGitStatus(auth);
  return {
    refs: refs.map((ref) => ref.name),
    defaultRef: defaultGitRef(head, refs),
    deployedCommit: deploy?.commit ?? null,
  };
}

export async function readInspectorGitPath(
  auth: AuthContext,
  db: DatabaseStub,
  input: { revision?: string; path: string },
): Promise<InspectorGitPath> {
  const content = (await db.readGitPath(auth, input)) as GitPathContent;
  const { revision, path, commit } = content;
  return content.kind === "directory"
    ? { revision, path, commit, kind: content.kind, entries: content.entries }
    : { revision, path, commit, kind: content.kind, size: content.size, file: fileView(path, content) };
}

export async function readInspectorGitLog(
  auth: AuthContext,
  db: DatabaseStub,
  input: { revision?: string; cursor?: string },
): Promise<GitLogPage> {
  return (await db.readGitLog(auth, input)) as GitLogPage;
}

export async function readInspectorGitCommit(
  auth: AuthContext,
  db: DatabaseStub,
  revision: string,
): Promise<InspectorGitCommit> {
  const { commit, files, truncated } = (await db.readGitChanges(auth, revision)) as GitCommitChanges;
  let shownLines = 0;
  const diffs = files.map((file): InspectorGitFileDiff => {
    const diff = diffChangedFile(shownLines > MAX_COMMIT_DIFF_LINES ? withoutContent(file) : file);
    if (diff.body.kind === "hunks") {
      shownLines += diff.body.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);
    }
    return diff;
  });
  return { commit, files: diffs, truncated };
}

function withoutContent({ path, before, after }: GitChangedFile): GitChangedFile {
  return { path, before: before && { ...before, content: null }, after: after && { ...after, content: null } };
}
