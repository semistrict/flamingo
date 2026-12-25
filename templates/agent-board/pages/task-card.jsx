import { Badge, Row, useNow } from "flamingo/react";
import { channelOf } from "./tasks.js";

export function TaskCard({ task }) {
  const { title, body, proof, state, labels = [], leaseHolder, leaseExpiresAt, reviewApproved } = task.data;
  // An agent that stops renewing its lease loses the task: anyone may claim it again.
  const expired = useNow() > Date.parse(leaseExpiresAt);
  const text = proof || body;
  return (
    <article className="task">
      <h3>{title ?? task.id}</h3>
      <Row gap="sm">
        <Badge>#{channelOf(task)}</Badge>
        {labels.map((label) => (
          <Badge key={label}>{label}</Badge>
        ))}
        {leaseHolder && <Badge variant="info">⛏ {leaseHolder}</Badge>}
        {state === "claimed" && expired && <Badge variant="warning">lease expired — reclaimable</Badge>}
        {reviewApproved && <Badge variant="success">approved</Badge>}
      </Row>
      {text && <p className="muted">{text}</p>}
    </article>
  );
}
