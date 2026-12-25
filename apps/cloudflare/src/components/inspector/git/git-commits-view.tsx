import { useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { Loader2 } from "lucide-react";
import type { GitCommitDetails } from "@flamingo/core/git";
import { Button } from "@/components/ui/button";
import type { GitLogPage } from "@/dos/git-browse.ts";
import { getInspectorGitLog } from "@/server/inspector-fns.ts";
import { GitLink, type GitScope } from "./git-link";
import { shortOid } from "./git-location.ts";
import { CommitByline, commitSubject, DeployedBadge, GitLoading, GitReadError } from "./git-shared";
import { useGitRead } from "./use-git-read.ts";
import { whilePending } from "@/lib/pending.ts";

/** The pages after the first, valid while the first still starts at the same commit. */
interface OlderCommits {
  tipOid: string;
  commits: GitCommitDetails[];
  nextCursor: string | null;
}

export function GitCommitsView({ scope, deployedCommit, liveVersion }: {
  scope: GitScope;
  deployedCommit: string | null;
  liveVersion: number;
}) {
  const readLog = useServerFn(getInspectorGitLog);
  const { siteId, revision } = scope;
  const { value, error, loadedAt } = useGitRead<GitLogPage>(JSON.stringify([siteId, revision]), liveVersion, (signal) =>
    readLog({ data: { databaseId: siteId, revision }, signal }),
  );
  const [olderCommits, setOlderCommits] = useState<OlderCommits | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);

  if (error) return <GitReadError message={error} />;
  if (!value) return <GitLoading label="Loading commits" />;

  const tipOid = value.commits[0]?.oid ?? "";
  const older = olderCommits?.tipOid === tipOid ? olderCommits : null;
  const commits = [...value.commits, ...(older?.commits ?? [])];
  const cursor = older ? older.nextCursor : value.nextCursor;

  async function loadOlder(from: string) {
    setOlderError(null);
    return whilePending(setLoadingOlder, async () => {
      try {
        const result = await readLog({ data: { databaseId: siteId, cursor: from } });
        if (!result.ok) return setOlderError(result.error);
        setOlderCommits({
          tipOid,
          commits: [...(older?.commits ?? []), ...result.value.commits],
          nextCursor: result.value.nextCursor,
        });
      } catch (err) {
        setOlderError(err instanceof Error ? err.message : String(err));
      }
    });
  }

  return (
    <div className="space-y-3">
      <ol aria-label="Commits" className="divide-y divide-border/70 overflow-hidden rounded-lg border border-border">
        {commits.map((commit) => (
          <li key={commit.oid}>
            <GitLink
              {...scope}
              location={{ view: "commit", oid: commit.oid }}
              className="flex items-center justify-between gap-3 px-3 py-2.5 transition-colors outline-none hover:bg-muted/50 focus-visible:bg-muted/60"
            >
              <span className="min-w-0 space-y-0.5">
                <span className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium text-foreground">{commitSubject(commit)}</span>
                  {commit.oid === deployedCommit && <DeployedBadge />}
                </span>
                <CommitByline commit={commit} now={loadedAt} />
              </span>
              <code className="shrink-0 font-mono text-xs text-muted-foreground">{shortOid(commit.oid)}</code>
            </GitLink>
          </li>
        ))}
      </ol>
      {olderError && <GitReadError message={olderError} />}
      {cursor && (
        <div className="flex justify-center">
          <Button variant="outline" size="sm" disabled={loadingOlder} onClick={() => void loadOlder(cursor)}>
            {loadingOlder && <Loader2 className="size-3.5 animate-spin" />}
            <span>Load older commits</span>
          </Button>
        </div>
      )}
    </div>
  );
}
