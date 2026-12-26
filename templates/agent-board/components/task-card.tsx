import { Badge, Row } from "flamingo/react";
import { Holder } from "@/components/holder";
import { channelOf, type Task } from "@/lib/tasks";

/** Markdown as a line of plain text. */
const withoutMarks = (text = "") => text.replace(/[*_`#]/g, "").replace(/\s+-\s/g, " · ");

export function TaskCard({ task, onOpen }: { task: Task; onOpen: () => void }) {
  const { title, body, proof, labels = [], reviewApproved } = task.data;
  return (
    <button
      className="grid w-full animate-rise cursor-pointer gap-2 rounded-md border bg-background p-3 text-left transition-colors stagger hover:border-muted-foreground"
      onClick={onOpen}
    >
      <h3 className="text-[13px] leading-snug font-semibold">{title ?? task.id}</h3>
      <p className="line-clamp-2 text-xs text-muted-foreground">{withoutMarks(proof || body)}</p>
      <Row gap="xs">
        <Badge variant="secondary">#{channelOf(task)}</Badge>
        {labels.map((label) => (
          <Badge variant="secondary" key={label}>
            {label}
          </Badge>
        ))}
        {reviewApproved && <Badge variant="success">Approved</Badge>}
      </Row>
      <Holder task={task} />
    </button>
  );
}
