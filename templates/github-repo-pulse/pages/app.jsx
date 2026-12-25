import { Badge, Button, Card, Page, Row, Stack } from "flamingo/react";
import { Activity } from "./activity.jsx";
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
              {connected && <Badge variant="info">{name}</Badge>}
            </Row>
            <p className="muted">{describe(pulse)}</p>
          </div>
          <Row gap="sm">
            <RepositoryPicker key={name} pulse={pulse} />
            <Button variant={connected ? "secondary" : "primary"} size="sm" disabled={connect.pending} onClick={() => connect.run()}>
              {connected ? "GitHub Connected" : "Connect GitHub"}
            </Button>
          </Row>
        </Row>

        {!connected && (
          <Card
            title="Connect GitHub for Live Repository Pulse"
            description={
              <>
                Showing a Day-1 sample snapshot for <code>acme/edge-runtime</code> right now. Click <strong>Connect GitHub</strong> to sign
                in with GitHub OAuth — Flamingo adds your token server-side so browser pages never see credentials.
              </>
            }
            actions={<Badge variant="info">Direct API</Badge>}
          />
        )}
        {activity.error && (
          <div className="problem" role="alert">
            <strong>Live GitHub fetch failed for {name}</strong>
            <p>{activity.error.message}</p>
          </div>
        )}
        <Summary pulse={pulse} />
        <Activity activity={activity.data} waiting={activity.error ? "Nothing to show" : `Loading ${name}…`} />
      </Stack>
    </Page>
  );
}

function Status({ pulse: { connected, activity } }) {
  if (!connected) return <Badge variant="warning">Sample Snapshot</Badge>;
  if (activity.error) return <Badge variant="destructive">Fetch Failed</Badge>;
  if (activity.loading) return <Badge variant="info">Loading…</Badge>;
  return <Badge variant="success">Live</Badge>;
}

function describe({ connected, name, activity: { data, error } }) {
  if (error) return `Could not fetch ${name}. Enter another owner/repo or click Load repo to retry.`;
  if (!data) return `Fetching live PRs, issues, and releases for ${name}…`;
  const at = new Date(data.fetchedAt).toLocaleString();
  if (!connected) return `${data.name} · Sample snapshot (${at})`;
  const facts = [data.name, `branch ${data.branch}`, `${data.stars.toLocaleString()} stars`, data.private && "private", `Updated ${at}`];
  return facts.filter(Boolean).join(" · ");
}
