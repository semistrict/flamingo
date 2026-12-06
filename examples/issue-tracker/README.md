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

## Project Layout

Aligned with the declarative Flamingo project format (`flamingo sync`):

- `flamingo.jsonc` — manifest with composite index, FTS5 full-text fields, unindexed large text fields, SPA fallback, and `pages/` directory.
- `flamingo.rules` — Security Rules for teams, projects, cycles, labels, issues, and owner-scoped comment edits/deletes.
- `seed.jsonc` — sample teams, projects, cycles, labels, 12 issues, and nested comments.
- `pages/index.html`, `pages/styles.css`, `pages/hooks.js`, `pages/app.js` — multi-file hosted SPA.

## Deploy

```bash
flamingo sync examples/issue-tracker --create --seed
```
