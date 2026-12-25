import { Badge, Button, Card, CardAction, CardDescription, CardHeader, CardTitle, Page, Row, Stack } from "flamingo/react";
import RefreshCw from "flamingo/icons/refresh-cw";
import { Activity } from "./activity.jsx";
import { Charts } from "./charts.jsx";
import { RepositoryPicker } from "./repository-picker.jsx";
import { Summary } from "./summary.jsx";
import { usePulse } from "./use-pulse.js";
import "./app.css";

export default function App() {
  const pulse = usePulse();
  const { connected, connect, name, activity } = pulse;

  return (
    <Page>
      <title>GitHub Repo Pulse</title>
      <Stack gap="lg">
        <Row between>
          <div>
            <Row gap="sm">
              <h1>GitHub Repo Pulse</h1>
              <Status pulse={pulse} />
            </Row>
            <p className="muted">{describe(pulse)}</p>
          </div>
          <Row gap="sm">
            {connected && <RepositoryPicker pulse={pulse} />}
            {/* The activity is GitHub's: Flamingo cannot tell when it changes. A site's own records, with useLive(), need no such button. */}
            {connected && (
              <Button variant="outline" disabled={activity.loading} onClick={activity.reload}>
                <RefreshCw />
                Reload from GitHub
              </Button>
            )}
          </Row>
        </Row>

        {!connected && (
          <Card>
            <CardHeader>
              <CardTitle>See your own repositories</CardTitle>
              <CardDescription>This repository is made up. Sign in to GitHub to look at any that you can read. Flamingo keeps your token: this page never sees it.</CardDescription>
              <CardAction>
                <Button disabled={connect.pending} onClick={() => connect.run()}>
                  Connect GitHub
                </Button>
              </CardAction>
            </CardHeader>
          </Card>
        )}
        {activity.error && (
          <div className="problem" role="alert">
            <strong>GitHub did not answer for {name}</strong>
            <p>{activity.error.message}</p>
          </div>
        )}
        <Summary pulse={pulse} />
        <Charts weeks={pulse.weeks} issues={activity.error ? [] : activity.data?.issues} />
        <Activity activity={activity.data} failed={Boolean(activity.error)} />
      </Stack>
    </Page>
  );
}

function Status({ pulse: { connected, activity } }) {
  if (!connected) return <Badge variant="warning">Sample</Badge>;
  if (activity.error) return <Badge variant="destructive">Failed</Badge>;
  if (activity.loading) return <Badge variant="info">Loading…</Badge>;
  return <Badge variant="success">Live</Badge>;
}

function describe({ connected, name, activity: { data, error } }) {
  if (error) return `Could not fetch ${name}. Choose another repository, or try again.`;
  if (!data) return `Loading ${name}…`;
  const at = new Date(data.fetchedAt).toLocaleString();
  if (!connected) return `${data.name} · a sample from ${at}`;
  const facts = [data.name, `branch ${data.branch}`, `${data.stars.toLocaleString()} stars`, data.private && "private", `Updated ${at}`];
  return facts.filter(Boolean).join(" · ");
}
