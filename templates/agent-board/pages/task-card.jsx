import { Badge, Row } from "flamingo/react";
import Bot from "flamingo/icons/bot";
import { channelOf, useLease } from "./tasks.js";

/** Markdown as a line of plain text. */
const withoutMarks = (text = "") => text.replace(/[*_`#]/g, "").replace(/\s+-\s/g, " · ");

export function TaskCard({ task, onOpen }) {
  const { title, body, proof, labels = [], leaseHolder, reviewApproved } = task.data;
  const lease = useLease(task);
  return (
    <button className="task" onClick={onOpen}>
      <h3>{title ?? task.id}</h3>
      <p className="fl-muted clamp">{withoutMarks(proof || body)}</p>
      <Row gap="xs">
        <Badge variant="secondary">#{channelOf(task)}</Badge>
        {labels.map((label) => (
          <Badge variant="secondary" key={label}>{label}</Badge>
        ))}
        {reviewApproved && <Badge variant="success">Approved</Badge>}
      </Row>
      {leaseHolder && (
        <span className="holder">
          <Bot /> {leaseHolder} {lease && <Badge variant={lease.variant}>{lease.text}</Badge>}
        </span>
      )}
    </button>
  );
}
