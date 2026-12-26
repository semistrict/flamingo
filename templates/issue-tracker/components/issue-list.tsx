import { useState } from "react";
import { Badge, Button } from "flamingo/react";
import ChevronDown from "flamingo/icons/chevron-down";
import Plus from "flamingo/icons/plus";
import type { Status } from "@/bindings/tracker";
import { Assignee, Dot, Identifier, LabelBadges, Mark, PriorityButton, StatusButton } from "@/components/issue-marks";
import type { IssuesProps } from "@/components/tracker";
import { useWorkspace } from "@/components/workspace";
import { STATUSES, type Issue } from "@/lib/issues";

/** Issues in groups by status, which fold. */
export function IssueList({ issues, selectedKey, onOpen, onCreate, searching }: IssuesProps) {
  const [folded, setFolded] = useState<Status[]>([]);
  const toggle = (id: Status) => setFolded(folded.includes(id) ? folded.filter((other) => other !== id) : [...folded, id]);

  return STATUSES.map((status) => {
    const rows = issues.filter((issue) => issue.data.status === status.id);
    if (rows.length === 0 && (searching || status.id === "canceled")) return null;
    const isOpen = !folded.includes(status.id);
    return (
      <section className="border-b border-border" key={status.id} aria-label={status.label}>
        <header className="sticky top-0 z-2 flex items-center bg-card/85 pr-4 backdrop-blur-sm">
          <button type="button" className="flex flex-1 cursor-pointer items-center gap-2 px-4 py-2.5 text-left text-xs font-semibold" aria-expanded={isOpen} onClick={() => toggle(status.id)}>
            <ChevronDown className={isOpen ? "transition-transform" : "-rotate-90 transition-transform"} />
            <Mark of={status} />
            {status.label}
            <Badge variant="secondary">{rows.length}</Badge>
          </button>
          <Button variant="ghost" size="icon-sm" aria-label={`Add to ${status.label}`} onClick={() => onCreate(status.id)}>
            <Plus />
          </Button>
        </header>
        {isOpen && rows.map((issue) => <IssueRow key={issue.id} issue={issue} selected={issue.data.identifier === selectedKey} onOpen={onOpen} />)}
      </section>
    );
  });
}

function IssueRow({ issue, selected, onOpen }: { issue: Issue; selected: boolean; onOpen(key: string): void }) {
  const { projects } = useWorkspace();
  const { identifier, title, projectId, estimate } = issue.data;
  const project = projectId && projects.byId.get(projectId);
  return (
    <article
      aria-label={identifier}
      aria-current={selected || undefined}
      className="flex cursor-pointer items-center gap-2.5 border-t border-border/60 px-4 py-2 text-sm transition-colors hover:bg-muted/50 aria-[current]:bg-primary/12 max-sm:flex-wrap"
      onClick={() => onOpen(identifier)}
    >
      <PriorityButton issue={issue} />
      <Identifier of={issue} />
      <StatusButton issue={issue} />
      <span className="min-w-0 flex-1 truncate font-medium">{title}</span>
      <div className="flex flex-wrap items-center gap-1.5 max-sm:w-full max-sm:pl-8">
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
    </article>
  );
}
