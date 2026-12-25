import { processFile, type FileDiffMetadata } from "@pierre/diffs";
import type { InspectorGitFileDiff } from "../../../server/inspector-git.ts";

const CHANGE_TYPES = { added: "new", modified: "change", deleted: "deleted" } as const;

/** A file's hunks, to draw. */
export function parsePatch({ path, status, patch }: Pick<InspectorGitFileDiff, "path" | "status"> & { patch: string }): FileDiffMetadata {
  // The parser wants file headers, but would have to unquote a path in them: it gets that afterwards.
  const parsed = processFile(`--- file\n+++ file\n${patch}`, { throwOnError: true });
  if (!parsed) throw new Error(`The change to '${path}' has no hunks.`);
  return { ...parsed, name: path, type: CHANGE_TYPES[status] };
}
