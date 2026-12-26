# flamingo/react

Hooks for a Flamingo site's live data, and components in its organization's theme. Beside it are packages that
a page loads only when its code imports them: [charts](#charts), [icons](#icons), a [data table](#data-table-and-csv),
[CSV](#data-table-and-csv), and a [command palette, combobox and calendar](#command-palette-combobox-and-calendar).
A site can also be [a document](#documents-in-mdx).

```tsx
import { Button, Card, CardAction, CardHeader, CardTitle, Empty, Page, Skeleton, Stack, useAction, useLive, useSite } from "flamingo/react";

interface Task {
  title: string;
  done: boolean;
}

export default function App() {
  const { db } = useSite();
  const { records, loading } = useLive<Task>("tasks", { where: { done: { $eq: false } }, limit: 100 });
  const finish = useAction((id: string) => db.collection("tasks").update(id, { done: true }), { success: "Done" });

  return (
    <Page>
      <title>Tasks</title>
      <Stack>
        <h1>Tasks</h1>
        {loading && <Skeleton height={120} />}
        {!loading && records.length === 0 && <Empty>Nothing to do</Empty>}
        {records.map((task) => (
          <Card key={task.id}>
            <CardHeader>
              <CardTitle>{task.data.title}</CardTitle>
              <CardAction>
                <Button size="sm" onClick={() => finish.run(task.id)}>Finish</Button>
              </CardAction>
            </CardHeader>
          </Card>
        ))}
      </Stack>
    </Page>
  );
}
```

A site served by Flamingo has no build to set up and nothing to install: `flamingo/react` and React are there, the
CLI builds the site when it is deployed, and mounted by itself. The rest of this page is what they offer; every prop is described in the types.

## Hooks

| Hook | Gives |
| --- | --- |
| `useSite()` | `db`, the site's database, and `site`: `site.navigate("/tasks/42")`, `site.download(text, "tasks.csv")`, `site.viewer` |
| `useViewer()` | who is looking at the page |
| `useLocation()` | the address within the site, rendering again when it changes. Plain `<a href="/tasks/42">` links move within the app. For several pages, use `flamingo/router` |
| `useLive(collection, options)` | the records of a collection, kept up to date. `null` waits until there is a collection. Options may be written inline: only a change in what they say asks again |
| `useLiveAll(queries)` | several live queries as one; the list may change |
| `usePeople()` | everyone in the organization who has signed in: `people` (`{ id, name }`), `loading`, `error`, `reload()`. Asked for once, however many components use it |
| `useApi(id, { reason })` | one of the outside APIs, whether the viewer can use it (`ready`, `needsApproval`), its `fetch()`, and the actions `connect` and `disconnect` |
| `usePresence(room, options)` | who else is here now, and what they share |
| `useEnv()` | the site's bindings (`bindings/*.ts`), whose methods you call. After a lost connection the component renders with a new `env` |
| `useWatch(key, (push) => env.POLLS.watch(push))` | what a binding pushes to a callback: `data`, `error` and `loading`. It follows again after a lost connection, and is closed with the component |
| `useLoad(key, (signal) => load())` | something asked for once, such as from an outside API: `data`, `error`, `loading` and `reload()`. Another `key` asks again |
| `useAction(run, { success, errorToast })` | `run()`, `pending` and `error` for a write. `success` is the toast after it, or a function of the result that gives one. A failure is a toast too, unless `errorToast` is false because the page shows `error` in place |
| `useShortcuts({ c: create, "mod+k": search })` | keys that work anywhere on the page, except where they mean something else, as while typing |
| `useMedia("(max-width: 640px)")` | whether a media query holds now |
| `useNow()` | the time, again every half minute |

## Components

Their parts, names and props are those of [shadcn/ui](https://ui.shadcn.com/docs/components)'s Base UI components:
`<Card><CardHeader><CardTitle>…`, `<DialogTrigger render={<Button />}>`, `onValueChange`. A prop that is another
library's, or one of an earlier version, is reported in the console with what to write.

- **People:** `User`, `UserAvatar`, `WhoIsHere`, `Comment`, `CommentForm`, `Avatar`, and `UserPicker` of `flamingo/combobox`
- **Layout:** `Page`, `PageHeader`, `Sidebar`, `Stack`, `Row`, `Card`, `Table`, `Tabs`, `Separator`
- **Controls:** `Button`, `Field`, `Label`, `Input`, `Textarea`, `Select`, `Switch`, `Checkbox`
- **Popups:** `Dialog`, `Sheet` (a panel at the side), `DropdownMenu`, `Popover`, `Tooltip`, and the functions `toast()`, with [Sonner](https://sonner.emilkowal.ski)'s options, and `confirm()`
- **Display:** `Alert`, `LiveStatus`, `ConnectApi`, `Badge`, `Stat`, `Empty`, `Skeleton`, `Kbd`, `RelativeTime`
- **Text:** `Markdown` (with the HTML that READMEs use, and safe for what others wrote), `Code`, `Diagram` (Mermaid). Each loads what it needs when it is first shown.

All of them work with a finger as well as with a mouse. On a phone, dialogs and sheets come from the bottom edge and can be
swiped away, and controls are as large as a phone's own.

Their looks are the `fl-` classes of `/__flamingo/ui.css`, which `className` and `style` add to.

### People

```tsx
import { UserPicker } from "flamingo/combobox";
import { Comment, CommentForm, User, WhoIsHere } from "flamingo/react";

<UserPicker aria-label="Assignee" value={task.data.assignee} onValueChange={(assignee) => save({ assignee })} />
<User of={task.data.assignee} none="Unassigned" />
<WhoIsHere room={`tasks/${task.id}`} />

{comments.records.map(({ id, data, createdAt }) => <Comment key={id} by={data.author} at={createdAt}>{data.body}</Comment>)}
<CommentForm onSend={(body) => add({ body, author: { $user: "caller" } })} />
```

A person in a record is `{ $user: id }`, to which the server adds the name. `User` and `Comment` also take an
`$actor`, a user ID such as `record.ownerId`, or only a name. Of a mere ID they ask for the name, once for the whole page.

## Charts

```tsx
import { Chart, Sparkline } from "flamingo/charts";

<Chart type="line" data={visits} x="day" y={["web", "app"]} labels={{ web: "Website", app: "App" }} aria-label="Visits by day" />
<Chart data={orders} x="month" y="total" series="team" stacked format={{ style: "currency", currency: "EUR" }} aria-label="Orders by team" />
<Chart type="donut" data={browsers} x="name" y="visits" aria-label="Browsers" />
<Sparkline values={lastWeek} />
```

`Chart` draws `bar`, `line`, `area` and `donut`, with a legend, tooltips, keyboard control, and a table for screen readers.
Times are recognized (`Date`, or ISO text), and `data` that is `undefined` shows as loading. For any other chart, such as a
scatter plot, a histogram or a heatmap, give `Plot` a `definition` made of the marks and scales of
[TanStack Charts](https://tanstack.com/charts), which `flamingo/charts` exports: `defineChart`, `dot`, `binX`, `scaleLinear` and so on.

## Icons

```tsx
import Rocket from "flamingo/icons/rocket";

<Button><Rocket /> Launch</Button>
```

There is one for each name on [lucide.dev/icons](https://lucide.dev/icons). `size` is by default a little more than the
text around it, and the color is the text's. An icon without words needs an `aria-label`, on it or on its button.

## Data table and CSV

```tsx
import { DataTable } from "flamingo/table";

<DataTable
  aria-label="Orders"
  data={orders.loading ? undefined : orders.records}
  columns={[
    { accessorKey: "data.customer", header: "Customer" },
    { accessorKey: "data.state", header: "State", filter: true, cell: ({ getValue }) => <Badge>{getValue()}</Badge> },
    { accessorKey: "data.total", header: "Total", format: { style: "currency", currency: "EUR" } },
  ]}
  search="Search orders"
  defaultSort={{ id: "data.total", desc: true }}
  onRowClick={(order) => site.navigate(`/orders/${order.id}`)}
  actions={(chosen, clear) => <Button onClick={() => archive.run(chosen).then(clear)}>Archive</Button>}
  exportAs="orders.csv"
/>
```

A click on a heading sorts, `search` goes through all columns, `filter` adds a choice of a column's values, `actions` makes
rows selectable, and `exportAs` saves what was found as CSV. It shows `pageSize` rows (50) at a time. Columns are described as
for TanStack Table. For a few rows that need none of this, use `Table`.

`flamingo/csv` reads and writes files: `parseCsv(await file.text())` gives an object for each line, with texts for values,
and `toCsv(rows, columns)` a text for `site.download()`.

## Command palette, combobox and calendar

```tsx
import { Calendar, DatePicker } from "flamingo/calendar";
import { Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList } from "flamingo/combobox";
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "flamingo/command";

<CommandDialog open={open} onOpenChange={setOpen}>
  <CommandInput placeholder="Type a command or search…" />
  <CommandList>
    <CommandEmpty>Nothing found</CommandEmpty>
    <CommandGroup heading="Tasks">
      <CommandItem onSelect={create}>New task</CommandItem>
    </CommandGroup>
  </CommandList>
</CommandDialog>

<Combobox items={cities} value={city} onValueChange={setCity}>
  <ComboboxInput placeholder="Search cities" />
  <ComboboxContent>
    <ComboboxEmpty>No such city</ComboboxEmpty>
    <ComboboxList>{(city) => <ComboboxItem key={city} value={city}>{city}</ComboboxItem>}</ComboboxList>
  </ComboboxContent>
</Combobox>

<Field><FieldLabel>Due</FieldLabel><DatePicker value={task.due} onChange={(due) => save(due)} /></Field>
<Calendar mode="range" selected={range} onSelect={setRange} />
```

`DatePicker` takes and gives a text such as `2026-03-05`, or null, and is the device's own where there are fingers.
`Calendar` has `Date` objects, one, several (`mode="multiple"`) or a range.

## Text editor

```tsx
import { Editor } from "flamingo/editor";

<Field>
  <FieldLabel>Notes</FieldLabel>
  <Editor value={notes} onChange={setNotes} placeholder="What happened?" />
</Field>
```

`Editor` is for text with headings, lists, tasks, tables, quotes, links and code, written as it will look. `value` and what `onChange` is called with are
Markdown: store that, and show it with `Markdown`. Typed Markdown (`## `, `- `, `**bold**`) turns into what it means, and so does pasted
Markdown. With `name` it is part of a form.

Text with something that it cannot edit without losing it, such as HTML, opens as Markdown source instead, and
the Markdown button changes between the two. It is built on [Tiptap](https://tiptap.dev), which is only in pages that import this. A plain `Textarea` is enough for text without formatting.

## Router

`flamingo/router` is [TanStack Router](https://tanstack.com/router), for apps with several pages. `createRouter({ routeTree })`
follows the site's address, which belongs to the shell around the site's frame (`src/router/site-history.ts`), so
leave out `history`. Routes come from the names of files (`createFileRoute`; the build makes the tree, with `src/vite/file-routes.ts`) or
are written in code (`createRoute`). What it exports is chosen in `src/router/index.ts`: nothing of servers. How to use it in a site is in
[react.md](../../apps/cloudflare/src/docs/react.md#pages).

## Board and sortable list

```tsx
import { Board, rankBetween, SortableList } from "flamingo/sortable";

<Board
  aria-label="Tasks"
  columns={[{ id: "todo", title: "To do" }, { id: "done", title: "Done" }]}
  items={tasks.records}
  columnOf={(task) => task.data.state}
  onMove={(task, { column, previous, next }) =>
    db.collection("tasks").update(task.id, { state: column, rank: rankBetween(previous?.data.rank, next?.data.rank) })
  }
>
  {(task) => task.data.title}
</Board>

<SortableList aria-label="Steps" items={steps.records} onMove={(step, { previous, next }) => …}>
  {(step) => step.data.title}
</SortableList>
```

Items are dragged by mouse, by finger, or by keyboard with the handle that each has. While one is moved, the others may
change under it: only the place of the moved one is kept, until what `onMove` returns is done. If that fails, a toast says
why and the item goes back.

`rankBetween` gives a text that sorts between two others, so that a move writes one record and never all that come
after it. It is built on [dnd kit](https://dndkit.com) and [fractional-indexing](https://github.com/rocicorp/fractional-indexing).

## 3D

```tsx
import { Html, Model, Scene, useThemeColor } from "flamingo/3d";
import chair from "./chair.glb";

<Scene aria-label="Our chair, which can be turned">
  <Model src={chair} />
</Scene>

<Scene aria-label="The building, floor by floor" shadows>
  {floors.map((floor, level) => (
    <mesh key={floor.id} position={[0, level * 0.7, 0]} onClick={() => setChosen(floor)}>
      <boxGeometry args={[2, 0.6, 1.6]} />
      <meshStandardMaterial color={color} />
      {floor === chosen ? <Html center><Badge>{floor.name}</Badge></Html> : null}
    </mesh>
  ))}
</Scene>
```

A `Scene` comes with light, a camera that has everything in view, and can be turned; `lights`, `fit` and `orbit` switch
those off. The page still scrolls over it: with the wheel, coming closer needs ⌘ or Ctrl. It is drawn when something changes, or all
the time while something in it uses `useFrame((state, seconds) => …)`. `Html` is a piece of the page at a place in the
scene, and `useThemeColor("--chart-1")` a color of the theme for a material.

`Model` shows `.glb` files: one of the site, an asset (`src={product.data.model}`), or what someone chose in a file field. For what else there
is, elements are those of [React Three Fiber](https://r3f.docs.pmnd.rs), `THREE` is [three.js](https://threejs.org), and
`Center`, `ContactShadows`, `Edges`, `Grid`, `Line` and `RoundedBox` are as in [Drei](https://drei.docs.pmnd.rs). three.js is
large, some 285 KB compressed, and only in pages that import this.

## Documents in MDX

`site/app.mdx`, or a `guide.mdx` that a page imports, is a document: Markdown with components in it.

````mdx
import { Chart } from "flamingo/charts";
import { Incidents } from "./incidents";

# On call

See [handing over](#handing-over).

<Incidents open />

## Handing over

- [x] Read the log

```sh
npx @semistrict/flamingo logs
```
````

Any module can import a document as a component too: `import Rules from "./rules.mdx"`. Tables, task lists and
footnotes work, headings can be linked to, and fences show as `Code`, or as `Diagram` for `mermaid`.
`<Rules components={{ h1: Title }} />` puts something else in place of an element. The compiler turns documents into
modules, so a page loads no Markdown parser for them; text that comes from the database is for `Markdown`.

## In an app with a build of its own

`npx @semistrict/flamingo eject` sets this up for a site served by Flamingo. By hand:

```sh
pnpm add flamingo@npm:@semistrict/flamingo-react react react-dom
```

The imports stay the same. React is the app's own, and the page must link `/__flamingo/ui.css` and mount
the app itself:

```tsx
import { mount } from "flamingo/react";
import App from "./app";

mount(App);
```

In `vite.config.js`, React Compiler makes components remember what they made, as in every site that Flamingo's CLI builds:

```js
import react from "@vitejs/plugin-react";
import { functionsRunLater } from "flamingo/vite";

export default { plugins: [functionsRunLater(), react({ compiler: true })] };
```

React Compiler takes the functions that hooks are given to run at once, and reads early what they will need.
`functionsRunLater()` keeps it from that: without it, `useAction(() => remove(open.id))` fails while nothing is `open`.

Use the version of the package that belongs to your Flamingo: each release is made for one version of React.

## Working on it

In Flamingo's repository, this is `packages/react`. `scripts/build/entries.ts` lists the packages; what one imports is in no
page without it, which the tests check.

- `pnpm run build` (about 3 seconds) writes two directories.
  - `dist-react/` is what Flamingo serves: hashed files, `types/`, and `manifest.json`, which for `production` and
    `development` names the file of each `import` and what to `preload`.
  - `dist-package/` is the npm package. It contains the same files without React.
- React Compiler compiles every module, in the build and in the tests, and one that it cannot compile fails both. Write no
  `useMemo`, `useCallback` or `memo`, and keep `ref.current` out of rendering (`useLatest`). An object that must stay the same, because an effect that renders
  again depends on it, is state: `useState(() => …)`.
- `pnpm test` builds, then tests the hooks against a fake site, the components, and what was built, sizes included.
- `pnpm run gallery` serves a page with every component, in the frame and under the security policy of a real site.
- `node gallery/look.ts <directory>` uses that page by keyboard in Chrome, and saves pictures of it in four themes
  at 390 and 1200 pixels.

A component that shadcn/ui has too gets its names, parts and props, so that what people and agents know from there
works here. Its source is at `https://ui.shadcn.com/r/styles/base-nova/<name>.json`. What it does with Tailwind,
we do with the `fl-` classes, which pages of plain HTML have too. Tailwind itself is for the pages of sites: `flamingo/tailwind.css`
(`src/tailwind.css`) gives it the theme's colors and Flamingo's few animations.

The styles are in `apps/cloudflare/src/browser/ui-kit/`, one file for each group of components. How to mix
colors in them is at the top of `ui-kit.css`.
