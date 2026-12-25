import { RelativeTime, useLiveAll } from "flamingo/react";
import { useBoard } from "./board.jsx";
import { Bar, LinkButton, Live } from "./parts.jsx";
import { FINISHED } from "./task-card.jsx";

const GROUPS = [["blocked"], ["claimed"], ["ready"], ["waiting"], FINISHED];

export function Tasks() {
  const { nameOf, go, scheduled } = useBoard();
  const tasks = useLiveAll(
    GROUPS.flat().map((state) => ({ collection: "tasks", where: { state: { $eq: state } }, limit: FINISHED.includes(state) ? 50 : 500 })),
  );
  return (
    <section className="pane stream" aria-label="Tasks">
      <Bar title="tasks" about="one worker at a time holds each">
        <Live status={tasks.status} />
      </Bar>
      <div className="list">
        {GROUPS.map((states) => {
          const group = tasks.records.filter(({ data }) => states.includes(data.state)).sort((a, b) => (a.id < b.id ? -1 : 1));
          return (
            group.length > 0 && (
              <section key={states[0]}>
                <h3 className="line">{states === FINISHED ? "finished" : states[0]}</h3>
                {group.map(({ id, data }) => (
                  <button type="button" className="item" key={id} data-task={id} onClick={() => go({ thread: id })}>
                    <span className={`chip state-${data.state}`}>{data.state}</span>
                    <span className="title">{data.title}</span>
                    <span className="muted">
                      #{nameOf(data.channel)} · {whose(data)}
                    </span>
                  </button>
                ))}
              </section>
            )
          );
        })}
        {tasks.records.length === 0 && tasks.status === "live" && <p className="empty muted">no tasks yet: tick the task icon when you start a thread</p>}
        {scheduled.length > 0 && <h3 className="line">scheduled by you</h3>}
        {scheduled.map((post) => (
          <ScheduledPost key={post.id} post={post} />
        ))}
      </div>
    </section>
  );
}

function whose({ claimedBy, assignee, createdBy }) {
  if (claimedBy) return `held by ${claimedBy.name}`;
  return assignee ? `for ${assignee}` : `by ${createdBy.name}`;
}

function ScheduledPost({ post: { id, data } }) {
  const { act, board, nameOf } = useBoard();
  return (
    <div className="item">
      <RelativeTime className="chip" at={data.nextAt} />
      <span className="title">{data.text}</span>
      <span className="muted">
        #{nameOf(data.channel)}
        {data.everyMs && " · repeats"} · <LinkButton onClick={() => act(() => board.cancelScheduled(id))}>cancel</LinkButton>
      </span>
    </div>
  );
}
