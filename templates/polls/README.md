# Polls (a stored binding as the only way in)

Polls with one vote each and secret ballots, where **Security Rules lock the data shut** and a
stored binding is the only way to it, for the page and for agents alike.

- **Locked collections:** `flamingo.rules` says `allow read, write: if false` for `polls` and
  `ballots`. No page, app or agent reads or writes them directly, not even through its own
  `env.DB`.
- **One binding for everyone:** `bindings/polls.ts` is the `POLLS` stored binding. It is server
  code that Security Rules never judge, so it enforces the poll's rules itself, from
  `env.CALLER`: one ballot per person (voting again changes your vote), totals for everyone,
  individual ballots for no one, and closing for whoever opened the poll (or an owner).
- **The page uses it as objects:** its components take `POLLS` from `useEnv()` and call
  `POLLS.open(question, choices, closesAt)`, `POLLS.poll(id).vote(choice)` and `POLLS.poll(id).close()`.
  Calls on a result it has not awaited are pipelined, so `poll(id).vote(choice)` is one round trip.
- **Pushed, never polled:** `useWatch()` in `lib/polls.ts` hands `POLLS.watch(…)` a function, and
  POLLS calls it with the viewer's poll list now and after every change, whoever makes it (another
  member's vote in their page, an agent's in `code_execute`, a poll opened or closed). The binding
  follows `polls` and the viewer's ballots with `this.env.DB.watch`, a live query that Security
  Rules don't judge, and pushes only what the viewer may see: totals, never ballots.
- **Totals that always match:** a vote writes the ballot and the poll's `counts` in one atomic
  batch, guarded by the poll's version (`ifVersion`), retrying when two votes land at once.
  Results never need to scan ballots.

## Files

- `flamingo.jsonc`: the project's name, and an index on ballots' `voter` and `poll`. Pages, binding, rules and seed are found by their names.
- `flamingo.rules`: polls and ballots shut, so that the `POLLS` binding, which everyone who can open the site may use, is the only way in
  for members.
- `bindings/polls.ts`: the `POLLS` binding, in TypeScript. `code_describe` shows agents the
  declarations extracted from it.
- `pages/index.tsx`: every poll, at `/`. `pages/polls.$id.tsx`: one poll, at an address such as `/polls/offsite` to send to whoever should vote.
- `components/`: `poll.tsx` shows a poll on both pages, and `new-poll.tsx` opens one.
- `seed.jsonc`: two polls with no votes yet. The seed is written by whoever deploys (an owner, whom rules never stop), so it can fill the locked collections.

## Run it

```bash
npx @semistrict/flamingo init my-polls --template polls
cd my-polls
git add -A && git commit -m 'First version'
npx @semistrict/flamingo deploy --create --seed
```

The local emulator (`flamingo dev`) does not run stored bindings, so it takes a deployed site to try this one.

Open the site as a member, ask a question, and vote. Try reading `polls` or `ballots`
any other way: `records_query`, `db.query()`, or the page's own `env.DB.get("polls/offsite")` are
all refused with `RULE_DENIED`.

## Agents: `env.POLLS`

Agents use the same binding from `code_execute`, as the same objects:

```ts
export default async function (env) {
  const poll = await env.POLLS.open("Ship on Friday?", ["Yes", "No"]);
  await poll.vote("Yes");
  return env.POLLS.poll("offsite").results();   // { results: [{ choice, votes }], ballots, open }
}
```

`code_describe({ siteId, name: "POLLS" })` shows the declarations Flamingo extracts from
`polls.ts`: the `Polls` class, the `Poll` objects it returns, and their doc comments.
