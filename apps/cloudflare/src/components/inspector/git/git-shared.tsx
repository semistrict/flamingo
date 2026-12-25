import type { GitCommitDetails } from "@flamingo/core/git";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { formatRelativeTime } from "@/lib/relative-time.ts";

/** A commit message's first line. */
export function commitSubject({ message }: GitCommitDetails): string {
  return message.split("\n", 1)[0]!.trim() || "(no commit message)";
}

export function CommitByline({ commit, now }: { commit: GitCommitDetails; now: number }) {
  const { author } = commit;
  return (
    <span className="text-xs text-muted-foreground">
      <span title={author.email || undefined}>{author.name || "Unknown author"}</span>
      {author.date && (
        <>
          {" · "}
          <time dateTime={author.date} title={new Date(author.date).toLocaleString()}>
            {formatRelativeTime(author.date, now)}
          </time>
        </>
      )}
    </span>
  );
}

export function DeployedBadge() {
  return (
    <Badge variant="success" title="The live site was last deployed from this commit">
      Deployed
    </Badge>
  );
}

export function GitReadError({ message }: { message: string }) {
  return (
    <Alert variant="destructive">
      <p className="min-w-0 break-words">{message}</p>
    </Alert>
  );
}

export function GitLoading({ label }: { label: string }) {
  return (
    <div className="space-y-2" role="status" aria-label={label}>
      {[0, 1, 2, 3].map((row) => (
        <div key={row} className="h-9 animate-pulse rounded-lg bg-muted/60 motion-reduce:animate-none" />
      ))}
    </div>
  );
}
