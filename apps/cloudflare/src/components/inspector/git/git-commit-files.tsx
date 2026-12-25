import { useMemo, useRef } from "react";
import { CodeSurface } from "@/components/code/code-surface";
import PathTree from "@/components/code/path-tree";
import { countLines } from "@/lib/count-lines.ts";
import type { InspectorGitCommit } from "@/server/inspector-git.ts";
import { GitFileDiff } from "./git-file-diff";
import { GitTreeLayout } from "./git-tree-layout";

/** What a commit changed, file by file, beside a tree of the files that leads to each. */
export default function GitCommitFiles({ siteId, value: { commit, files } }: { siteId: string; value: InspectorGitCommit }) {
  const list = useRef<HTMLDivElement>(null);
  const paths = useMemo(() => files.map((file) => file.path), [files]);
  const lines = files.reduce((sum, { body }) => sum + (body.kind === "patch" ? countLines(body.patch) : 0), 0);
  const diffs = (
    <div ref={list} className="space-y-4">
      <CodeSurface lines={lines}>
        {files.map((file) => (
          <GitFileDiff key={file.path} siteId={siteId} commit={commit} file={file} />
        ))}
      </CodeSurface>
    </div>
  );
  if (files.length < 2) return diffs;

  return (
    <GitTreeLayout
      tree={
        <PathTree
          key={commit.oid}
          label="Changed files"
          paths={paths}
          changes={files}
          expanded
          onOpenFile={(path) => list.current?.children[paths.indexOf(path)]?.scrollIntoView()}
        />
      }
    >
      {diffs}
    </GitTreeLayout>
  );
}
