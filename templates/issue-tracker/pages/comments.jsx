import { useState } from "react";
import { Button, Markdown, RelativeTime, Textarea, useAction, useLive } from "flamingo/react";
import { useWorkspace } from "./workspace.jsx";

export function Comments({ issue }) {
  const { tracker } = useWorkspace();
  const comments = useLive(`issues/${issue.id}/comments`, { orderBy: [{ field: "createdAt", dir: "asc" }], limit: 100 });
  const [text, setText] = useState("");
  const post = useAction(async () => {
    // The binding signs it with who you are.
    await tracker().issue(issue.data.identifier).comment(text.trim());
    setText("");
  });

  return (
    <section className="comments" aria-label="Comments">
      <header className="comments-header">
        <h2>Activity & Comments ({comments.records.length})</h2>
        <span className="muted">{comments.error?.message ?? comments.status}</span>
      </header>
      {comments.status === "live" && comments.records.length === 0 && <p className="muted">No comments yet.</p>}
      {comments.records.map(({ id, data, createdAt }) => (
        <article className="comment-card" key={id}>
          <header className="muted">
            <strong>{data.author ?? "Anonymous"}</strong>
            <RelativeTime at={createdAt} />
          </header>
          <Markdown>{data.body}</Markdown>
        </article>
      ))}
      <form
        className="comment-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (text.trim() && !post.pending) post.run();
        }}
      >
        <Textarea
          aria-label="Comment"
          placeholder="Write a comment… (⌘/Ctrl+Enter to send)"
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") event.currentTarget.form.requestSubmit();
          }}
        />
        <Button size="sm" variant="primary" disabled={post.pending || !text.trim()}>
          {post.pending ? "Posting…" : "Comment"}
        </Button>
      </form>
    </section>
  );
}
