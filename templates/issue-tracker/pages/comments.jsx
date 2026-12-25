import { Comment, CommentForm, LiveStatus, useLive } from "flamingo/react";
import { useWorkspace } from "./workspace.jsx";

export function Comments({ issue }) {
  const { tracker } = useWorkspace();
  const comments = useLive(`issues/${issue.id}/comments`, { orderBy: [{ field: "createdAt", dir: "asc" }], limit: 100 });

  return (
    <section className="comments" aria-label="Comments">
      <header>
        <h2>Activity & Comments ({comments.records.length})</h2>
        <LiveStatus of={comments} />
      </header>
      {!comments.loading && comments.records.length === 0 && <p className="fl-muted">No comments yet.</p>}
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
