import type { ReactNode } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "flamingo/react";
import type { Status } from "@/bindings/tracker";
import { Mark } from "@/components/issue-marks";
import { useWorkspace } from "@/components/workspace";
import { PRIORITIES, STATUSES, type Choice, type Priority } from "@/lib/issues";

const POINTS = [1, 2, 3, 5, 8];

/** The fields that are one of a few, and what they hold. IDs are "" for none. */
interface Fields {
  teamId: string;
  status: Status;
  priority: Priority;
  projectId: string;
  cycleId: string;
  estimate: number | null;
}

type Choices = { [Field in keyof Fields]: { label: string; options: { value: Fields[Field]; label: ReactNode }[] } };

interface IssueSelectProps<Field extends keyof Fields> {
  field: Field;
  value: Fields[Field];
  onChange(value: Fields[Field]): void;
  className?: string;
}

/** One field of an issue to choose: `<IssueSelect field="status" value={…} onChange={…} />`. */
export function IssueSelect<Field extends keyof Fields>({ field, value, onChange, className }: IssueSelectProps<Field>) {
  const { teams, projects, cycles } = useWorkspace();
  const choices: Choices = {
    teamId: { label: "Team", options: teams.records.map(({ id, data }) => ({ value: id, label: `${data.icon ?? ""} ${data.name}` })) },
    status: { label: "Status", options: STATUSES.map(marked) },
    priority: { label: "Priority", options: PRIORITIES.map(marked) },
    projectId: { label: "Project", options: [{ value: "", label: "No project" }, ...projects.records.map(named)] },
    cycleId: { label: "Cycle", options: [{ value: "", label: "No cycle" }, ...cycles.records.map(named)] },
    estimate: { label: "Estimate", options: [{ value: null, label: "None" }, ...POINTS.map((points) => ({ value: points, label: `${points} pts` }))] },
  };
  const { label, options }: Choices[Field] = choices[field];
  return (
    <Select<Fields[Field]> value={value} onValueChange={onChange}>
      <SelectTrigger size="sm" aria-label={label} className={className}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map(({ value, label }) => (
          <SelectItem key={value} value={value}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const named = ({ id, data }: { id: string; data: { name: string } }) => ({ value: id, label: data.name });

const marked = <Id,>(choice: Choice<Id>) => ({
  value: choice.id,
  label: (
    <span className="flex items-center gap-1.75">
      <Mark of={choice} /> {choice.label}
    </span>
  ),
});
