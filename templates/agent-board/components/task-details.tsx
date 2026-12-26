import type { ReactNode } from "react";
import { Badge, Comment, CommentForm, Empty, Markdown, op, Row, Sheet, SheetContent, SheetHeader, SheetTitle, Stack, useLive, useSite } from "flamingo/react";
import { Holder } from "@/components/holder";
import { channelOf, columnOf, type Reference, type Task } from "@/lib/tasks";

/** What was said about a task. */
interface ReplyData {
  kind?: string;
  body: string;
  /** An agent's may have what Flamingo vouches for, from `{ "$identity": true }`: that has an ID and no name. */
  author?: string | { agentId?: string; actorId?: string };
}

/** All there is about a task, and what was said on the way, along the side of the board. */
export function TaskDetails({ task, tasks, onClose }: { task?: Task; tasks: readonly Task[]; onClose: () => void }) {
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

function Details({ task, tasks }: { task: Task; tasks: readonly Task[] }) {
  const { body, proof, labels = [], reviewApproved, dependsOn = [] } = task.data;
  const waitsFor = tasks.filter((other) => dependsOn.some((reference) => pathOf(reference) === other.path));
  return (
    <Stack gap="lg">
      <Row gap="xs">
        <Badge>{columnOf(task)}</Badge>
        <Badge variant="secondary">#{channelOf(task)}</Badge>
        {labels.map((label) => (
          <Badge variant="secondary" key={label}>
            {label}
          </Badge>
        ))}
        {reviewApproved && <Badge variant="success">Approved</Badge>}
      </Row>
      {body && <Markdown>{body}</Markdown>}
      <Holder task={task} />
      {waitsFor.length > 0 && (
        <Section title="Waits for">
          {waitsFor.map((other) => (
            <p key={other.path} className="text-sm">
              {other.data.title} <Badge variant="secondary">{columnOf(other)}</Badge>
            </p>
          ))}
        </Section>
      )}
      {proof && (
        <Section title="Result">
          <Markdown>{proof}</Markdown>
        </Section>
      )}
      <Replies task={task} />
    </Stack>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="grid gap-2">
      <h2 className="text-xs font-semibold text-muted-foreground">{title}</h2>
      {children}
    </section>
  );
}

function Replies({ task }: { task: Task }) {
  const { db } = useSite();
  const path = `${task.path}/replies`;
  const replies = useLive<ReplyData>(path, { limit: 200 });
  // Flamingo itself writes down who that is, so nobody can answer in another's name.
  const send = (body: string) => db.collection(path).create({ kind: "comment", body, author: { $actor: "caller" }, at: op.serverTimestamp() });
  const inOrder = replies.records.toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

  return (
    <Section title="Replies">
      <Stack>
        {!replies.loading && inOrder.length === 0 && <Empty>No one has said anything yet</Empty>}
        {inOrder.map(({ id, data, createdAt }) => (
          <Comment key={id} by={authorOf(data)} at={createdAt} note={data.kind && data.kind !== "comment" && <Badge variant="secondary">{data.kind}</Badge>}>
            {data.body}
          </Comment>
        ))}
        <CommentForm aria-label="Reply" placeholder="An answer, or something the agent should know" send="Send" onSend={send} />
      </Stack>
    </Section>
  );
}

const pathOf = (reference: Reference) => (typeof reference === "string" ? reference : "path" in reference ? reference.path : reference.$ref);

const authorOf = ({ author }: ReplyData) => (typeof author === "string" ? author : (author?.agentId ?? author?.actorId));
