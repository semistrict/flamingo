import { Button } from "flamingo/react";
import Plus from "flamingo/icons/plus";
import { Board } from "flamingo/sortable";
import { Assignee, LabelBadges, Mark, PriorityButton } from "./issue-marks.jsx";
import { STATUSES, statusOf, WORKFLOW } from "./issues.js";
import { useWorkspace } from "./workspace.jsx";

/** Issues in columns by status. Moving one to another column changes its status; the toolbar decides the order. */
export function IssueBoard({ issues, selectedKey, onOpen, onCreate }) {
  const { editIssue } = useWorkspace();

  const columns = WORKFLOW.map((id) => STATUSES.find((status) => status.id === id)).map((status) => ({
    id: status.id,
    title: status.label,
    icon: <Mark of={status} />,
    actions: <Button variant="ghost" size="icon-sm" aria-label={`Add to ${status.label}`} onClick={() => onCreate(status.id)}><Plus /></Button>,
  }));
  return (
    <Board
      aria-label="Issues by status"
      className="board"
      columns={columns}
      items={issues.filter((issue) => WORKFLOW.includes(statusOf(issue).id))}
      columnOf={(issue) => statusOf(issue).id}
      onMove={(issue, { column }) => (column === statusOf(issue).id ? undefined : editIssue(issue, { status: column }))}
    >
      {(issue) => (
        <article className={issue.data.identifier === selectedKey ? "board-card selected" : "board-card"} onClick={() => onOpen(issue.data.identifier)}>
          <div className="board-card-top">
            <span className="issue-id">{issue.data.identifier}</span>
            <Assignee issue={issue} />
          </div>
          <button type="button" className="board-card-title">
            {issue.data.title}
          </button>
          <div className="board-card-footer">
            <PriorityButton issue={issue} />
            <LabelBadges issue={issue} />
          </div>
        </article>
      )}
    </Board>
  );
}
