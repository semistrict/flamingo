import { Button, Card, CardContent, CardHeader, CardTitle, Row, Stack, useAction, useEnv } from "flamingo/react";
import CircleCheck from "flamingo/icons/circle-check";
import Clock from "flamingo/icons/clock";
import Lock from "flamingo/icons/lock";
import User from "flamingo/icons/user";
import Vote from "flamingo/icons/vote";

const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function Poll({ poll }) {
  const { POLLS } = useEnv();
  // What changed comes back through useWatch() in app.jsx, for this viewer as for everyone else. A call on a
  // result that was not awaited goes along with the first: both take one round trip.
  const vote = useAction((choice) => POLLS.poll(poll.id).vote(choice));
  const close = useAction(() => POLLS.poll(poll.id).close());

  const most = Math.max(...poll.counts);

  return (
    <article className={poll.open ? undefined : "closed"}>
      <Card>
        <CardHeader>
          <CardTitle>{poll.question}</CardTitle>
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
              <Row className="muted">
                <span>
                  <Vote /> {poll.ballots} {poll.ballots === 1 ? "vote" : "votes"}
                </span>
                <span>
                  <User /> opened by {poll.openedBy}
                </span>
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
    </article>
  );
}

function Choice({ choice, votes, total, chosen, leads, disabled, onVote }) {
  const share = total ? Math.round((votes / total) * 100) : 0;
  return (
    <button type="button" className="choice" aria-pressed={chosen} disabled={disabled} onClick={onVote} style={{ "--share": `${share}%` }}>
      <span className={leads ? "winner" : undefined}>
        {choice} {chosen && <CircleCheck aria-label="Your vote" />}
      </span>
      <span className="count">
        {votes} · {share}%
      </span>
    </button>
  );
}
