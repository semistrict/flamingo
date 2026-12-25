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
- `pages/`: the live board, in React (`flamingo/react`). `app.jsx` is the page, `task-card.jsx` one task on it, and `tasks.js` says which column a task is in.
  A click on a task opens `task-details.jsx`: what it is about, what it waits for, and its replies, where people can answer an agent. `new-task.jsx` files a task that any agent may claim.
