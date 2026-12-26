import { Badge } from "flamingo/react";
import Bot from "flamingo/icons/bot";
import { useLease, type Task } from "@/lib/tasks";

/** The agent that has claimed a task, and for how much longer. */
export function Holder({ task }: { task: Task }) {
  const lease = useLease(task);
  if (!task.data.leaseHolder) return null;
  return (
    <span className="flex flex-wrap items-center gap-1.5 text-xs">
      <Bot /> {task.data.leaseHolder} {lease && <Badge variant={lease.variant}>{lease.text}</Badge>}
    </span>
  );
}
