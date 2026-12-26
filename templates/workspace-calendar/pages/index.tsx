import { Alert, AlertAction, Badge, Button, ConnectApi, Page, PageAction, PageDescription, PageHeader, PageTitle, Stack, useApi, useLoad } from "flamingo/react";
import { createFileRoute } from "flamingo/router";
import RefreshCw from "flamingo/icons/refresh-cw";
import { listEvents } from "@/lib/calendar";
import { nextSevenDays, weekName } from "@/lib/days";
import { sampleEvents } from "@/lib/sample";
import { Week } from "@/components/week";

export const Route = createFileRoute("/")({ component: Agenda });

function Agenda() {
  const calendar = useApi("agenda", { reason: "Display your upcoming 7-day read-only agenda" });
  const agenda = useLoad(calendar.ready && "agenda", async () => {
    const week = nextSevenDays();
    return { week, events: await listEvents(calendar, week) };
  });
  const checking = (calendar.loading && !calendar.status) || (calendar.ready && agenda.loading && !agenda.data);
  const own = calendar.ready && !agenda.error ? agenda.data : undefined;
  const week = own?.week ?? nextSevenDays();

  return (
    <Page className="max-w-300">
      <Stack gap="lg">
        <title>Week ahead · Google Calendar</title>
        <PageHeader>
          <PageTitle>Week ahead {!checking && !own && <Badge variant="info">Sample</Badge>}</PageTitle>
          <PageDescription>{weekName(week)}</PageDescription>
          {own && (
            <PageAction>
              {/* The events are Google's: Flamingo cannot tell when they change. A site's own records, with useLive(), need no such button. */}
              <Button variant="outline" size="sm" disabled={agenda.loading} onClick={agenda.reload}>
                <RefreshCw />
                Reload from Google Calendar
              </Button>
              <Button variant="ghost" size="sm" disabled={calendar.disconnect.pending} onClick={() => calendar.disconnect.run()}>
                Disconnect here
              </Button>
            </PageAction>
          )}
        </PageHeader>
        {checking && <p role="status">Checking calendar access…</p>}
        <ConnectApi api={calendar} name="Google Calendar" title="Connect your calendar">
          These events are made up. With read-only access to your Google Calendar, your own take their place.
        </ConnectApi>
        {agenda.error && (
          <Alert variant="destructive">
            {agenda.error.message}
            <AlertAction>
              <Button variant="outline" size="sm" disabled={agenda.loading} onClick={agenda.reload}>
                Try again
              </Button>
              <Button size="sm" disabled={calendar.connect.pending} onClick={() => calendar.connect.run()}>
                Reconnect
              </Button>
            </AlertAction>
          </Alert>
        )}
        {!checking && <Week start={week.start} events={own ? own.events : sampleEvents(week)} />}
        <footer className="text-xs text-muted-foreground">Read-only · Events stay in this tab. This page saves no calendar data.</footer>
      </Stack>
    </Page>
  );
}
