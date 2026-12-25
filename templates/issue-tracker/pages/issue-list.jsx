import { useState } from "react";
import { Badge, Button } from "flamingo/react";
import { Assignee, Dot, LabelBadges, PriorityButton, StatusButton } from "./issue-marks.jsx";
import { STATUSES, statusOf } from "./issues.js";
import { useWorkspace } from "./workspace.jsx";

/** Issues in groups by status, which fold. */
export function IssueList({ issues, selectedId, onOpen, onCreate, searching }) {
  const [folded, setFolded] = useState([]);
  const toggle = (id) => setFolded(folded.includes(id) ? folded.filter((other) => other !== id) : [...folded, id]);

  return STATUSES.map((status) => {
    const rows = issues.filter((issue) => statusOf(issue) === status);
    if (rows.length === 0 && (searching || status.id === "canceled")) return null;
    const isOpen = !folded.includes(status.id);
    return (
      <section className="status-group" key={status.id} aria-label={status.label}>
        <header className="status-header">
          <button type="button" className="fold" aria-expanded={isOpen} onClick={() => toggle(status.id)}>
            <span style={{ color: status.color }}>{status.symbol}</span>
            {status.label}
            <Badge>{rows.length}</Badge>
          </button>
          <Button size="sm" variant="ghost" icon="+" label={`Add to ${status.label}`} onClick={() => onCreate(status.id)} />
        </header>
        {isOpen && rows.map((issue) => <IssueRow key={issue.id} issue={issue} selected={issue.id === selectedId} onOpen={onOpen} />)}
      </section>
    );
  });
}

function IssueRow({ issue, selected, onOpen }) {
  const { projects } = useWorkspace();
  const { identifier, title, projectId, estimate } = issue.data;
  const project = projects.byId.get(projectId);
  return (
    <div className={selected ? "issue-row selected" : "issue-row"} onClick={() => onOpen(issue.id)}>
      <PriorityButton issue={issue} />
      <span className="issue-id">{identifier}</span>
      <StatusButton issue={issue} />
      <span className="issue-title">{title}</span>
      <div className="issue-meta">
        <LabelBadges issue={issue} />
        {project && (
          <Badge>
            <Dot color={project.data.color} />
            {project.data.name}
          </Badge>
        )}
        {estimate ? <Badge>{estimate}</Badge> : null}
        <Assignee issue={issue} />
      </div>
    </div>
  );
}
