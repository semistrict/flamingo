import { Button, Page, Row, useAction, useLoad, useSite } from "flamingo/react";
import { listEvents } from "./calendar.js";
import { Events } from "./events.jsx";
import { Setup } from "./setup.jsx";
import { nextSevenDays, Week, weekName } from "./week.jsx";
import "./app.css";

export default function App() {
  const { site } = useSite();
  const calendar = site.apis.open("agenda");

  const { data, error, loading, reload } = useLoad("agenda", async () => {
    const api = (await site.apis.list()).find(({ id }) => id === "agenda");
    const approved = ["oauth2", "connection"].includes(api?.auth) && !api.needsGrant;
    if (!approved || !api.connected) return { approved };
    const week = nextSevenDays();
    return { approved, connected: true, week, firstPage: await listEvents(calendar, week) };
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
    <Page style={{ "--fl-page-max": "54rem" }}>
      <title>Week ahead · Google Calendar</title>
      <Row between>
        <div>
          <p className="eyebrow">Google Calendar</p>
          <h1>Week ahead</h1>
          <p>{weekName(week)}</p>
        </div>
        {connected && (
          <Row>
            <Button size="sm" disabled={loading} onClick={reload}>
              Refresh
            </Button>
            <Button variant="ghost" size="sm" disabled={disconnect.pending} onClick={() => disconnect.run()}>
              Disconnect here
            </Button>
          </Row>
        )}
      </Row>
      <Week {...week} />
      {checking && <p role="status">Checking calendar access…</p>}
      {connected && <Events key={week.start.getTime()} calendar={calendar} week={week} firstPage={data.firstPage} />}
      {!checking && !connected && <Setup approved={data?.approved} error={error} connect={connect} onCheck={reload} />}
      <footer>Read-only · Events stay in this tab. This page saves no calendar data.</footer>
    </Page>
  );
}
