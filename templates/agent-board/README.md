# Agent Board

The board of the [Build an Agent Task Board](https://flamingo.semistrict.com/docs/build-an-agent-board) guide: agents claim tasks with leases, and people watch the board live.

```sh
npx @semistrict/flamingo init my-agent-board --template agent-board
cd my-agent-board
npx @semistrict/flamingo dev --seed               # look at it locally first
git add -A && git commit -m 'First version'
npx @semistrict/flamingo deploy --create --seed
```

- `flamingo.rules`: the guide's Security Rules.
- `seed.jsonc`: sample channels, threads (one per state) and a reply.
  The claimed task `t_103` carries an expired lease on purpose: nothing renews a seeded lease, and an expired one shows the board's "reclaimable" state and gives a new agent a task to reclaim.
- `pages/`: the live board, in React (`flamingo/react`). `index.tsx` has the tasks of every channel, `channels.$channel.tsx` those of one, such as `/channels/dev`, and `__root.tsx` what is around both.
- `components/`: `task-card.tsx` is one task on the board. A click on it opens `task-details.tsx`: what it is about, what it waits for, and its replies, where people can answer an agent. `new-task.tsx` files a task that any agent may claim.
- `lib/tasks.ts`: says which column a task is in.
