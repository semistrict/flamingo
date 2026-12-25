import { useState } from "react";
import { Badge, Button } from "flamingo/react";
import ChevronDown from "flamingo/icons/chevron-down";
import ChevronRight from "flamingo/icons/chevron-right";
import Plus from "flamingo/icons/plus";
import { Assignee, Dot, LabelBadges, Mark, PriorityButton, StatusButton } from "./issue-marks.jsx";
import { STATUSES, statusOf } from "./issues.js";
import { useWorkspace } from "./workspace.jsx";

/** Issues in groups by status, which fold. */
export function IssueList({ issues, selectedKey, onOpen, onCreate, searching }) {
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
            {isOpen ? <ChevronDown /> : <ChevronRight />}
            <Mark of={status} />
            {status.label}
            <Badge variant="secondary">{rows.length}</Badge>
          </button>
          <Button variant="ghost" size="icon-sm" aria-label={`Add to ${status.label}`} onClick={() => onCreate(status.id)}><Plus /></Button>
        </header>
        {isOpen && rows.map((issue) => <IssueRow key={issue.id} issue={issue} selected={issue.data.identifier === selectedKey} onOpen={onOpen} />)}
      </section>
    );
  });
}

function IssueRow({ issue, selected, onOpen }) {
  const { projects } = useWorkspace();
  const { identifier, title, projectId, estimate } = issue.data;
  const project = projects.byId.get(projectId);
  return (
    <div className={selected ? "issue-row selected" : "issue-row"} onClick={() => onOpen(identifier)}>
      <PriorityButton issue={issue} />
      <span className="issue-id">{identifier}</span>
      <StatusButton issue={issue} />
      <span className="issue-title">{title}</span>
      <div className="issue-meta">
        <LabelBadges issue={issue} />
        {project && (
          <Badge variant="secondary">
            <Dot color={project.data.color} />
            {project.data.name}
          </Badge>
        )}
        {estimate ? <Badge variant="secondary">{estimate}</Badge> : null}
        <Assignee issue={issue} />
      </div>
    </div>
  );
}
