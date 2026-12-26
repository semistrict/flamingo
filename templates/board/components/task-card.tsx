import { useState } from "react";
import { Button, RelativeTime, useLive, useNow } from "flamingo/react";
import type { TaskDoc, TaskState } from "@/bindings/board";
import { useBoard } from "@/components/board";
import { LineForm, StateChip } from "@/components/parts";
import type { Task } from "@/lib/records";
import { count } from "@/lib/words";

export const FINISHED: TaskState[] = ["completed", "failed", "canceled"];

/** A thread's task: what state it is in, and what you may do about it. */
export function TaskCard({ id }: { id: string }) {
  const task = useLive<TaskDoc>("tasks", { where: { id }, limit: 1 }).records[0];
  if (!task) return null;
  return (
    <div className="flex-none border-b border-border px-5 py-3" data-state={task.data.state}>
      <div className="flex items-center gap-2 text-muted-foreground">
        <StateChip state={task.data.state} />
        <span>
          <Situation task={task} />
        </span>
      </div>
      <Actions task={task} />
    </div>
  );
}

const isLapsed = ({ state, leaseUntil }: TaskDoc, now: number) => state === "claimed" && Date.parse(leaseUntil!) <= now;

function Situation({ task: { data, updatedAt } }: { task: Task }) {
  const now = useNow();
  if (data.state === "waiting") return `waits for ${count(data.needs.length, "task")}`;
  if (data.state === "ready") return data.assignee ? `for ${data.assignee}` : "for anyone";
  if (data.claimedBy && data.state === "claimed") {
    if (isLapsed(data, now)) return `${data.claimedBy.name} let it lapse`;
    return (
      <>
        held by {data.claimedBy.name}, free <RelativeTime at={data.leaseUntil} /> unless renewed
      </>
    );
  }
  if (data.blocked) return `${data.blocked.kind}: ${data.blocked.reason}`;
  return <RelativeTime at={updatedAt} />;
}

interface TaskAction {
  name: string;
  /** Whether you may do it now. */
  shown: boolean;
  variant?: "default" | "outline" | "ghost";
  /** What to ask for first. */
  question?: string;
  /** `text` answers the question. */
  run(text: string): unknown;
}

function Actions({ task: { id, data } }: { task: Task }) {
  const { act, board, me, claims } = useBoard();
  const now = useNow();
  const [asking, setAsking] = useState<string | null>(null);
  const { state, assignee, claimedBy, createdBy } = data;

  const isForMe = !assignee || assignee === me.key || me.key.startsWith(`${assignee}/`);
  const isFree = state === "ready" || isLapsed(data, now);
  const isMine = state === "claimed" && claimedBy?.key === me.key && claims.has(id);
  const isManager = createdBy.uid === me.uid || me.owner;
  const isFinished = FINISHED.includes(state);
  const task = () => board.task(id);

  const all: TaskAction[] = [
    { name: "Claim", variant: "default", shown: isFree && isForMe, run: () => claims.take(id) },
    { name: "Complete", question: "what you did (optional)", shown: isMine, run: (text) => claims.get(id).complete(text || undefined) },
    { name: "Block", question: "what is in the way", shown: isMine, run: (text) => claims.get(id).block("question", text) },
    { name: "Fail", question: "what is in the way", shown: isMine, run: (text) => claims.get(id).fail(text) },
    { name: "Release", variant: "ghost", shown: isMine, run: () => claims.get(id).release() },
    { name: "Unblock", variant: "default", shown: isManager && state === "blocked", run: () => task().unblock() },
    { name: "Reopen", shown: isManager && isFinished, run: () => task().reopen() },
    { name: "Assign", question: "who (empty: anyone)", shown: isManager && !isFinished, run: (text) => task().assign(text.replace(/^@/, "") || null) },
    { name: "Cancel task", variant: "ghost", shown: isManager && !isFinished, run: () => task().cancel() },
  ];
  const actions = all.filter(({ shown }) => shown);
  const asked = actions.find(({ name }) => name === asking);
  return (
    <>
      <div className="mt-2.5 flex flex-wrap gap-2 empty:hidden">
        {actions.map(({ name, variant, question, run }) => (
          <Button key={name} size="sm" variant={variant ?? "outline"} onClick={() => (question ? setAsking(name) : act(() => run("")))}>
            {name}
          </Button>
        ))}
      </div>
      {asked && (
        <LineForm key={asked.name} className="mt-2.5" label={asked.name} placeholder={asked.question} button={asked.name} onSave={(text) => act(() => asked.run(text))} onClose={() => setAsking(null)} />
      )}
    </>
  );
}
