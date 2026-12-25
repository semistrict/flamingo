import { useState } from "react";
import { Button, Dialog, DialogClose, DialogContent, DialogFooter, DialogHeader, DialogTitle, Input, Row, toast, useAction } from "flamingo/react";
import { UserPicker } from "flamingo/combobox";
import { Editor } from "flamingo/editor";
import { IssueSelect } from "./issue-fields.jsx";
import { LabelPicker } from "./issue-marks.jsx";
import { useWorkspace } from "./workspace.jsx";

export function NewIssue({ team, status, onCreated, onClose }) {
  const { teams, me, tracker } = useWorkspace();
  const [teamId, setTeamId] = useState(team ?? teams.records[0]?.id ?? null);
  const [title, setTitle] = useState("");
  const [fields, setFields] = useState({ description: "", status, priority: 2, projectId: "", cycleId: "", assignee: { $user: me.uid, name: me.name }, labels: [], estimate: null });
  const set = (field) => (value) => setFields({ ...fields, [field]: value });

  const create = useAction(async (event) => {
    event.preventDefault();
    const owner = teams.byId.get(teamId);
    if (!owner) throw new Error("Choose a team for the issue.");
    // The binding mints the number ("ENG-110"): the page never picks one. What it returns is the issue
    // itself, so filing it and asking for its number take one trip.
    const issue = tracker().team(owner.data.key).file(title.trim(), fields);
    const identifier = await issue.identifier;
    toast(`Created ${identifier}`);
    onCreated(identifier);
    onClose();
  });

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent style={{ width: 560 }}>
        <form onSubmit={create.run}>
          <DialogHeader>
            <DialogTitle>New Issue</DialogTitle>
          </DialogHeader>
          <Input className="new-title" aria-label="Title" placeholder="Issue title" value={title} onChange={(event) => setTitle(event.target.value)} />
          <Editor aria-label="Description" placeholder="Add description…" value={fields.description} onChange={(description) => setFields((fields) => ({ ...fields, description }))} />
          <Row gap="sm">
            <IssueSelect field="teamId" value={teamId} onChange={setTeamId} />
            {["status", "priority", "projectId", "cycleId"].map((field) => (
              <IssueSelect key={field} field={field} value={fields[field]} onChange={set(field)} />
            ))}
            <UserPicker size="sm" className="new-assignee" aria-label="Assignee" placeholder="Unassigned" value={fields.assignee} onValueChange={set("assignee")} />
          </Row>
          <LabelPicker value={fields.labels} onChange={set("labels")} />
          <DialogFooter>
            <DialogClose render={<Button variant="outline" size="sm" />}>Cancel</DialogClose>
            <Button size="sm" disabled={create.pending || !title.trim()}>
              {create.pending ? "Creating…" : "Create Issue"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
