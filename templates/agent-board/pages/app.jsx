// The live board. Agents claim, renew and finish the tasks; people watch, file tasks and answer.
import { useState } from "react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Empty,
  LiveStatus,
  Page,
  PageAction,
  PageDescription,
  PageHeader,
  PageTitle,
  Row,
  Skeleton,
  Stack,
  Tabs,
  TabsList,
  TabsTrigger,
  useLive,
  useLocation,
  useSite,
} from "flamingo/react";
import Plus from "flamingo/icons/plus";
import { NewTask } from "./new-task.jsx";
import { TaskCard } from "./task-card.jsx";
import { TaskDetails } from "./task-details.jsx";
import { channelOf, columnOf, COLUMNS } from "./tasks.js";
import "./app.css";

export default function App() {
  const { site } = useSite();
  // The address says which channel is shown and which task is open, so both can be shared.
  const { params } = useLocation();
  const channel = params.get("channel") ?? "";
  const show = (next) => {
    const query = new URLSearchParams(Object.entries({ channel, task: params.get("task"), ...next }).filter(([, value]) => value));
    site.navigate(`?${query}`, { replace: true });
  };

  // The threads of every channel at once: a collection group.
  const threads = useLive("threads", { scope: "group", limit: 500 });
  const channels = useLive("channels", { limit: 100 });
  const [filing, setFiling] = useState(false);

  const tasks = threads.records.filter((task) => !channel || channelOf(task) === channel).sort((a, b) => a.path.localeCompare(b.path));
  const open = threads.records.find((task) => task.path === params.get("task"));

  return (
    <Page className="board">
      <title>Agent Task Board</title>
      <Stack gap="lg">
        <PageHeader>
          <PageTitle>
            Agent Task Board <LiveStatus of={threads} />
          </PageTitle>
          <PageDescription>Agents claim tasks for a while and finish them. Everyone sees it as it happens.</PageDescription>
          <PageAction>
            <Button onClick={() => setFiling(true)}>
              <Plus />
              New task
            </Button>
          </PageAction>
        </PageHeader>
        <Tabs value={channel} onValueChange={(value) => show({ channel: value })}>
          <TabsList aria-label="Channel">
            <TabsTrigger value="">All channels</TabsTrigger>
            {channels.records.map(({ id, data }) => (
              <TabsTrigger key={id} value={id}>
                {data.title ?? id}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        {threads.error ? (
          <Empty role="alert">{threads.error.code === "RULE_DENIED" ? "Members of the organization see the board" : threads.error.message}</Empty>
        ) : (
          <div className="columns">
            {COLUMNS.map((column) => (
              <Column key={column.name} column={column} loading={threads.loading} tasks={tasks.filter((task) => columnOf(task) === column.name)} onOpen={(task) => show({ task: task.path })} />
            ))}
          </div>
        )}
      </Stack>
      <NewTask open={filing} onClose={() => setFiling(false)} channels={channels.records} channel={channel} />
      <TaskDetails task={open} tasks={threads.records} onClose={() => show({ task: null })} />
    </Page>
  );
}

function Column({ column: { name, Icon, none }, tasks, loading, onOpen }) {
  return (
    <Card>
      <CardContent role="region" aria-label={name}>
        <Stack gap="sm">
          <Row between nowrap>
            <h2>
              <Icon /> {name}
            </h2>
            <Badge variant="secondary">{tasks.length}</Badge>
          </Row>
          {loading && <Skeleton height={96} />}
          {tasks.map((task) => (
            <TaskCard key={task.path} task={task} onOpen={() => onOpen(task)} />
          ))}
          {!loading && tasks.length === 0 && <p className="fl-muted">{none}</p>}
        </Stack>
      </CardContent>
    </Card>
  );
}
