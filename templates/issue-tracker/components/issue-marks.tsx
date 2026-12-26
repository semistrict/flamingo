// The small signs an issue is recognized by, in the list, on the board and in its details.
import type { MouseEvent } from "react";
import { Badge, UserAvatar } from "flamingo/react";
import { nextPriority, nextStatus, priorityOf, statusOf, type Choice, type Issue } from "@/lib/issues";
import { useWorkspace } from "@/components/workspace";

export const Dot = ({ color, className = "" }: { color: string; className?: string }) => <span className={`block size-2 flex-none rounded-full ${className}`} style={{ background: color }} />;

/** The icon of a status or a priority, in its color. */
export const Mark = ({ of: { Icon, color } }: { of: Pick<Choice<unknown>, "Icon" | "color"> }) => <Icon style={{ color }} />;

export const Identifier = ({ of }: { of: Issue }) => <span className="w-17 flex-none font-mono text-xs text-muted-foreground">{of.data.identifier}</span>;

/** Its status. A click moves it on. */
export function StatusButton({ issue }: { issue: Issue }) {
  const { editIssue } = useWorkspace();
  const status = statusOf(issue);
  return <MarkButton of={status} title={`${status.label} (click to advance)`} onClick={() => editIssue(issue, { status: nextStatus(issue) })} />;
}

/** Its priority. A click goes to the next. */
export function PriorityButton({ issue }: { issue: Issue }) {
  const { editIssue } = useWorkspace();
  const priority = priorityOf(issue);
  return <MarkButton of={priority} title={`${priority.label} (click to cycle)`} onClick={() => editIssue(issue, { priority: nextPriority(issue) })} />;
}

function MarkButton({ of, title, onClick }: { of: Choice<unknown>; title: string; onClick(): void }) {
  const click = (event: MouseEvent) => {
    // The row or card around it opens the issue.
    event.stopPropagation();
    onClick();
  };
  return (
    <button type="button" className="grid size-5.5 flex-none cursor-pointer place-items-center rounded-sm transition hover:bg-muted active:scale-85" title={title} onClick={click}>
      <Mark of={of} />
    </button>
  );
}

export function LabelBadges({ issue }: { issue: Issue }) {
  const { labels } = useWorkspace();
  return labels.records
    .filter(({ id }) => issue.data.labels?.includes(id))
    .map(({ id, data }) => (
      <Badge variant="secondary" key={id}>
        <Dot color={data.color} />
        {data.name}
      </Badge>
    ));
}

export const Assignee = ({ issue }: { issue: Issue }) => <UserAvatar of={issue.data.assignee} size="sm" />;

/** Every label, to switch on and off. `value` is the ids of those that are on. */
export function LabelPicker({ value, onChange }: { value: string[]; onChange(value: string[]): void }) {
  const { labels } = useWorkspace();
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((other) => other !== id) : [...value, id]);
  return (
    <div className="flex flex-wrap gap-1.25" role="group" aria-label="Labels">
      {labels.records.map(({ id, data }) => (
        <button
          type="button"
          key={id}
          className="inline-flex cursor-pointer items-center gap-1.25 rounded-full border border-border bg-background px-2 py-0.5 text-xs text-muted-foreground transition-colors aria-pressed:border-primary aria-pressed:bg-primary/14 aria-pressed:text-foreground"
          aria-pressed={value.includes(id)}
          onClick={() => toggle(id)}
        >
          <Dot color={data.color} />
          {data.name}
        </button>
      ))}
    </div>
  );
}
