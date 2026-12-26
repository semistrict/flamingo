import { useState, type FormEvent } from "react";
import { Button, Dialog, DialogClose, DialogContent, DialogFooter, DialogHeader, DialogTitle, Input, toast, useAction } from "flamingo/react";
import { UserPicker } from "flamingo/combobox";
import { Editor } from "flamingo/editor";
import type { NewIssue as Fields, Status } from "@/bindings/tracker";
import { IssueSelect } from "@/components/issue-fields";
import { LabelPicker } from "@/components/issue-marks";
import { useWorkspace } from "@/components/workspace";

interface NewIssueProps {
  /** The ID of the team it is for, to begin with. */
  team: string | null;
  status: Status;
  onCreated(identifier: string): void;
  onClose(): void;
}

export function NewIssue({ team, status, onCreated, onClose }: NewIssueProps) {
  const { teams, me, tracker } = useWorkspace();
  const [teamId, setTeamId] = useState(team ?? teams.records[0]?.id ?? "");
  const [title, setTitle] = useState("");
  const [fields, setFields] = useState<Required<Fields>>({
    description: "",
    status,
    priority: 2,
    projectId: "",
    cycleId: "",
    assignee: me.uid ? { $user: me.uid, name: me.name ?? undefined } : null,
    labels: [],
    estimate: null,
  });
  const set =
    <Field extends keyof Fields>(field: Field) =>
    (value: Required<Fields>[Field]) =>
      setFields((fields) => ({ ...fields, [field]: value }));

  const create = useAction(async (event: FormEvent) => {
    event.preventDefault();
    const owner = teams.byId.get(teamId);
    if (!owner) throw new Error("Choose a team for the issue.");
    // The binding mints the number ("ENG-110"): the page never picks one. What it returns is the issue
    // itself, so filing it and asking for its number take one trip.
    const issue = tracker().team(owner.data.key).file(title.trim(), fields);
    const identifier = await issue.identifier;
    toast.success(`Created ${identifier}`);
    onCreated(identifier);
    onClose();
  });

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="w-140">
        <form onSubmit={create.run}>
          <DialogHeader>
            <DialogTitle>New Issue</DialogTitle>
          </DialogHeader>
          <Input className="h-9.5 text-base font-semibold" aria-label="Title" placeholder="Issue title" value={title} onChange={(event) => setTitle(event.target.value)} />
          <Editor aria-label="Description" placeholder="Add description…" value={fields.description} onChange={set("description")} />
          <div className="flex flex-wrap gap-2">
            <IssueSelect field="teamId" value={teamId} onChange={setTeamId} />
            <IssueSelect field="status" value={fields.status} onChange={set("status")} />
            <IssueSelect field="priority" value={fields.priority} onChange={set("priority")} />
            <IssueSelect field="projectId" value={fields.projectId} onChange={set("projectId")} />
            <IssueSelect field="cycleId" value={fields.cycleId} onChange={set("cycleId")} />
            <UserPicker size="sm" className="w-42.5" aria-label="Assignee" placeholder="Unassigned" value={fields.assignee} onValueChange={set("assignee")} />
          </div>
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
