// The page reads and writes polls only through the POLLS binding: flamingo.rules locks the polls and
// ballots collections, so the binding is the only way in, for this page as for agents.
import { Badge, Empty, Page, Row, Stack, useEnv, useWatch } from "flamingo/react";
import { NewPoll } from "./new-poll.jsx";
import { Poll } from "./poll.jsx";
import "./app.css";

export default function App() {
  const { POLLS } = useEnv();
  const available = Boolean(POLLS);
  // Every poll as the viewer may see it: POLLS pushes the list now and after every change, whoever makes it.
  const { data: polls, error, loading } = useWatch(available && "polls", (push) => POLLS.watch(push));
  return (
    <Page style={{ "--fl-page-max": "680px" }}>
      <title>Polls</title>
      <Stack>
        <header>
          <Row gap="sm">
            <h1>Polls</h1>
            <Badge variant="primary">Live · POLLS binding</Badge>
          </Row>
          <p className="muted">
            One vote each, secret ballots. Everything here goes through the <code>POLLS</code> binding.
          </p>
        </header>
        {available ? <NewPoll /> : <Empty>The POLLS binding is not here. It runs on a deployed site, for members of its organization.</Empty>}
        {loading && <p className="muted">Connecting…</p>}
        {error && <Empty role="alert">Could not follow the polls: {error.message}</Empty>}
        {polls?.length === 0 && <Empty>No polls yet: ask the first question.</Empty>}
        {polls?.map((poll) => (
          <Poll key={poll.id} poll={poll} />
        ))}
      </Stack>
    </Page>
  );
}
