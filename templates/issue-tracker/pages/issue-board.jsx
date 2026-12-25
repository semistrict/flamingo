import { Button } from "flamingo/react";
import { Board } from "flamingo/sortable";
import { Assignee, LabelBadges, PriorityButton } from "./issue-marks.jsx";
import { STATUSES, statusOf, WORKFLOW } from "./issues.js";
import { useWorkspace } from "./workspace.jsx";

/** Issues in columns by status. Moving one to another column changes its status; the toolbar decides the order. */
export function IssueBoard({ issues, selectedId, onOpen, onCreate }) {
  const { editIssue } = useWorkspace();

  const columns = WORKFLOW.map((id) => STATUSES.find((status) => status.id === id)).map(({ id, label, symbol, color }) => ({
    id,
    title: label,
    icon: <span style={{ color }}>{symbol}</span>,
    actions: <Button size="sm" variant="ghost" icon="+" label={`Add to ${label}`} onClick={() => onCreate(id)} />,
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
        <article className={issue.id === selectedId ? "board-card selected" : "board-card"} onClick={() => onOpen(issue.id)}>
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
