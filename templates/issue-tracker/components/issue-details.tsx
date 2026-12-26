import { useState } from "react";
import { Button, toast, useAction } from "flamingo/react";
import { UserPicker } from "flamingo/combobox";
import { Editor } from "flamingo/editor";
import Trash from "flamingo/icons/trash-2";
import X from "flamingo/icons/x";
import type { IssueChanges } from "@/bindings/tracker";
import { Comments } from "@/components/comments";
import { IssueSelect } from "@/components/issue-fields";
import { Identifier, LabelPicker } from "@/components/issue-marks";
import { useWorkspace } from "@/components/workspace";
import type { Issue } from "@/lib/issues";

export function IssueDetails({ issue, onClose }: { issue: Issue; onClose(): void }) {
  const { tracker, editIssue } = useWorkspace();
  const { identifier, title, description = "", status, priority = 0, assignee, projectId = "", cycleId = "", estimate = null, labels = [] } = issue.data;
  const edit =
    <Field extends keyof IssueChanges>(field: Field) =>
    (value: IssueChanges[Field]) =>
      editIssue(issue, { [field]: value });
  const remove = useAction(async () => {
    // Its comments go with it.
    await tracker().issue(identifier).delete();
    toast(`Deleted ${identifier}`);
  });
  const titleDraft = useDraft(title, async (text) => !text.trim() || edit("title")(text.trim()));
  const descriptionDraft = useDraft(description, edit("description"));

  return (
    <aside
      className="flex w-110 max-w-full flex-none flex-col border-l border-border bg-card text-card-foreground max-lg:fixed max-lg:inset-y-0 max-lg:right-0 max-lg:z-20 max-lg:overflow-y-auto max-lg:shadow-2xl"
      aria-label="Issue details"
    >
      <header className="flex items-center gap-2 border-b border-border px-3.5 py-2.5">
        <Identifier of={issue} />
        <Button className="ml-auto" variant="ghost" size="icon-sm" aria-label="Delete issue" disabled={remove.pending} onClick={remove.run}>
          <Trash />
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label="Close (Esc)" onClick={onClose}>
          <X />
        </Button>
      </header>
      <div className="flex flex-col gap-4 p-4">
        <textarea
          {...titleDraft}
          onChange={(event) => titleDraft.onChange(event.target.value)}
          rows={1}
          className="-mx-1.75 -my-1 field-sizing-content resize-none rounded-md border border-transparent px-1.5 py-1 text-lg/snug font-semibold outline-none focus:border-ring focus:bg-background"
          aria-label="Title"
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            event.currentTarget.blur();
          }}
        />
        <Editor {...descriptionDraft} aria-label="Description" placeholder="Add a description…" />
        <div className="grid grid-cols-[92px_minmax(0,1fr)] items-center gap-x-2.5 gap-y-2 text-sm *:[span]:text-muted-foreground">
          <span>Status</span>
          <IssueSelect className="w-full" field="status" value={status} onChange={edit("status")} />
          <span>Priority</span>
          <IssueSelect className="w-full" field="priority" value={priority} onChange={edit("priority")} />
          <span>Assignee</span>
          <UserPicker size="sm" aria-label="Assignee" placeholder="Unassigned" value={assignee} onValueChange={edit("assignee")} />
          <span>Project</span>
          <IssueSelect className="w-full" field="projectId" value={projectId} onChange={edit("projectId")} />
          <span>Cycle</span>
          <IssueSelect className="w-full" field="cycleId" value={cycleId} onChange={edit("cycleId")} />
          <span>Estimate</span>
          <IssueSelect className="w-full" field="estimate" value={estimate} onChange={edit("estimate")} />
          <span>Labels</span>
          <LabelPicker value={labels} onChange={edit("labels")} />
        </div>
        <Comments issue={issue} />
      </div>
    </aside>
  );
}

/** A field that is saved when the viewer leaves it. Until then, others' changes do not touch what they write. */
function useDraft(value: string, save: (draft: string) => Promise<boolean>) {
  const [draft, setDraft] = useState<string | null>(null);
  const onBlur = async () => {
    // What could not be saved stays, to try again.
    if (draft === null || (draft !== value && !(await save(draft)))) return;
    setDraft((now) => (now === draft ? null : now));
  };
  return { value: draft ?? value, onChange: setDraft, onBlur };
}
