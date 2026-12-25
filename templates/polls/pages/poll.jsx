import { Button, Card, Row, Stack, useAction, useEnv } from "flamingo/react";

export function Poll({ poll }) {
  const { POLLS } = useEnv();
  // What changed comes back through useWatch() in app.jsx, for this viewer as for everyone else. A call on a
  // result that was not awaited goes along with the first: both take one round trip.
  const vote = useAction((choice) => POLLS.poll(poll.id).vote(choice));
  const close = useAction(() => POLLS.poll(poll.id).close());

  const status = !poll.open ? "closed" : poll.closesAt ? `closes ${new Date(poll.closesAt).toLocaleString()}` : "open";
  const facts = [`${poll.ballots} ${poll.ballots === 1 ? "vote" : "votes"}`, `opened by ${poll.openedBy}`, status];
  if (poll.mine) facts.push(`you voted ${poll.mine}`);

  return (
    <article className={poll.open ? undefined : "closed"}>
      <Card title={poll.question}>
        <Stack gap="sm">
          {poll.choices.map((choice, index) => (
            <Choice
              key={choice}
              choice={choice}
              votes={poll.counts[index] ?? 0}
              total={poll.ballots}
              chosen={poll.mine === choice}
              disabled={!poll.open}
              onVote={() => vote.run(choice)}
            />
          ))}
          <Row between>
            <span className="muted">{facts.join(" · ")}</span>
            {poll.open && poll.canClose && (
              <Button variant="ghost" size="sm" disabled={close.pending} onClick={() => close.run()}>
                Close poll
              </Button>
            )}
          </Row>
        </Stack>
      </Card>
    </article>
  );
}

function Choice({ choice, votes, total, chosen, disabled, onVote }) {
  const share = total ? Math.round((votes / total) * 100) : 0;
  return (
    <button type="button" className="choice" aria-pressed={chosen} disabled={disabled} onClick={onVote} style={{ "--share": `${share}%` }}>
      <span>{choice}</span>
      <span className="count">
        {votes} · {share}%
      </span>
    </button>
  );
}
