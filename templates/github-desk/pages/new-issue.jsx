import { useState } from "react";
import { Button, Dialog, DialogClose, DialogContent, DialogFooter, DialogHeader, DialogTitle, Input, useAction } from "flamingo/react";
import { Editor } from "flamingo/editor";
import { useGitHub } from "./github.js";

/** A form for an issue, which GitHub files as the viewer's. */
export function NewIssue({ repo, onCreated, onClose }) {
  const gh = useGitHub();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");

  const create = useAction(
    async (event) => {
      event.preventDefault();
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
    <Dialog open onOpenChange={onClose}>
      <DialogContent style={{ width: 620 }}>
        <form onSubmit={create.run}>
          <DialogHeader>
            <DialogTitle>New issue in {repo}</DialogTitle>
          </DialogHeader>
          <Input aria-label="Issue title" placeholder="Issue title" value={title} onChange={(event) => setTitle(event.target.value)} />
          <Editor aria-label="Description" placeholder="Describe it…" value={body} onChange={setBody} />
          <DialogFooter>
            <span className="fl-muted posted">Posted to GitHub as you</span>
            <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
            <Button disabled={!title.trim() || create.pending}>Create issue</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
