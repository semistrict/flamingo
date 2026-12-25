import { useState } from "react";
import { Button, RelativeTime, useLive, useNow } from "flamingo/react";
import { useBoard } from "./board.jsx";
import { LineForm } from "./parts.jsx";
import { count } from "./words.js";

export const FINISHED = ["completed", "failed", "canceled"];

/** A thread's task: what state it is in, and what you may do about it. */
export function TaskCard({ id }) {
  const task = useLive("tasks", { where: { id }, limit: 1 }).records[0];
  if (!task) return null;
  return (
    <div className="task" data-state={task.data.state}>
      <span className={`chip state-${task.data.state}`}>{task.data.state}</span>
      <span className="muted">
        <Situation task={task} />
      </span>
      <Actions task={task} />
    </div>
  );
}

const isLapsed = ({ state, leaseUntil }, now) => state === "claimed" && Date.parse(leaseUntil) <= now;

function Situation({ task: { data, updatedAt } }) {
  const now = useNow();
  switch (data.state) {
    case "waiting":
      return `waits for ${count(data.needs.length, "task")}`;
    case "ready":
      return data.assignee ? `for ${data.assignee}` : "for anyone";
    case "claimed":
      if (isLapsed(data, now)) return `${data.claimedBy.name} let it lapse`;
      return <>held by {data.claimedBy.name}, free <RelativeTime at={data.leaseUntil} /> unless renewed</>;
    case "blocked":
      return `${data.blocked.kind}: ${data.blocked.reason}`;
    default:
      return <RelativeTime at={updatedAt} />;
  }
}

/** What some actions ask for first. */
const QUESTIONS = {
  Complete: "what you did (optional)",
  Block: "what is in the way",
  Fail: "what is in the way",
  Assign: "who (empty: anyone)",
};

function Actions({ task: { id, data } }) {
  const { act, board, me, claims } = useBoard();
  const now = useNow();
  const [asking, setAsking] = useState(null);
  const { state, assignee, claimedBy, createdBy } = data;

  const isForMe = !assignee || assignee === me.key || me.key.startsWith(`${assignee}/`);
  const isFree = state === "ready" || isLapsed(data, now);
  const isMine = state === "claimed" && claimedBy.key === me.key && claims.has(id);
  const isManager = createdBy.uid === me.uid || me.owner;
  const isFinished = FINISHED.includes(state);
  const task = () => board.task(id);

  const ACTIONS = {
    Claim: isFree && isForMe && (() => claims.take(id)),
    Complete: isMine && ((text) => claims.get(id).complete(text || undefined)),
    Block: isMine && ((text) => claims.get(id).block("question", text)),
    Fail: isMine && ((text) => claims.get(id).fail(text)),
    Release: isMine && (() => claims.get(id).release()),
    Unblock: isManager && state === "blocked" && (() => task().unblock()),
    Reopen: isManager && isFinished && (() => task().reopen()),
    Assign: isManager && !isFinished && ((text) => task().assign(text.replace(/^@/, "") || null)),
    "Cancel task": isManager && !isFinished && (() => task().cancel()),
  };
  const variant = { Claim: "default", Unblock: "default", Release: "ghost", "Cancel task": "ghost" };
  return (
    <>
      <div className="row">
        {Object.entries(ACTIONS).map(
          ([name, run]) =>
            run && (
              <Button key={name} size="sm" variant={variant[name] ?? "outline"} onClick={() => (name in QUESTIONS ? setAsking(name) : act(run))}>
                {name}
              </Button>
            ),
        )}
      </div>
      {asking && ACTIONS[asking] && (
        <LineForm key={asking} label={asking} placeholder={QUESTIONS[asking]} button={asking} onSave={(text) => act(() => ACTIONS[asking](text))} onClose={() => setAsking(null)} />
      )}
    </>
  );
}
