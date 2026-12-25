import { useServerFn } from "@tanstack/react-start";
import { FolderTree } from "lucide-react";
import type { GitCommitDetails } from "@flamingo/core/git";
import { browserOnly } from "@/components/browser-only";
import { CopyButton } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import { getInspectorGitCommit } from "@/server/inspector-fns.ts";
import { GitLink, type GitScope } from "./git-link";
import { GIT_ROOT, shortOid } from "./git-location.ts";
import { CommitByline, commitSubject, DeployedBadge, GitLoading, GitReadError } from "./git-shared";
import { useGitRead } from "./use-git-read.ts";

const GitCommitFiles = browserOnly(import.meta.env.SSR ? null : () => import("./git-commit-files"));

export function GitCommitView({ scope, oid, deployed }: { scope: GitScope; oid: string; deployed: boolean }) {
  const readCommit = useServerFn(getInspectorGitCommit);
  const { siteId } = scope;
  // A commit never changes, so pushes do not reload it.
  const { value, error, loadedAt } = useGitRead(JSON.stringify([siteId, oid]), 0, (signal) =>
    readCommit({ data: { databaseId: siteId, revision: oid }, signal }),
  );

  if (error) return <GitReadError message={error} />;
  if (!value) return <GitLoading label="Loading commit" />;

  const { commit, files, truncated } = value;
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  return (
    <div className="space-y-4">
      <CommitHeader scope={scope} commit={commit} deployed={deployed} now={loadedAt} />
      <p className="text-xs text-muted-foreground">
        {truncated ? `First ${files.length}` : files.length} changed {files.length === 1 ? "file" : "files"}
        {" · "}
        <span className="text-emerald-700 dark:text-emerald-300">+{additions}</span>{" "}
        <span className="text-rose-700 dark:text-rose-300">−{deletions}</span>
        {commit.parents.length > 1 && " · Merge commit, compared with its first parent"}
      </p>
      <GitCommitFiles fallback={<GitLoading label="Loading changes" />} siteId={siteId} value={value} />
      {truncated && (
        <p className="text-center text-xs text-muted-foreground">
          More files changed than can be listed here. Clone the repository to see them all.
        </p>
      )}
    </div>
  );
}

function CommitHeader({ scope, commit, deployed, now }: {
  scope: GitScope;
  commit: GitCommitDetails;
  deployed: boolean;
  now: number;
}) {
  const body = commit.message.split("\n").slice(1).join("\n").trim();
  return (
    <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold break-words">
            {commitSubject(commit)}
            {deployed && <DeployedBadge />}
          </h3>
          <CommitByline commit={commit} now={now} />
        </div>
        <Button
          variant="outline"
          size="sm"
          render={<GitLink siteId={scope.siteId} revision={commit.oid} location={GIT_ROOT} />}
        >
          <FolderTree className="size-3.5" />
          <span>Browse files</span>
        </Button>
      </div>
      {body && <pre className="font-sans text-xs leading-relaxed whitespace-pre-wrap text-foreground">{body}</pre>}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
        <span className="flex items-center gap-2">
          <code className="font-mono break-all">{commit.oid}</code>
          <CopyButton value={commit.oid} label="Copy" />
        </span>
        {commit.parents.length > 0 && (
          <span className="flex items-center gap-1.5">
            {commit.parents.length === 1 ? "Parent" : "Parents"}
            {commit.parents.map((parent) => (
              <GitLink
                key={parent}
                {...scope}
                location={{ view: "commit", oid: parent }}
                className="font-mono text-primary hover:underline"
              >
                {shortOid(parent)}
              </GitLink>
            ))}
          </span>
        )}
      </div>
    </div>
  );
}
