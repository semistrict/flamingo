import { Alert, AlertDescription, AlertTitle, Badge, Button, ConnectApi, Page, PageAction, PageDescription, PageHeader, PageTitle, Stack } from "flamingo/react";
import { createFileRoute } from "flamingo/router";
import RefreshCw from "flamingo/icons/refresh-cw";
import { ActivityLists } from "@/components/activity";
import { Charts } from "@/components/charts";
import { RepositoryPicker } from "@/components/repository-picker";
import { Summary } from "@/components/summary";
import { usePulse, type Pulse } from "@/lib/use-pulse";

export const Route = createFileRoute("/")({ component: Dashboard });

function Dashboard() {
  const pulse = usePulse();
  const { github, connected, name, activity } = pulse;

  return (
    <Page>
      <Stack gap="lg">
        <title>GitHub Repo Pulse</title>
        <PageHeader>
          <PageTitle>
            GitHub Repo Pulse <Status pulse={pulse} />
          </PageTitle>
          <PageDescription>{describe(pulse)}</PageDescription>
          {connected && (
            <PageAction>
              <RepositoryPicker pulse={pulse} />
              {/* The activity is GitHub's: Flamingo cannot tell when it changes. A site's own records, with useLive(), need no such button. */}
              <Button variant="outline" disabled={activity.loading} onClick={activity.reload}>
                <RefreshCw />
                Reload from GitHub
              </Button>
            </PageAction>
          )}
        </PageHeader>

        <ConnectApi api={github} name="GitHub" title="See your own repositories">
          This repository is made up. Sign in to GitHub to look at any that you can read. Flamingo keeps your token: this page never sees it.
        </ConnectApi>
        {activity.error && (
          <Alert variant="destructive">
            <AlertTitle>GitHub did not answer for {name}</AlertTitle>
            <AlertDescription>{activity.error.message}</AlertDescription>
          </Alert>
        )}
        <Summary pulse={pulse} />
        <Charts weeks={pulse.weeks} issues={activity.error ? [] : activity.data?.issues} />
        <ActivityLists activity={activity.data} failed={Boolean(activity.error)} />
      </Stack>
    </Page>
  );
}

function Status({ pulse: { connected, activity } }: { pulse: Pulse }) {
  if (!connected) return <Badge variant="warning">Sample</Badge>;
  if (activity.error) return <Badge variant="destructive">Failed</Badge>;
  if (activity.loading) return <Badge variant="info">Loading…</Badge>;
  return <Badge variant="success">Live</Badge>;
}

function describe({ connected, name, activity: { data, error } }: Pulse) {
  if (error) return `Could not fetch ${name}. Choose another repository, or try again.`;
  if (!data) return `Loading ${name}…`;
  const at = new Date(data.fetchedAt).toLocaleString();
  if (!connected) return `${data.name} · a sample from ${at}`;
  const facts = [data.name, `branch ${data.branch}`, `${data.stars?.toLocaleString()} stars`, data.private && "private", `Updated ${at}`];
  return facts.filter(Boolean).join(" · ");
}
