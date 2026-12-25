// The page reads and writes polls only through the POLLS binding: flamingo.rules locks the polls and
// ballots collections, so the binding is the only way in, for this page as for agents.
import { Alert, Empty, LiveStatus, Page, PageDescription, PageHeader, PageTitle, Skeleton, Stack, useEnv, useWatch } from "flamingo/react";
import { NewPoll } from "./new-poll.jsx";
import { Poll } from "./poll.jsx";
import "./app.css";

export default function App() {
  const { POLLS } = useEnv();
  const available = Boolean(POLLS);
  // Every poll as the viewer may see it: POLLS pushes the list now and after every change, whoever makes it.
  const watched = useWatch(available && "polls", (push) => POLLS.watch(push));
  const { data: polls, error, loading } = watched;
  return (
    <Page style={{ "--fl-page-max": "680px" }}>
      <title>Polls</title>
      <Stack>
        <PageHeader>
          <PageTitle>
            Polls {available && <LiveStatus of={watched} />}
          </PageTitle>
          <PageDescription>
            One vote each, secret ballots. Everything here goes through the <code>POLLS</code> binding.
          </PageDescription>
        </PageHeader>
        {available ? <NewPoll /> : <Empty>The POLLS binding is not here. It runs on a deployed site, for members of its organization.</Empty>}
        {loading && <Skeleton height={160} />}
        {error && <Alert variant="destructive">Could not follow the polls: {error.message}</Alert>}
        {polls?.length === 0 && <Empty>No polls yet: ask the first question.</Empty>}
        {polls?.map((poll) => (
          <Poll key={poll.id} poll={poll} />
        ))}
      </Stack>
    </Page>
  );
}
