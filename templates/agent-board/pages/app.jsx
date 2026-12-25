// The live board. Agents claim, renew and finish the tasks; people watch, and see each change as it happens.
import { useState } from "react";
import { Badge, Button, Card, Page, Row, Stack, useLive } from "flamingo/react";
import { TaskCard } from "./task-card.jsx";
import { channelOf, columnOf, COLUMNS } from "./tasks.js";
import "./app.css";

export default function App() {
  // The threads of every channel at once: a collection group.
  const threads = useLive("threads", { scope: "group", limit: 100 });
  const channels = useLive("channels", { limit: 100 });
  const [channel, setChannel] = useState(null);

  const tasks = threads.records
    .filter((task) => channel === null || channelOf(task) === channel)
    .sort((a, b) => a.path.localeCompare(b.path));
  return (
    <Page>
      <title>Agent Task Board</title>
      <Stack gap="lg">
        <Row between>
          <header>
            <Row gap="sm">
              <h1>Agent Task Board</h1>
              <Status live={threads} />
            </Row>
            <p className="muted">Multi-agent task queues across channels with atomic leases and reviewer-gated approvals.</p>
          </header>
          <nav aria-label="Channels">
            <ChannelButton current={channel === null} onClick={() => setChannel(null)}>All channels</ChannelButton>
            {channels.records.map(({ id, data }) => (
              <ChannelButton key={id} current={channel === id} onClick={() => setChannel(id)}>{data.title ?? id}</ChannelButton>
            ))}
          </nav>
        </Row>
        <div className="columns">
          {COLUMNS.map((name) => (
            <Column key={name} name={name} tasks={tasks.filter((task) => columnOf(task) === name)} />
          ))}
        </div>
      </Stack>
    </Page>
  );
}

function Status({ live: { status, error } }) {
  if (error) return <Badge variant="destructive">{error.code === "RULE_DENIED" ? "Sign in to view board" : error.message}</Badge>;
  if (status === "live") return <Badge variant="success">Live</Badge>;
  return <Badge>Connecting…</Badge>;
}

function ChannelButton({ current, ...props }) {
  return <Button size="sm" variant="secondary" aria-pressed={current} {...props} />;
}

function Column({ name, tasks }) {
  return (
    <Card>
      <section className="fl-card-body" aria-label={name}>
        <Stack gap="sm">
          <Row between nowrap>
            <h2>{name}</h2>
            <Badge>{tasks.length}</Badge>
          </Row>
          {tasks.map((task) => (
            <TaskCard key={task.path} task={task} />
          ))}
          {tasks.length === 0 && <p className="muted">Nothing here</p>}
        </Stack>
      </section>
    </Card>
  );
}
