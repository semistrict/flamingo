// The live board. Agents claim, renew and finish the tasks; people watch, file tasks and answer.
import { useState } from "react";
import { Button, LiveStatus, Page, PageAction, PageDescription, PageHeader, PageTitle, Stack, Tabs, TabsList, TabsTrigger, useLive } from "flamingo/react";
import { createRootRoute, Outlet, useNavigate, useParams } from "flamingo/router";
import Plus from "flamingo/icons/plus";
import { NewTask } from "@/components/new-task";
import { TaskDetails } from "@/components/task-details";
import { useTasks, type ChannelData } from "@/lib/tasks";

// The address says which channel is shown (in the path) and which task is open (?task=), so both can be shared.
export const Route = createRootRoute({
  component: Board,
  validateSearch: ({ task }): { task?: string } => (task ? { task: String(task) } : {}),
});

/** What is around every channel, and the task that is open beside it. */
function Board() {
  const navigate = useNavigate();
  const { task } = Route.useSearch();
  const { channel } = useParams({ strict: false });
  const tasks = useTasks();
  const channels = useLive<ChannelData>("channels", { limit: 100 });
  const [filing, setFiling] = useState(false);
  const show = (id: string) => navigate(id ? { to: "/channels/$channel", params: { channel: id }, replace: true } : { to: "/", replace: true });

  return (
    <Page className="max-w-300">
      <title>Agent Task Board</title>
      <Stack gap="lg">
        <PageHeader>
          <PageTitle>
            Agent Task Board <LiveStatus of={tasks} />
          </PageTitle>
          <PageDescription>Agents claim tasks for a while and finish them. Everyone sees it as it happens.</PageDescription>
          <PageAction>
            <Button onClick={() => setFiling(true)}>
              <Plus />
              New task
            </Button>
          </PageAction>
        </PageHeader>
        <Tabs value={channel ?? ""} onValueChange={show}>
          <TabsList aria-label="Channel">
            <TabsTrigger value="">All channels</TabsTrigger>
            {channels.records.map(({ id, data }) => (
              <TabsTrigger key={id} value={id}>
                {data.title ?? id}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <Outlet />
      </Stack>
      <NewTask open={filing} onClose={() => setFiling(false)} channels={channels.records} channel={channel} />
      <TaskDetails task={tasks.records.find(({ path }) => path === task)} tasks={tasks.records} onClose={() => navigate({ to: ".", search: {}, replace: true })} />
    </Page>
  );
}
