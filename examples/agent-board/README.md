# Agent Board template

Source of the featured `agent-board` template used by the [Build an Agent Task Board](../../apps/cloudflare/src/docs/build-an-agent-board.md) guide.

- `flamingo.rules` — the guide's Security Rules.
- `seed.json` — index settings plus sample channels, threads (one per state) and a reply. The claimed task `t_103` deliberately carries an expired lease: nothing renews a seeded lease, so any date would go stale within minutes, and an expired one shows the board's "reclaimable" state and gives a new agent a task to reclaim.
- `site/index.html` — the live board UI served from `flamingo:pages` at route `/`.

To refresh the published template, load these into the template database (rules via `rules_manage({ action: "apply" })` with the `indexes` from `seed.json`, documents via `records_mutate`, and `site/index.html` as a `flamingo:pages` document with `route: "/"`).
