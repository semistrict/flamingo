import { Alert, Empty, LiveStatus, Page, PageDescription, PageHeader, PageTitle, Skeleton, Stack } from "flamingo/react";
import { createFileRoute } from "flamingo/router";
import { NewPoll } from "@/components/new-poll";
import { Poll } from "@/components/poll";
import { usePolls } from "@/lib/polls";

export const Route = createFileRoute("/")({ component: AllPolls });

/** Every poll, and a new one. */
function AllPolls() {
  const watched = usePolls();
  const { data: polls, error, loading } = watched;
  return (
    <Page className="max-w-170">
      <Stack>
        <title>Polls</title>
        <PageHeader>
          <PageTitle>
            Polls <LiveStatus of={watched} />
          </PageTitle>
          <PageDescription>
            One vote each, secret ballots. Everything here goes through the <code>POLLS</code> binding.
          </PageDescription>
        </PageHeader>
        <NewPoll />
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
