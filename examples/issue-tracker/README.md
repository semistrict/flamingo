# Issue Tracker (Preact + HTM + Reactive LiveQuery)

A full-featured, keyboard-first issue tracker hosted directly in `flamingo:pages` with
**zero build step**, built on Preact + `htm` (`/npm/htm@3.1.1/preact/standalone/+esm`) and
`@flamingo/client`'s multiplexed `collection.live()` store.

## Features Exercised

- **6 multiplexed live queries on one WebSocket:** `teams`, `projects`, `cycles`, `labels`, `issues`, plus a dynamic per-issue nested subcollection `issues/{id}/comments` that mounts/unmounts as you open and switch issues.
- **Built-in optimistic mutations & `commitSeq` reconciliation:** Dragging cards across Kanban columns, cycling statuses/priorities, creating issues, and deleting issues all reflect at 0ms directly through `@flamingo/client` with zero app-level optimistic boilerplate and automatic rollback on failure.
- **Instant reload via shell IndexedDB cache + `afterSeq` delta resume:** `createSiteClient()` hydrates cached snapshots from the shell's scoped IndexedDB over the Cap'n Web `MessagePort` and catches up with delta events.
- **List & Kanban Board views:** grouped collapsible status lists and HTML5 drag-and-drop board columns.
- **Full issue detail drawer:** inline title & description editing, status/priority/assignee/project/cycle/estimate/label editors, and live comments.
- **Keyboard-first workflow:** `C` (new issue), `⌘K` / `Ctrl+K` (command palette), `/` (search), `B` (toggle list/board), `J`/`K` (select), `Enter` (open), `S` (cycle status), `P` (cycle priority), `Esc` (close).
- **Atomic issue numbering:** uses `op.inc(1)` on `teams/{teamId}.nextNumber` to mint `ENG-110`, `DES-104`, etc.
- **An agent-facing stored binding:** `env.TRACKER` hands agents' `code_execute` code teams, cycles and issues as live objects whose methods they call (see below).

## Project Layout

Aligned with the declarative Flamingo project format (`flamingo sync`):

- `flamingo.jsonc` — manifest with composite index, equality-indexed fields, FTS5 full-text fields, SPA fallback, and `pages/` directory.
- `flamingo.rules` — Security Rules for teams, projects, cycles, labels, issues, and owner-scoped comment edits/deletes, plus `allow invoke` letting members' agents use the `TRACKER` binding.
- `bindings/tracker.ts` — the `TRACKER` stored binding (`flamingo:bindings/TRACKER`), in TypeScript: `code_describe` shows agents the declarations extracted from it.
- `seed.jsonc` — sample teams, projects, cycles, labels, 12 issues, and nested comments.
- `pages/index.html`, `pages/styles.css`, `pages/hooks.js`, `pages/app.js` — multi-file hosted SPA.

## Deploy

```bash
flamingo sync examples/issue-tracker --create --seed
```

## Agents: `env.TRACKER`

People use the page; agents write code. `code_execute` runs a module whose `env.TRACKER` is a live
instance of [`bindings/tracker.ts`](bindings/tracker.ts). What its methods return are objects too
(`Team`, `Cycle`, `Issue`), so code calls methods on what it got, and calls chained without an
`await` in between travel together:

```js
export default async function (env) {
  const eng = env.TRACKER.team("ENG");
  const progress = await eng.cycle().progress();   // team → cycle → progress: one round trip

  // Pick up my most urgent issue, and say so on it.
  const [top] = await env.TRACKER.mine();
  await top.move("in_progress");
  await top.comment("On it: picked up by the standup agent");

  const filed = await eng.file("Document code mode for the tracker", { estimate: 2 });
  return { progress, picked: await top.identifier, filed: await filed.identifier };
}
```

A lead closing out a cycle is one line: `await env.TRACKER.team("ENG").cycle().carryOver()` moves
every open issue into the next cycle in one atomic batch.

The binding is server code the database's developers installed: its `this.env.DB` writes with no
Security Rules, and it decides for itself what each caller may do (here, closing an issue is for
its assignee or a lead, an owner or developer). `allow invoke` in `flamingo.rules` decides who may
use it. `code_describe({ databaseId, name: "TRACKER" })` shows agents the declarations Flamingo
extracts from `tracker.ts` (the classes, their methods' parameter and return types, and their doc
comments), so the source is the binding's only documentation.
`apps/cloudflare/test/example-issue-tracker.test.ts` runs this example against the real runtime.

