// The small signs an issue is recognized by, in the list, on the board and in its details.
import { Badge } from "flamingo/react";
import { initials, nextPriority, nextStatus, priorityOf, statusOf } from "./issues.js";
import { useWorkspace } from "./workspace.jsx";

export const Dot = ({ color = "var(--primary)" }) => <span className="dot" style={{ background: color }} />;

/** The icon of a status or a priority, in its color. */
export const Mark = ({ of: { Icon, color } }) => <Icon style={{ color }} />;

/** Its status. A click moves it on. */
export function StatusButton({ issue }) {
  const { editIssue } = useWorkspace();
  const status = statusOf(issue);
  const advance = (event) => {
    event.stopPropagation();
    editIssue(issue, { status: nextStatus(issue) });
  };
  return (
    <button type="button" className="mark-button status-btn" title={`${status.label} (click to advance)`} onClick={advance}>
      <Mark of={status} />
    </button>
  );
}

/** Its priority. A click goes to the next. */
export function PriorityButton({ issue }) {
  const { editIssue } = useWorkspace();
  const priority = priorityOf(issue);
  const cycle = (event) => {
    event.stopPropagation();
    editIssue(issue, { priority: nextPriority(issue) });
  };
  return (
    <button type="button" className="mark-button" title={`${priority.label} (click to cycle)`} onClick={cycle}>
      <Mark of={priority} />
    </button>
  );
}

export function LabelBadges({ issue }) {
  const { labels } = useWorkspace();
  const own = (issue.data.labels ?? []).map((id) => labels.byId.get(id)).filter(Boolean);
  return own.map(({ id, data }) => (
    <Badge variant="secondary" key={id}>
      <Dot color={data.color} />
      {data.name}
    </Badge>
  ));
}

export function Assignee({ issue }) {
  const { assignee } = issue.data;
  return (
    <span className="avatar" title={assignee || "Unassigned"}>
      {initials(assignee)}
    </span>
  );
}

/** Every label, to switch on and off. `value` is the ids of those that are on. */
export function LabelPicker({ value, onChange }) {
  const { labels } = useWorkspace();
  const toggle = (id) => onChange(value.includes(id) ? value.filter((other) => other !== id) : [...value, id]);
  return (
    <div className="label-picker" role="group" aria-label="Labels">
      {labels.records.map(({ id, data }) => (
        <button type="button" key={id} className="label-toggle" aria-pressed={value.includes(id)} onClick={() => toggle(id)}>
          <Dot color={data.color} />
          {data.name}
        </button>
      ))}
    </div>
  );
}
