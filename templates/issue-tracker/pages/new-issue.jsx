import { useState } from "react";
import { Button, Dialog, Input, Row, Stack, toast, useAction } from "flamingo/react";
import { Editor } from "flamingo/editor";
import { IssueSelect } from "./issue-fields.jsx";
import { LabelPicker } from "./issue-marks.jsx";
import { useWorkspace } from "./workspace.jsx";

export function NewIssue({ team, status, onCreated, onClose }) {
  const { teams, me, tracker } = useWorkspace();
  const [teamId, setTeamId] = useState(team ?? teams.records[0]?.id ?? null);
  const [title, setTitle] = useState("");
  const [fields, setFields] = useState({ description: "", status, priority: 2, projectId: "", cycleId: "", assignee: me, labels: [], estimate: null });
  const set = (field) => (value) => setFields({ ...fields, [field]: value });

  const create = useAction(async () => {
    const owner = teams.byId.get(teamId);
    if (!owner) throw new Error("Choose a team for the issue.");
    // The binding mints the number ("ENG-110"): the page never picks one. What it returns is the issue
    // itself, so asking for both takes one trip.
    const issue = tracker().team(owner.data.key).file(title.trim(), fields);
    const [id, identifier] = await Promise.all([issue.id, issue.identifier]);
    toast(`Created ${identifier}`);
    onCreated(id);
    onClose();
  });

  return (
    <Dialog
      open
      onClose={onClose}
      onSubmit={create.run}
      title="New Issue"
      style={{ width: 560 }}
      footer={
        <>
          <Button type="button" size="sm" onClick={onClose}>Cancel</Button>
          <Button size="sm" variant="primary" disabled={create.pending || !title.trim()}>
            {create.pending ? "Creating…" : "Create Issue"}
          </Button>
        </>
      }
    >
      <Stack gap="sm">
        <Input className="new-title" aria-label="Title" placeholder="Issue title" value={title} onChange={(event) => setTitle(event.target.value)} />
        <Editor aria-label="Description" placeholder="Add description…" value={fields.description} onChange={(description) => setFields((fields) => ({ ...fields, description }))} />
        <Row gap="sm">
          <IssueSelect field="teamId" value={teamId} onChange={setTeamId} />
          {["status", "priority", "projectId", "cycleId"].map((field) => (
            <IssueSelect key={field} field={field} value={fields[field]} onChange={set(field)} />
          ))}
          <Input size="sm" className="new-assignee" aria-label="Assignee" placeholder="Assignee" value={fields.assignee} onChange={(event) => set("assignee")(event.target.value)} />
        </Row>
        <LabelPicker value={fields.labels} onChange={set("labels")} />
      </Stack>
    </Dialog>
  );
}
