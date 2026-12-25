import { useState } from "react";
import { Badge, Button, Card } from "flamingo/react";
import { Assignee, LabelBadges, PriorityButton } from "./issue-marks.jsx";
import { STATUSES, statusOf, WORKFLOW } from "./issues.js";
import { useWorkspace } from "./workspace.jsx";

/** Issues in columns by status. Dragging one to another column moves it. */
export function IssueBoard({ issues, selectedId, onOpen, onCreate }) {
  const { editIssue } = useWorkspace();
  const [dragged, setDragged] = useState(null);
  const [over, setOver] = useState(null);

  const columns = WORKFLOW.map((id) => STATUSES.find((status) => status.id === id));
  const drop = (status) => {
    if (dragged && statusOf(dragged) !== status) editIssue(dragged, { status: status.id });
    setOver(null);
  };
  return (
    <div className="board">
      {columns.map((status) => {
        const cards = issues.filter((issue) => statusOf(issue) === status);
        return (
          <Card
            key={status.id}
            className={over === status ? "board-column over" : "board-column"}
            title={
              <span className="board-heading">
                <span style={{ color: status.color }}>{status.symbol}</span>
                {status.label}
                <Badge>{cards.length}</Badge>
              </span>
            }
            actions={<Button size="sm" variant="ghost" icon="+" label={`Add to ${status.label}`} onClick={() => onCreate(status.id)} />}
            onDragOver={(event) => {
              event.preventDefault();
              setOver(status);
            }}
            onDragLeave={(event) => event.currentTarget.contains(event.relatedTarget) || setOver(null)}
            onDrop={(event) => {
              event.preventDefault();
              drop(status);
            }}
          >
            {cards.map((issue) => (
              <article
                key={issue.id}
                draggable
                className={["board-card", issue.id === selectedId && "selected", issue === dragged && "dragging"].filter(Boolean).join(" ")}
                onDragStart={() => setDragged(issue)}
                onDragEnd={() => {
                  setDragged(null);
                  setOver(null);
                }}
                onClick={() => onOpen(issue.id)}
              >
                <div className="board-card-top">
                  <span className="issue-id">{issue.data.identifier}</span>
                  <Assignee issue={issue} />
                </div>
                <div className="board-card-title">{issue.data.title}</div>
                <div className="board-card-footer">
                  <PriorityButton issue={issue} />
                  <LabelBadges issue={issue} />
                </div>
              </article>
            ))}
          </Card>
        );
      })}
    </div>
  );
}
