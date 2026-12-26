import { Comment, CommentForm, LiveStatus, useLive } from "flamingo/react";
import { useWorkspace } from "@/components/workspace";
import type { Issue } from "@/lib/issues";

interface CommentData {
  /** Who wrote it, as Flamingo recorded it, or in the samples only a name. */
  author: { $user: string; name?: string } | string;
  body: string;
}

export function Comments({ issue }: { issue: Issue }) {
  const { tracker } = useWorkspace();
  const comments = useLive<CommentData>(`issues/${issue.id}/comments`, { orderBy: [{ field: "createdAt", dir: "asc" }], limit: 100 });

  return (
    <section className="flex flex-col gap-2.5 border-t border-border pt-3.5 text-sm" aria-label="Comments">
      <header className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Activity & Comments ({comments.records.length})</h2>
        <LiveStatus of={comments} />
      </header>
      {!comments.loading && comments.records.length === 0 && <p className="text-muted-foreground">No comments yet.</p>}
      {comments.records.map(({ id, data, createdAt }) => (
        <Comment key={id} by={data.author} at={createdAt}>
          {data.body}
        </Comment>
      ))}
      {/* The binding signs it with who you are. */}
      <CommentForm onSend={(text) => tracker().issue(issue.data.identifier).comment(text)} />
    </section>
  );
}
