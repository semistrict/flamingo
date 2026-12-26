import { Button, Card, CardContent, CardHeader, CardTitle, Row, Stack, useAction, User } from "flamingo/react";
import { Link } from "flamingo/router";
import CircleCheck from "flamingo/icons/circle-check";
import Clock from "flamingo/icons/clock";
import Lock from "flamingo/icons/lock";
import Vote from "flamingo/icons/vote";
import type { PollSummary } from "@/bindings/polls";
import { usePollsBinding } from "@/lib/polls";

const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function Poll({ poll }: { poll: PollSummary }) {
  const POLLS = usePollsBinding();
  // What changed comes back through usePolls(), for this viewer as for everyone else. A call on a
  // result that was not awaited goes along with the first: both take one round trip.
  const vote = useAction((choice: string) => POLLS.poll(poll.id).vote(choice));
  const close = useAction(() => POLLS.poll(poll.id).close());

  const most = Math.max(...poll.counts);

  return (
    // Its name is the same on both pages: between them, the card moves from the one place to the other.
    <Card role="article" aria-label={poll.question} className={poll.open ? "" : "opacity-80"} style={{ viewTransitionName: `poll-${poll.id}` }}>
      <CardHeader>
        <CardTitle>
          <Link to="/polls/$id" params={{ id: poll.id }}>
            {poll.question}
          </Link>
        </CardTitle>
      </CardHeader>
      <CardContent>
        <Stack gap="sm">
          {poll.choices.map((choice, index) => (
            <Choice
              key={choice}
              choice={choice}
              votes={poll.counts[index] ?? 0}
              total={poll.ballots}
              chosen={poll.mine === choice}
              disabled={!poll.open}
              leads={!poll.open && poll.counts[index] === most && most > 0}
              onVote={() => vote.run(choice)}
            />
          ))}
          <Row between>
            <Row className="text-muted-foreground">
              <span>
                <Vote /> {poll.ballots} {poll.ballots === 1 ? "vote" : "votes"}
              </span>
              <User of={poll.openedBy} title="Opened it" />
              {!poll.open && (
                <span>
                  <Lock /> closed
                </span>
              )}
              {poll.open && poll.closesAt && (
                <span>
                  <Clock /> closes {day.format(new Date(poll.closesAt))}
                </span>
              )}
            </Row>
            {poll.open && poll.canClose && (
              <Button variant="ghost" size="sm" disabled={close.pending} onClick={() => close.run()}>
                Close poll
              </Button>
            )}
          </Row>
        </Stack>
      </CardContent>
    </Card>
  );
}

interface ChoiceProps {
  choice: string;
  votes: number;
  total: number;
  chosen: boolean;
  leads: boolean;
  disabled: boolean;
  onVote: () => void;
}

/** A choice, filled as far as its share of the votes. */
function Choice({ choice, votes, total, chosen, leads, disabled, onVote }: ChoiceProps) {
  const share = total ? Math.round((votes / total) * 100) : 0;
  return (
    <button
      type="button"
      aria-pressed={chosen}
      disabled={disabled}
      onClick={onVote}
      className="group relative flex w-full items-center justify-between gap-3 overflow-hidden rounded-md border bg-background px-3 py-2 text-left transition-colors enabled:cursor-pointer enabled:hover:border-primary aria-pressed:border-primary"
    >
      <span
        aria-hidden
        style={{ width: `${share}%` }}
        className="absolute inset-y-0 left-0 bg-muted transition-[width] duration-500 ease-soft group-aria-pressed:bg-primary/20"
      />
      <span className={`relative flex items-center gap-1.5 ${leads ? "font-semibold" : ""}`}>
        {choice} {chosen && <CircleCheck aria-label="Your vote" className="animate-pop text-primary" />}
      </span>
      <span className="relative text-xs text-muted-foreground tabular-nums">
        {votes} · {share}%
      </span>
    </button>
  );
}
