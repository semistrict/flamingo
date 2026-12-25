import { Badge, Comment, CommentForm, Empty, Markdown, op, Row, Sheet, SheetContent, SheetHeader, SheetTitle, Stack, useLive, useSite } from "flamingo/react";
import Bot from "flamingo/icons/bot";
import { channelOf, columnOf, useLease } from "./tasks.js";

/** All there is about a task, and what was said on the way, along the side of the board. */
export function TaskDetails({ task, tasks, onClose }) {
  return (
    <Sheet open={Boolean(task)} onOpenChange={onClose}>
      {/* While it closes there is no task, and the sheet still shows the last one. */}
      <SheetContent>
        <SheetHeader>
          <SheetTitle>{task?.data.title}</SheetTitle>
        </SheetHeader>
        {task && <Details key={task.path} task={task} tasks={tasks} />}
      </SheetContent>
    </Sheet>
  );
}

function Details({ task, tasks }) {
  const { body, proof, labels = [], leaseHolder, reviewApproved, dependsOn = [] } = task.data;
  const lease = useLease(task);
  const waitsFor = tasks.filter((other) => dependsOn.some((reference) => pathOf(reference) === other.path));
  return (
    <Stack gap="lg">
      <Row gap="xs">
        <Badge>{columnOf(task)}</Badge>
        <Badge variant="secondary">#{channelOf(task)}</Badge>
        {labels.map((label) => (
          <Badge variant="secondary" key={label}>{label}</Badge>
        ))}
        {reviewApproved && <Badge variant="success">Approved</Badge>}
      </Row>
      {body && <Markdown>{body}</Markdown>}
      {leaseHolder && (
        <span className="holder">
          <Bot /> {leaseHolder} {lease && <Badge variant={lease.variant}>{lease.text}</Badge>}
        </span>
      )}
      {waitsFor.length > 0 && (
        <section>
          <h2>Waits for</h2>
          {waitsFor.map((other) => (
            <p key={other.path}>
              {other.data.title} <Badge variant="secondary">{columnOf(other)}</Badge>
            </p>
          ))}
        </section>
      )}
      {proof && (
        <section>
          <h2>Result</h2>
          <Markdown>{proof}</Markdown>
        </section>
      )}
      <Replies task={task} />
    </Stack>
  );
}

function Replies({ task }) {
  const { db } = useSite();
  const path = `${task.path}/replies`;
  const replies = useLive(path, { limit: 200 });
  // Flamingo itself writes down who that is, so nobody can answer in another's name.
  const send = (body) => db.collection(path).create({ kind: "comment", body, author: { $actor: "caller" }, at: op.serverTimestamp() });
  const inOrder = replies.records.toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

  return (
    <section aria-label="Replies">
      <Stack>
        <h2>Replies</h2>
        {!replies.loading && inOrder.length === 0 && <Empty>No one has said anything yet</Empty>}
        {inOrder.map(({ id, data, createdAt }) => (
          <Comment key={id} by={authorOf(data)} at={createdAt} note={data.kind && data.kind !== "comment" && <Badge variant="secondary">{data.kind}</Badge>}>
            {data.body}
          </Comment>
        ))}
        <CommentForm aria-label="Reply" placeholder="An answer, or something the agent should know" send="Send" onSend={send} />
      </Stack>
    </section>
  );
}

/** The path that a reference to another task is, as a record has it or as the client reads it. */
const pathOf = (reference) => reference?.path ?? reference?.$ref ?? reference;

/** Who wrote a reply. An agent's may have what Flamingo vouches for, from `{ "$identity": true }`: that has an ID and no name. */
const authorOf = ({ author }) => author?.agentId ?? author?.actorId ?? author;
