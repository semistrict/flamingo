import { useState } from "react";
import { Button, Dialog, Input, Stack, useAction } from "flamingo/react";
import { Editor } from "flamingo/editor";
import { useGitHub } from "./github.js";

/** A form for an issue, which GitHub files as the viewer's. */
export function NewIssue({ repo, onCreated, onClose }) {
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
      onClose();
      onCreated();
      return issue;
    },
    { success: (issue) => `Created #${issue.number}` },
  );

  return (
    <Dialog
      open
      onClose={onClose}
      onSubmit={create.run}
      title={`New issue in ${repo}`}
      style={{ width: 620 }}
      footer={
        <>
          <span className="muted posted">Posted to GitHub as you</span>
          <Button type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!title.trim() || create.pending}>
            Create issue
          </Button>
        </>
      }
    >
      <Stack gap="sm">
        <Input aria-label="Issue title" placeholder="Issue title" value={title} onChange={(event) => setTitle(event.target.value)} />
        <Editor aria-label="Description" placeholder="Describe it…" value={body} onChange={setBody} />
      </Stack>
    </Dialog>
  );
}
