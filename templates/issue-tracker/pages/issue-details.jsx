import { useState } from "react";
import { Button, Input, Row, toast, useAction } from "flamingo/react";
import { Editor } from "flamingo/editor";
import Trash from "flamingo/icons/trash-2";
import X from "flamingo/icons/x";
import { Comments } from "./comments.jsx";
import { IssueSelect } from "./issue-fields.jsx";
import { LabelPicker } from "./issue-marks.jsx";
import { useWorkspace } from "./workspace.jsx";

export function IssueDetails({ issue, onClose }) {
  const { tracker, editIssue } = useWorkspace();
  const { identifier, title, description, status, priority, assignee, projectId, cycleId, estimate, labels } = issue.data;
  const edit = (field) => (value) => editIssue(issue, { [field]: value });
  const remove = useAction(async () => {
    // Its comments go with it.
    await tracker().issue(identifier).delete();
    toast(`Deleted ${identifier}`);
  });
  const titleField = inputProps(useDraft(title ?? "", (text) => (text.trim() ? edit("title")(text.trim()) : true)));
  const descriptionField = useDraft(description ?? "", edit("description"));
  const assigneeField = inputProps(useDraft(assignee ?? "", (text) => edit("assignee")(text.trim())));

  return (
    <aside className="details" aria-label="Issue details">
      <header className="details-header">
        <span className="issue-id">{identifier}</span>
        <Row gap="sm" nowrap>
          <Button variant="ghost" size="icon-sm" aria-label="Delete issue" disabled={remove.pending} onClick={remove.run}><Trash /></Button>
          <Button variant="ghost" size="icon-sm" aria-label="Close (Esc)" onClick={onClose}><X /></Button>
        </Row>
      </header>
      <div className="details-body">
        <textarea
          {...titleField}
          rows={1}
          className="details-title"
          aria-label="Title"
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            event.currentTarget.blur();
          }}
        />
        <Editor {...descriptionField} aria-label="Description" placeholder="Add a description…" />
        <div className="properties">
          <span>Status</span>
          <IssueSelect field="status" value={status ?? "todo"} onChange={edit("status")} />
          <span>Priority</span>
          <IssueSelect field="priority" value={priority ?? 0} onChange={edit("priority")} />
          <span>Assignee</span>
          <Input {...assigneeField} size="sm" aria-label="Assignee" placeholder="Unassigned" />
          <span>Project</span>
          <IssueSelect field="projectId" value={projectId ?? ""} onChange={edit("projectId")} />
          <span>Cycle</span>
          <IssueSelect field="cycleId" value={cycleId ?? ""} onChange={edit("cycleId")} />
          <span>Estimate</span>
          <IssueSelect field="estimate" value={estimate ?? null} onChange={edit("estimate")} />
          <span>Labels</span>
          <LabelPicker value={labels ?? []} onChange={edit("labels")} />
        </div>
        <Comments issue={issue} />
      </div>
    </aside>
  );
}

/** The props of a field that is saved when the viewer leaves it. Until then, others' changes do not touch what they write. */
function useDraft(value, save) {
  const [draft, setDraft] = useState(null);
  const onBlur = async () => {
    // What could not be saved stays, to try again.
    if (draft === null || (draft !== value && !(await save(draft)))) return;
    setDraft((now) => (now === draft ? null : now));
  };
  return { value: draft ?? value, onChange: setDraft, onBlur };
}

const inputProps = (field) => ({ ...field, onChange: (event) => field.onChange(event.target.value) });
