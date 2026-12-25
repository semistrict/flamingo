import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "flamingo/react";
import { Mark } from "./issue-marks.jsx";
import { PRIORITIES, STATUSES } from "./issues.js";
import { useWorkspace } from "./workspace.jsx";

const POINTS = [1, 2, 3, 5, 8];

/** One field of an issue to choose: `<IssueSelect field="status" value={…} onChange={…} />`. */
export function IssueSelect({ field, value, onChange }) {
  const { teams, projects, cycles } = useWorkspace();
  const named = ({ id, data }) => ({ value: id, label: data.name });
  const marked = (choice) => ({ value: choice.id, label: <span className="marked"><Mark of={choice} /> {choice.label}</span> });
  const { label, options } = {
    teamId: { label: "Team", options: teams.records.map(({ id, data }) => ({ value: id, label: `${data.icon} ${data.name}` })) },
    status: { label: "Status", options: STATUSES.map(marked) },
    priority: { label: "Priority", options: PRIORITIES.map(marked) },
    projectId: { label: "Project", options: [{ value: "", label: "No project" }, ...projects.records.map(named)] },
    cycleId: { label: "Cycle", options: [{ value: "", label: "No cycle" }, ...cycles.records.map(named)] },
    estimate: { label: "Estimate", options: [{ value: null, label: "None" }, ...POINTS.map((points) => ({ value: points, label: `${points} pts` }))] },
  }[field];
  return <Select value={value} onValueChange={onChange}>
    <SelectTrigger size="sm" aria-label={label}>
      <SelectValue />
    </SelectTrigger>
    <SelectContent>
      {options.map(({ value, label }) => (
        <SelectItem key={value} value={value}>
          {label}
        </SelectItem>
      ))}
    </SelectContent>
  </Select>;
}
