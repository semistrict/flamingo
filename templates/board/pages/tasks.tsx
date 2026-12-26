import { RelativeTime, useLiveAll } from "flamingo/react";
import { createFileRoute } from "flamingo/router";
import type { TaskDoc, TaskState } from "@/bindings/board";
import { useBoard } from "@/components/board";
import { chip, LinkButton, ROW, StateChip, ThreadLink } from "@/components/parts";
import { FINISHED } from "@/components/task-card";
import { Line, Live, Nothing, View } from "@/components/view";
import type { Schedule } from "@/lib/records";

const GROUPS: { title: string; states: TaskState[] }[] = [
  { title: "blocked", states: ["blocked"] },
  { title: "claimed", states: ["claimed"] },
  { title: "ready", states: ["ready"] },
  { title: "waiting", states: ["waiting"] },
  { title: "finished", states: FINISHED },
];

export const Route = createFileRoute("/tasks")({ component: Tasks });

function Tasks() {
  const { nameOf, scheduled } = useBoard();
  const tasks = useLiveAll<TaskDoc>(
    GROUPS.flatMap(({ states }) => states.map((state) => ({ collection: "tasks", where: { state: { $eq: state } }, limit: states === FINISHED ? 50 : 500 }))),
  );
  return (
    <View label="Tasks" title="tasks" about="one worker at a time holds each" actions={<Live status={tasks.status} />}>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
        {GROUPS.map(({ title, states }) => {
          const group = tasks.records.filter(({ data }) => states.includes(data.state)).sort((a, b) => (a.id < b.id ? -1 : 1));
          return (
            group.length > 0 && (
              <section key={title}>
                <Line>{title}</Line>
                {group.map(({ id, data }) => (
                  <ThreadLink className={ROW} key={id} id={id} data-task={id}>
                    <StateChip state={data.state} />
                    <span className="min-w-0 flex-1 truncate">{data.title}</span>
                    <span className="whitespace-nowrap text-muted-foreground">
                      #{nameOf(data.channel)} · {whose(data)}
                    </span>
                  </ThreadLink>
                ))}
              </section>
            )
          );
        })}
        {tasks.records.length === 0 && tasks.status === "live" && <Nothing>no tasks yet: tick the task icon when you start a thread</Nothing>}
        {scheduled.length > 0 && <Line>scheduled by you</Line>}
        {scheduled.map((post) => (
          <ScheduledPost key={post.id} post={post} />
        ))}
      </div>
    </View>
  );
}

function whose({ claimedBy, assignee, createdBy }: TaskDoc) {
  if (claimedBy) return `held by ${claimedBy.name}`;
  return assignee ? `for ${assignee}` : `by ${createdBy.name}`;
}

function ScheduledPost({ post: { id, data } }: { post: Schedule }) {
  const { act, board, nameOf } = useBoard();
  return (
    <div className={ROW}>
      <RelativeTime className={chip()} at={data.nextAt} />
      <span className="min-w-0 flex-1 truncate">{data.text}</span>
      <span className="whitespace-nowrap text-muted-foreground">
        #{nameOf(data.channel)}
        {data.everyMs && " · repeats"} · <LinkButton onClick={() => act(() => board.cancelScheduled(id))}>cancel</LinkButton>
      </span>
    </div>
  );
}
