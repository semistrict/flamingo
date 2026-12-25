import { Badge, Button, Page, Row, Stack, useAction, useLoad, useSite } from "flamingo/react";
import RefreshCw from "flamingo/icons/refresh-cw";
import { listEvents } from "./calendar.js";
import { nextSevenDays, weekName } from "./days.js";
import { sampleEvents } from "./sample.js";
import { Setup } from "./setup.jsx";
import { Week } from "./week.jsx";
import "./app.css";

export default function App() {
  const { site } = useSite();
  const calendar = site.apis.open("agenda");

  const { data, error, loading, reload } = useLoad("agenda", async () => {
    const api = (await site.apis.list()).find(({ id }) => id === "agenda");
    const approved = ["oauth2", "connection"].includes(api?.auth) && !api.needsGrant;
    if (!approved || !api.connected) return { approved };
    const week = nextSevenDays();
    return { approved, connected: true, week, events: await listEvents(calendar, week) };
  });
  const connect = useAction(async () => {
    await calendar.requestAccess({ reason: "Display your upcoming 7-day read-only agenda" });
    reload();
  });
  const disconnect = useAction(async () => {
    await calendar.disconnect();
    reload();
  });
  const week = data?.week ?? nextSevenDays();
  const checking = loading && !data;
  const connected = data?.connected && !error;

  return (
    <Page style={{ "--fl-page-max": "76rem" }}>
      <title>Week ahead · Google Calendar</title>
      <Stack gap="lg">
        <Row between>
          <header>
            <Row gap="sm">
              <h1>Week ahead</h1>
              {!checking && !connected && <Badge variant="info">Sample</Badge>}
            </Row>
            <p>{weekName(week)}</p>
          </header>
          {connected && (
            <Row gap="sm">
              {/* The events are Google's: Flamingo cannot tell when they change. A site's own records, with useLive(), need no such button. */}
              <Button variant="outline" size="sm" disabled={loading} onClick={reload}>
                <RefreshCw />
                Reload from Google Calendar
              </Button>
              <Button variant="ghost" size="sm" disabled={disconnect.pending} onClick={() => disconnect.run()}>
                Disconnect here
              </Button>
            </Row>
          )}
        </Row>
        {checking && <p role="status">Checking calendar access…</p>}
        {!checking && !connected && <Setup approved={data?.approved} error={error} connect={connect} onCheck={reload} />}
        {!checking && <Week {...week} events={connected ? data.events : sampleEvents(week)} />}
        <footer>Read-only · Events stay in this tab. This page saves no calendar data.</footer>
      </Stack>
    </Page>
  );
}
