import { Alert, Button, Empty, Page, Skeleton, Stack } from "flamingo/react";
import ArrowLeft from "flamingo/icons/arrow-left";
import { createFileRoute, Link } from "flamingo/router";
import { Poll } from "@/components/poll";
import { usePolls } from "@/lib/polls";

export const Route = createFileRoute("/polls/$id")({ component: OnePoll });

/** One poll, at an address to send to those who should vote. */
function OnePoll() {
  const { id } = Route.useParams();
  const { data: polls, error, loading } = usePolls();
  const poll = polls?.find((poll) => poll.id === id);
  return (
    <Page className="max-w-170">
      <Stack>
        <title>{poll?.question ?? "Poll"}</title>
        <Button variant="ghost" size="sm" className="self-start" render={<Link to="/" />}>
          <ArrowLeft /> All polls
        </Button>
        {loading && <Skeleton height={160} />}
        {error && <Alert variant="destructive">Could not follow the poll: {error.message}</Alert>}
        {polls && !poll && <Empty>There is no such poll.</Empty>}
        {poll && <Poll poll={poll} />}
      </Stack>
    </Page>
  );
}
