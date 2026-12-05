# Agent Board template

Source of the featured `agent-board` template used by the [Build an Agent Task Board](../../apps/cloudflare/src/docs/build-an-agent-board.md) guide.

- `flamingo.rules` — the guide's Security Rules.
- `seed.json` — index settings plus sample channels, threads (one per state) and a reply.
- `site/index.html` — the live board UI served from `flamingo:pages` at route `/`.

To refresh the published template, load these into the template database (rules via `rules_apply` with the `unindexedFields` from `seed.json`, documents via `records_mutate`, and `site/index.html` as a `flamingo:pages` document with `route: "/"`).
