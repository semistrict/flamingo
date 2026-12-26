import { Button } from "flamingo/react";
import Plus from "flamingo/icons/plus";
import { Board } from "flamingo/sortable";
import { Assignee, Identifier, LabelBadges, Mark, PriorityButton } from "@/components/issue-marks";
import type { IssuesProps } from "@/components/tracker";
import { useWorkspace } from "@/components/workspace";
import { STATUSES, WORKFLOW } from "@/lib/issues";

/** Issues in columns by status. Moving one to another column changes its status; the toolbar decides the order. */
export function IssueBoard({ issues, selectedKey, onOpen, onCreate }: IssuesProps) {
  const { editIssue } = useWorkspace();

  const columns = WORKFLOW.map((id) => STATUSES.find((status) => status.id === id)!).map((status) => ({
    id: status.id,
    title: status.label,
    icon: <Mark of={status} />,
    actions: (
      <Button variant="ghost" size="icon-sm" aria-label={`Add to ${status.label}`} onClick={() => onCreate(status.id)}>
        <Plus />
      </Button>
    ),
  }));
  return (
    <Board
      aria-label="Issues by status"
      className="p-4 [&_li:has([aria-current])]:border-primary"
      columns={columns}
      items={issues.filter((issue) => WORKFLOW.includes(issue.data.status))}
      columnOf={(issue) => issue.data.status}
      onMove={(issue, { column }) => (column === issue.data.status ? undefined : editIssue(issue, { status: column }))}
    >
      {(issue) => (
        <article className="flex cursor-pointer flex-col gap-2" aria-current={issue.data.identifier === selectedKey || undefined} onClick={() => onOpen(issue.data.identifier)}>
          <div className="flex items-center justify-between">
            <Identifier of={issue} />
            <Assignee issue={issue} />
          </div>
          <button type="button" className="cursor-pointer text-left text-sm/snug font-medium">
            {issue.data.title}
          </button>
          <div className="flex flex-wrap items-center gap-1.25">
            <PriorityButton issue={issue} />
            <LabelBadges issue={issue} />
          </div>
        </article>
      )}
    </Board>
  );
}
