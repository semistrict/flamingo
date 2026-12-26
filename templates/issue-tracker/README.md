# Issue Tracker

A full-featured, keyboard-first issue tracker. Its page is a React app
with no `package.json` and no build to set up. `useLive()` from `flamingo/react` keeps everything on it up to date.

## Features Exercised

- **6 multiplexed live queries on one WebSocket:** `teams`, `projects`, `cycles`, `labels`, `issues`, plus a dynamic per-issue nested subcollection `issues/{id}/comments` that mounts/unmounts as you open and switch issues.
- **One binding for people and agents:** every write the page makes (editing, moving, assigning, filing, commenting, deleting) goes through the `TRACKER` binding from `useEnv()`, the same objects agents' code uses, so both follow the same rules; the live queries show each change as soon as it is written.
- **Instant reload via shell IndexedDB cache + `afterSeq` delta resume:** the page hydrates cached snapshots from the shell's scoped IndexedDB over the Cap'n Web `MessagePort` and catches up with delta events.
- **List & Kanban Board views:** grouped collapsible status lists and a board (`flamingo/sortable`) whose cards move by mouse, finger or keyboard.
- **Full issue detail drawer:** inline title & description editing, status/priority/assignee/project/cycle/estimate/label editors, and live comments in Markdown.
- **People as values:** an assignee is someone in the organization (`{ $user }`), chosen with `<UserPicker>` and shown with `<UserAvatar>`; comments carry a stamp of who wrote them, the agent and its person. The samples' made-up people have only names.
- **Links to an issue:** the open one is in the address, `/issues/ENG-101`, which is the page `pages/issues.$key.tsx`.
- **Keyboard-first workflow:** `C` (new issue), `⌘K` / `Ctrl+K` (command palette from `flamingo/command`), `/` (search), `B` (toggle list/board), `J`/`K` (select), `Enter` (open), `S` (cycle status), `P` (cycle priority), `Esc` (close).
- **Server-minted issue numbers:** `Team.file()` increments `teams/{teamId}.nextNumber` atomically to mint `ENG-110`, `DES-104`, etc.; no client picks a number.
- **A stored binding:** `env.TRACKER` hands the page and agents' `code_execute` code teams, cycles and issues as live objects whose methods they call (see below).

## Project Layout

- `flamingo.jsonc` — the name, a composite index, equality-indexed fields and full-text fields. The rest is found by its name.
- `flamingo.rules` — everyone reads everything and writes nothing directly. They (and their agents) use the `TRACKER` binding, the only way issues, comments and issue numbers change.
- `bindings/tracker.ts` — the `TRACKER` stored binding (`flamingo:bindings/TRACKER`), in TypeScript: `code_describe` shows agents the declarations extracted from it.
- `seed.jsonc` — sample teams, projects, cycles, labels, 12 issues, and nested comments.
- `pages/__root.tsx` — what is around both pages, the list (`index.tsx`) and the list with an issue open beside it (`issues.$key.tsx`).
- `components/tracker.tsx` — what is selected, open and filtered, the keyboard shortcuts, and the layout.
- `components/workspace.tsx` — the live queries and the `TRACKER` binding, which every other part gets with `useWorkspace()`.
- `components/sidebar.tsx`, `toolbar.tsx`, `issue-list.tsx`, `issue-board.tsx`, `issue-details.tsx`, `comments.tsx`, `new-issue.tsx`, `command-palette.tsx` — the other parts, one file each; `issue-marks.tsx` and `issue-fields.tsx` are what several of them show.
- `lib/issues.ts` — statuses, priorities, views, filters and sorting, without any markup.

## Make your own

```sh
npx @semistrict/flamingo init my-issue-tracker --template issue-tracker
cd my-issue-tracker
git add -A && git commit -m 'First version'
npx @semistrict/flamingo deploy --create --seed
```

The local emulator (`flamingo dev`) does not run stored bindings: it shows the seeded issues, and changing them takes a deployed site.

## People and agents: `env.TRACKER`

People use the page; agents write code; both go through [`bindings/tracker.ts`](bindings/tracker.ts).
The page gets it from `useEnv()` and writes only through it:

```js
const env = useEnv();   // in a component; the calls below in an event handler
await env.TRACKER.issue("ENG-103").edit({ priority: 1, labels: ["lbl_bug"] });
const filed = env.TRACKER.team("ENG").file("Fix login", { assignee: null });   // the binding mints ENG-110
await env.TRACKER.issue("ENG-103").comment("Looking into it");                // signed with who you are
```

`code_execute` runs a module whose `env.TRACKER` is a live instance of the same binding. What its methods return are objects too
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

The binding is server code the site's owners deployed: its `this.env.DB` writes with no
Security Rules, and it decides for itself what each caller may do: closing an issue is for its
assignee or a lead (an owner), deleting one (with its comments) for whoever filed it
or a lead, and only issue fields can be set. `flamingo.rules` gives members no direct writes, so
these rules hold for the page and agents alike; everyone who can open the site may use the binding, unless an `allow invoke` rule says who may. `code_describe({ siteId, name: "TRACKER" })` shows agents the declarations Flamingo
extracts from `tracker.ts` (the classes, their methods' parameter and return types, and their doc
comments), so the source is the binding's only documentation.

