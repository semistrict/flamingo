import { useState } from "react";
import { Button, Card, Input, Row, Stack, Textarea, useAction } from "flamingo/react";
import { useGitHub } from "./github.js";

export function NewIssue({ repo, onCreated }) {
  const gh = useGitHub();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");

  const create = useAction(
    async () => {
      const issue = await gh(`/repos/${repo}/issues`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: title.trim(), body }),
      });
      setTitle("");
      setBody("");
      onCreated();
      return issue;
    },
    { success: (issue) => `Created #${issue.number}` },
  );
  const submit = (event) => {
    event.preventDefault();
    create.run();
  };

  return (
    <Card>
      <form onSubmit={submit}>
        <Stack gap="sm">
          <Input aria-label="Issue title" placeholder="Issue title" value={title} onChange={(event) => setTitle(event.target.value)} />
          <Textarea aria-label="Description" placeholder="Describe it (Markdown)…" value={body} onChange={(event) => setBody(event.target.value)} />
          <Row gap="sm">
            <Button variant="primary" disabled={!title.trim() || create.pending}>
              Create issue
            </Button>
            <span className="muted">Posted to GitHub as you</span>
          </Row>
        </Stack>
      </form>
    </Card>
  );
}
