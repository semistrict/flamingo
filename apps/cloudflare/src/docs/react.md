# Sites in React

Write a site as plain React, in TypeScript and with Tailwind. There is no `package.json`, nothing to install and no build to set up:

```text
my-app/
├── pages/
│   ├── index.tsx         # the page at /
│   └── tasks.$id.tsx     # the page at /tasks/42
├── components/           # what the pages are made of
├── lib/                  # everything else
├── bindings/             # server code, if you need any
├── flamingo.rules        # who may read and write what
└── flamingo.jsonc        # the site's name
```

```tsx
// pages/index.tsx
import { useState, type FormEvent } from "react";
import { Button, Card, Empty, Input, Page, useAction, useLive, useSite } from "flamingo/react";
import { createFileRoute, Link } from "flamingo/router";
import type { Task } from "@/lib/tasks";

export const Route = createFileRoute("/")({ component: Tasks });

function Tasks() {
  const { db } = useSite();
  const tasks = useLive<Task>("tasks", { orderBy: [{ field: "createdAt", dir: "desc" }], limit: 100 });
  const [title, setTitle] = useState("");
  const add = useAction(() => db.collection<Task>("tasks").create({ title }));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await add.run()) setTitle("");
  };

  return (
    <Page className="flex max-w-176 flex-col gap-4">
      <title>Tasks</title>
      <h1>Tasks</h1>
      <form className="flex gap-2" onSubmit={submit}>
        <Input value={title} onChange={(event) => setTitle(event.target.value)} aria-label="New task" />
        <Button disabled={!title || add.pending}>Add</Button>
      </form>
      {!tasks.loading && tasks.records.length === 0 && <Empty>Nothing to do</Empty>}
      {tasks.records.map(({ id, data }) => (
        <Card key={id} className="animate-rise">
          <Link to="/tasks/$id" params={{ id }}>{data.title}</Link>
        </Card>
      ))}
    </Page>
  );
}
```

`npx @semistrict/flamingo init my-app` starts you with such a site, and `npx @semistrict/flamingo dev` shows it.
Save a file, and the page reloads.
`npx @semistrict/flamingo deploy` builds the site in the same way, on your machine, and puts it live.
The tools for that are [Vite](https://vite.dev), TypeScript and Tailwind, which the CLI brings and keeps out of your project.

## Files and Imports

- **Pages** are the files in `pages/`, each at the address its name says ([Pages](#pages)). Flamingo renders them, so there is no `index.html` and no call to `createRoot`.
- **You can import** `react`, `react-dom`, `flamingo/react`, the other [built-in packages](#more-built-in-packages), and your own files. `@/` is the top of the project, from any file: `import { AddTask } from "@/components/add-task"`.
- **TypeScript** is checked by `deploy` and by the hook of `git push`: a site with a type error does not go live. `dev` shows the page all the same. JavaScript (`.jsx`, `.js`) works too, and nothing is checked in a site without TypeScript.
- **Looks** come from the components and from [Tailwind](#styling-with-tailwind). There is no stylesheet to write. If you need one, `import "@/print.css"` adds it to the page, and CSS Modules work too.
- **Text** of more than a few paragraphs belongs in a document, `@/rules.mdx`: see [Documents](#documents).
- **Images and other files:** `import logo from "@/images/logo.svg"` gives a URL for `<img src={logo} />`. `await site.readFile(url)` gives the bytes of such a file, or of an asset: a page cannot `fetch()` them.
- **Title and meta tags:** write `<title>` and `<meta>` in the JSX, anywhere.
- **Bindings** run on the server. Import only their types, and call them with `useEnv<{ POLLS: Polls }>()`: `import type Polls from "@/bindings/polls"`.
- **HTML files** in `pages/` stay pages of their own. Link to `pages/report.html` as `/report.html`.
- **Other npm packages** need a `package.json` of your own: see [Growing Out of It](#growing-out-of-it).
- **A one-page app in one file** can be `site/app.jsx` (or `app.tsx`), whose default export is the page. It has `flamingo/react`, but no Tailwind and no pages from files. A project has either `site/` or `pages/`.

Every release of Flamingo has one version of React, and sites move to it with the release.

## No useMemo, useCallback or memo

The build compiles `.jsx`, `.tsx` and `.ts` files with [React Compiler](https://react.dev/learn/react-compiler).
Components and hooks remember each value, function and element they made until what it was made from changes.
So write the plain thing:

```tsx
export function Orders({ orders, onOpen }: OrdersProps) {
  const [search, setSearch] = useState("");
  const found = orders.filter(({ data }) => data.customer.includes(search)).sort(byDate);
  const open = (order: Order) => onOpen(order.id);
  return <DataTable data={found} columns={[{ accessorKey: "customer", header: "Customer" }]} onRowClick={open} />;
}
```

- **Leave out** `useMemo`, `useCallback` and `memo()`. Do not move a value or a component elsewhere only to save renders either.
- **Write inline** objects, arrays and functions as props, as context values and as options of hooks.
- **Effects** still need their list of dependencies. A function or object made in the component can be in it.

What does not follow [React's rules](https://react.dev/reference/rules) is left as you wrote it, without an error: it works, but remembers nothing.

- **Refs:** read and write `ref.current` in events and effects, not while rendering.
- **Props, state and records** are not changed in place: `[...records].sort()`, not `records.sort()`.
- **A ref given to another component** has a prop whose name ends in `Ref`, such as `groupRef`, so that it can be written to.
- **The time** and other things that change by themselves come from a hook, such as `useNow()`. `Date.now()` in a component may be the time of an earlier render.
- **Your own components** are elements, `<Item />`, never calls, `Item()`. Hooks start with `use`.
- **`try` with `finally`** in a component's function keeps the component from being compiled. `useAction()` has `pending` and `error`, so you rarely need one.
- **`.js` files** are not compiled. Name a file with components or hooks `.jsx`, `.tsx` or `.ts`.

What is remembered saves work, but is no promise.
Keep an object that has to stay the same one, such as a timer, a game or a connection, in state: `const [game] = useState(() => new Game())`.

## When Something Is Wrong

A mistake is reported with its file, line and column, and what to write instead.
`dev` shows it on the page and in the terminal.
`deploy` ends with it, nothing is pushed, and the site stays as it was:

```text
The site's app cannot be built:
  pages/index.tsx:12:7: Expected corresponding JSX closing tag for 'Row'.
```

## Pages

Each file in `pages/` is a page, at the address its name says.
Back, Forward, reloading and sharing an address all work.

```text
pages/
├── index.tsx              # /
├── about.tsx              # /about
├── tasks.$id.tsx          # /tasks/42, whatever comes after /tasks/
├── tasks.$id.edit.tsx     # /tasks/42/edit, inside the page before
└── __root.tsx             # optional: what is around every page
```

`flamingo/router` is [TanStack Router](https://tanstack.com/router), with its names and types.
A `$` in a file's name is a parameter, which the page reads with `Route.useParams()`:

```tsx
// pages/tasks.$id.tsx
import { Empty, Page, useLive } from "flamingo/react";
import { createFileRoute, Link } from "flamingo/router";
import type { Task } from "@/lib/tasks";

export const Route = createFileRoute("/tasks/$id")({ component: TaskPage });

function TaskPage() {
  const { id } = Route.useParams();
  const { records, loading } = useLive<Task>("tasks", { where: { id } });
  return (
    <Page className="max-w-176">
      <Link to="/">All tasks</Link>
      {records[0] ? <h1>{records[0].data.title}</h1> : !loading && <Empty>There is no such task.</Empty>}
    </Page>
  );
}
```

What comes after `?` is checked by the page itself:

```tsx
export const Route = createFileRoute("/")({
  validateSearch: ({ page }) => ({ page: Number(page) || 1 }),
  component: TaskList,
});

function TaskList() {
  const { page } = Route.useSearch();
  return <Link to="/" search={{ page: page + 1 }}>Next page</Link>;
}
```

Only a site whose pages share something, such as a sidebar or tabs, needs a `__root.tsx`:

```tsx
// pages/__root.tsx
import { Page } from "flamingo/react";
import { createRootRoute, Link, Outlet } from "flamingo/router";

export const Route = createRootRoute({ component: Layout });

function Layout() {
  return <Page><nav><Link to="/">Tasks</Link> <Link to="/about">About</Link></nav><Outlet /></Page>;
}
```

- **Nothing to register:** `dev` and `deploy` find the files. The path in `createFileRoute()` is the one the file's name says. A page's code loads when somebody opens it.
- **Components** go in `components/`. In `pages/`, only a file whose name starts with `-` is no page.
- **A page inside another** begins with its name, as `tasks.$id.edit.tsx` does, and shows where that one has its `<Outlet />`. Write `tasks_.$id.tsx` for one that is not inside `tasks.tsx`.
- **More names:** `_team.tsx` is around `_team.a.tsx` without being in the address, `files.$.tsx` answers everything below `/files`, and `tasks/$id.tsx` is the same as `tasks.$id.tsx`. TanStack's [guide](https://tanstack.com/router/latest/docs/framework/react/routing/file-based-routing) has them all.
- **A choice kept in the address,** such as a filter, needs only `useLocation()` and `site.navigate("?filter=open", { replace: true })`.
- **Built in:** the page scrolls back on Back, one page fades into the next, and an address without a page says so (`notFoundComponent` of `__root.tsx` changes that).
- **Link with `<Link to="/tasks/$id" params={{ id }}>`.** The link to the current page has `aria-current="page"` to style. In code, `useNavigate()` gives `navigate({ to, params, search })`. Plain `<a href="/tasks/42">` and `site.navigate()` work too.
- **Read data in the components, with `useLive()`,** not in a route's `loader`: a loader reads once, and does not follow changes.
- **A text field kept in the address** needs state for its text: the address follows a moment later, and a field that shows only the address loses letters. Navigate with `replace: true` there, or each letter is a step for Back.
- **What people or other systems name goes in the search** when it may end like a file: a page at `/repo/three.js` opens as a missing file, and `/repo?name=three.js` does not.
- **`useBlocker()`** asks before unsaved work is left by a `Link`, by `navigate()` or by Back. It does not see plain links and `site.navigate()`.
- **Links know the pages** and their parameters: one to a page that is not there is a type error.
- **Routes written in code** (`createRouter()`, `createRoute()`, `addChildren()`) work in an `app.jsx`.

The templates `polls` and `charts` have a page with a parameter, and `board` has one inside a layout with a sidebar.

## Data

`useSite()` gives `db`, the [client](client-sdk.md) for the site's records, and `site`.
Everything runs as the person looking at the page, under the site's [Security Rules](auth-and-permissions.md).

| Hook | What it is for |
| :--- | :--- |
| `useLive<Task>(collection, options)` | Records that stay up to date: `{ records, loading, error, truncated }`. `options` are `where`, `orderBy` and `limit` (default 50, at most 1,000), and may be written inline. A collection of `null` waits. A record is `{ id, data, createdAt, … }` |
| `useLiveAll(queries)` | Several live queries as one list: `[{ collection, where, … }]` |
| `useAction(fn, { success })` | A write: `run()`, `pending`, `error`. A failure shows as a toast, and `success` is the text of one. `run()` answers whether it worked, and never throws |
| `useLoad(key, load)` | Something asked for once, such as `site.fetch()` from an [outside API](page-apis.md): `{ data, error, loading, reload }`. Asked again when `key` changes; a `key` of `null` waits |
| `useEnv()` | The site's [stored bindings](code.md): `await env.POLLS.vote(id)` |
| `useWatch(key, watch)` | What a binding pushes to a callback: `useWatch("polls", (push) => env.POLLS.watch(push))` |
| `usePresence(room)` | Who else is here now, and what they share |
| `useViewer()` | Who is looking at the page: `{ uid, name, principalType }` |
| `usePeople()` | Everyone in the organization who has signed in: `{ people: [{ id, name }], loading, error }`. See [People and Comments](#people-and-comments) |
| `useApi(id, { reason })` | An outside API and whether the viewer can use it: see [Outside APIs](#outside-apis) |
| `useLocation()` | The address within the site: `path`, `params`, `hash`, `state` |
| `useShortcuts({ c: create })` | Keys that work anywhere on the page |
| `useNow()` | The time, again every half minute |

A file that someone chose is saved with its record: `create({ name, photo: Asset.fromFile(event.target.files[0]) })`, with `Asset` from `flamingo/react`.
Read back, the field has a URL that works for an hour: `<img src={record.data.photo.url} />`. See [Files](assets.md).

Changes to records show in `useLive()` at once, before the server has answered, and go away again if it refuses them.
Check `loading` before you say that there is nothing: until the first answer, `records` is empty.

Give no reload button to what `useLive()` or `useWatch()` shows: it is always current.
What `useLoad()` got from an outside API is only as new as the last time it was asked for, so a button that calls `reload()` helps there.
Name the source on it, such as "Reload from GitHub", so that nobody thinks the site's own records need it.

## Components

They follow the organization's theme in light and dark, work with the keyboard and screen readers, and fit a phone.
Use them before you write your own.
Their parts and props are those of [shadcn/ui](https://ui.shadcn.com/docs/components)'s Base UI components, so what you know from there works here.
All of them come from `flamingo/react`: there are no files to add.

| | |
| :--- | :--- |
| Layout | `Page`, `PageHeader` (`PageTitle`, `PageDescription`, `PageAction`), `Sidebar` ([below](#a-sidebar)), `Stack` and `Row` (`gap="xs"` to `"lg"`; `between`, `nowrap`), `Card` (`CardHeader`, `CardTitle`, `CardDescription`, `CardAction`, `CardContent`, `CardFooter`), `Table` (`TableHeader`, `TableBody`, `TableRow`, `TableHead`, `TableCell`), `Tabs` (`TabsList`, `TabsTrigger`, `TabsContent`), `Separator` |
| Controls | `Button` (`variant`: `"outline"`, `"secondary"`, `"ghost"`, `"destructive"`, `"link"`, or none for the main one; `size`: `"sm"`, `"lg"`, `"icon"`), `Input`, `Textarea`, `Select`, `Switch`, `Checkbox`, `Label`, and `Field` (`FieldLabel`, `FieldDescription`, `FieldError`) around a control |
| Popups | `Dialog` and `Sheet` (`…Trigger`, `…Content`, `…Header`, `…Title`, `…Footer`, `…Close`), `DropdownMenu` (`…Trigger`, `…Content`, `…Item`, `…Separator`), `Popover`, `Tooltip`, and the functions `toast("Saved")` ([below](#toasts)) and `await confirm({ title, destructive: true })` |
| People | `User`, `UserAvatar`, `WhoIsHere`, `Comment`, `CommentForm`, and `UserPicker` from `flamingo/combobox`: [below](#people-and-comments). `Avatar` (`AvatarImage`, `AvatarFallback`) for the picture of something else |
| Display | `Alert` (`variant`: `"destructive"`, `"success"`, `"warning"`, `"info"`; `AlertTitle`, `AlertDescription`, `AlertAction`) for what stays on the page, `LiveStatus` (`of={tasks}`, what `useLive()` gave) for whether it is up to date, `Badge` (`variant`: also `"success"`, `"warning"`, `"info"`), `Stat` (`label`, `value`, `delta`), `Empty` (a text, or `EmptyHeader`, `EmptyTitle`, `EmptyContent`), `Skeleton`, `Kbd`, `RelativeTime` (`at`) |
| Text | `Markdown`, `Code` (`lang`, `file`, `mark="2,4-6"`), `Diagram` |

```jsx
const [open, setOpen] = useState(false);
const add = useAction(async (event) => {
  event.preventDefault();
  await db.collection("tasks").create({ title, state });
  setOpen(false);
}, { success: "Added" });

<Dialog open={open} onOpenChange={setOpen}>
  <DialogTrigger render={<Button />}><Plus /> New task</DialogTrigger>
  <DialogContent>
    <form onSubmit={add.run}>
      <DialogHeader><DialogTitle>New task</DialogTitle></DialogHeader>
      <Field>
        <FieldLabel>Title</FieldLabel>
        <Input value={title} onChange={(event) => setTitle(event.target.value)} />
        <FieldError>{title.length > 80 && "At most 80 characters"}</FieldError>
      </Field>
      <Field>
        <FieldLabel>State</FieldLabel>
        <Select value={state} onValueChange={setState}>
          <SelectTrigger><SelectValue /></SelectTrigger>
          <SelectContent>
            {STATES.map(({ id, name }) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
          </SelectContent>
        </Select>
      </Field>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
        <Button disabled={add.pending}>Add</Button>
      </DialogFooter>
    </form>
  </DialogContent>
</Dialog>

<DropdownMenu>
  <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="More" />}><Ellipsis /></DropdownMenuTrigger>
  <DropdownMenuContent align="end">
    <DropdownMenuItem onClick={rename}>Rename</DropdownMenuItem>
    <DropdownMenuItem variant="destructive" onClick={remove}>Delete</DropdownMenuItem>
  </DropdownMenuContent>
</DropdownMenu>

<Label><Checkbox checked={task.data.done} onCheckedChange={(done) => save({ done })} /> Done</Label>
```

- **What changes a value:** `Input` and `Textarea` have React's `onChange`, with an event. `Select` and `Tabs` have `onValueChange`, `Switch` and `Checkbox` `onCheckedChange`, and what opens has `onOpenChange`, each with the new value.
- **To be another element,** a trigger, a `Button` or a menu's item takes `render={<Button />}`, or `asChild` with that element in it: `<Button render={<a href="/tasks" />}>All tasks</Button>`.
- **A `Field`** ties its label, description and error to the control in it: no `id` or `htmlFor`. A `FieldError` without anything in it is not there.
- **A `Select`** shows the label of what is chosen by itself, and an item's value may also be a number or null. If your `SelectItem`s are in a component of your own, give the select `items={[{ value, label }]}` too.
- **`Button`** in a form sends it, as in HTML: add `type="button"` to one that does not. `DialogClose` needs none.
- Every component takes `className`, for [Tailwind](#styling-with-tailwind), and `style`.
- **Secondary text** is `<p className="text-muted-foreground">Due on Friday</p>`.
- `<Markdown>{comment.body}</Markdown>` is safe for what others wrote.

Do not build a phone version of your own: on a phone, dialogs and sheets come up from the bottom and can be swiped away, and controls are of a size for fingers.
For a layout that differs there, use Tailwind's `sm:` and `md:`, or `useMedia("(max-width: 640px)")`.

### Toasts

A toast says in a corner of the page what happened. They stack, can be swiped away, wait while the pointer is on them, and are read out by screen readers.

```tsx
toast("Link copied");
toast.success("Task archived", { action: { label: "Undo", onClick: () => restore(id) } });
toast.error("Not sent", { description: "The channel is closed." });
toast.promise(importRows(file), {
  loading: "Importing…",
  success: (rows) => `${rows.length} rows imported`,
  error: "That file could not be read",
});
```

There are also `toast.info()`, `toast.warning()` and `toast.loading()`. Each gives an ID: `toast.dismiss(id)` closes it, and `toast.success("Done", { id })` changes it.
For a write, `useAction()` shows a toast by itself. What people need to keep seeing is an `Alert` in the page, not a toast.

### Code and Diagrams

Source code and diagrams are text, in a template string:

```jsx
<Code file="rules.ts" mark="2">{`
const max = 10;
if (votes > max) throw new Error("Too many");
`}</Code>

<Diagram>{`
flowchart LR
  Page --> Shell --> Database
`}</Diagram>
```

`Code` has a button to copy it. `Diagram` is written in Mermaid's language. Both take the theme's colors.

## Styling with Tailwind

Tailwind's utilities work in every page and component, in the organization's theme and in light and dark. There is nothing to set up, and no stylesheet to write:

```tsx
<ul className="grid gap-3 sm:grid-cols-2">
  {plants.records.map(({ id, data }) => (
    <li key={id} className="rounded-lg border bg-card p-4 transition-colors hover:border-primary">
      <p className="font-medium">{data.name}</p>
      <p className="text-sm text-muted-foreground">{data.room}</p>
    </li>
  ))}
</ul>
```

- **Components first:** a `Card` or a `Button` needs no classes. Utilities are for the layout around them, and for what no component does. They win over a component's own looks.
- **Colors are the theme's:** `bg-card`, `bg-muted`, `text-muted-foreground`, `bg-primary text-primary-foreground`, `border-border`, `text-destructive`, `bg-success-surface`, `fill-chart-1`. They follow light and dark, so you rarely need `dark:` or a color such as `bg-blue-500`.
- **Leave the page's background,** text color and font to the theme.
- **Class names are found in your files as text:** write `data.done ? "line-through" : ""`, not `` `text-${color}` ``.
- **Settings of your own** go in a `tailwind.css` at the top of the project, which takes the place of Flamingo's:

  ```css
  @import "flamingo/tailwind.css";
  @source "./**/*.{ts,tsx,mdx}";

  @theme {
    --color-brand: oklch(62% 0.19 260);
  }
  ```

## Motion

A little motion shows what changed. Flamingo's own parts move already: dialogs, menus, toasts, and one page fading into the next. For yours, there are a few classes:

| Class | What it is for |
| :--- | :--- |
| `animate-rise` | Something new, such as a row that was just added |
| `stagger` | With it, on each element of a list: one after another |
| `animate-pop` | A small thing that should be noticed, such as a check mark |
| `animate-fade` | What takes the place of a `Skeleton` |
| `animate-reveal` | A figure in a long page, as the reader scrolls to it |
| `transition-*` with `ease-soft` or `ease-spring` | What changes in place: `transition-[width] duration-500 ease-soft` on a bar |

- **From one page to another,** the same thing moves to its new place if it has the same name on both: ``<Card style={{ viewTransitionName: `task-${id}` }}>``.
- **Modern CSS does the rest:** `starting:opacity-0` for how something appears, `transition-[height]` from `h-0` to `h-auto`, and `@container` queries. You need no animation package.
- **Keep it short and rare:** nothing that loops, nothing on every keystroke, and nothing people have to wait for. Whoever asked their device for less motion gets none, without your doing.

## People and Comments

A person in a record is `{ $user: id }`, which `UserPicker` gives, and which `User` shows. Do not store names or email addresses: see [People](data-model.md#people).

```jsx
import { Comment, CommentForm, User, WhoIsHere } from "flamingo/react";
import { UserPicker } from "flamingo/combobox";

const tasks = useLive("tasks", { where: { assignee: { $user: viewer.uid } } });

<PageHeader>
  <PageTitle>My tasks <LiveStatus of={tasks} /></PageTitle>
  <PageAction><WhoIsHere /></PageAction>
</PageHeader>

<Field>
  <FieldLabel>Assignee</FieldLabel>
  <UserPicker value={data.assignee} onValueChange={(assignee) => save({ assignee })} placeholder="Unassigned" />
</Field>
<User of={data.assignee} none="Unassigned" />

{comments.records.map(({ id, data, createdAt }) => <Comment key={id} by={data.author} at={createdAt}>{data.body}</Comment>)}
<CommentForm onSend={(body) => db.collection(`tasks/${id}/comments`).create({ body, author: { $actor: "caller" } })} />
```

- **`UserPicker`** finds everyone in the organization by name, the viewer first, and gives `null` for nobody. With `multiple` it takes and gives a list.
- **`User`** takes a `{ $user }`, a `{ $actor: "caller" }` as it reads back (it shows the agent too), a user ID such as `record.ownerId`, or a name. `UserAvatar` is the round picture alone.
- **`WhoIsHere`** shows who else has the same thing open: `<WhoIsHere room={`tasks/${id}`} />`. For what they do there, such as a cursor, use `usePresence()`.
- **`Comment`** shows a text as Markdown, safely. `note` is a badge beside the name, and `action` a button at the right. `CommentForm` empties itself once `onSend` is done, and keeps the text if it fails.
- **`usePeople()`** is for a list of your own. Guests of the organization cannot ask who is in it.

## A Sidebar

```jsx
<SidebarProvider>
  <Sidebar aria-label="Projects">
    <SidebarContent>
      <SidebarGroup>
        <SidebarGroupLabel>Projects</SidebarGroupLabel>
        <SidebarMenu>
          {projects.records.map(({ id, data }) => (
            <SidebarMenuItem key={id}>
              <SidebarMenuButton render={<Link to="/projects/$id" params={{ id }} />}><Folder /> <span>{data.name}</span></SidebarMenuButton>
              <SidebarMenuBadge>{data.open}</SidebarMenuBadge>
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      </SidebarGroup>
    </SidebarContent>
  </Sidebar>
  <SidebarInset>
    <PageHeader><PageTitle><SidebarTrigger /> Projects</PageTitle></PageHeader>
  </SidebarInset>
</SidebarProvider>
```

The parts are shadcn/ui's. On a phone it is a panel that `SidebarTrigger` opens, and that closes when something in it is chosen: always show a trigger.
A `Link` of `flamingo/router` marks the current page by itself. For a button or a plain link, say `isActive={id === chosen}`.

## Outside APIs

```jsx
const github = useApi("github", { reason: "To list your repositories" });
const repos = useLoad(github.ready ? "repos" : null, async () => (await github.fetch("https://api.github.com/user/repos")).json());

<ConnectApi api={github} title="See your own repositories">Sign in to GitHub to look at any that you can read.</ConnectApi>
```

- **`useApi(id)`** is about `apis/<id>.jsonc`: `ready`, `needsApproval`, `loading`, `error`, `fetch`, and the actions `connect` and `disconnect`. See [outside APIs](page-apis.md).
- **`ConnectApi`** says what is missing and has the button for it, whether that is a sign-in or an approval. It is gone once the viewer can use the API.

## More Built-in Packages

A page loads one of these only when the app imports it, so import what suits the job, and leave out what the page does not use.

| Import | What it is for |
| :--- | :--- |
| `flamingo/router` | [Pages](#pages): links, parameters, a search with types |
| `flamingo/charts` | [Every chart](#charts-and-icons): do not draw one with SVG, a canvas or CSS |
| `flamingo/icons/<name>` | [One icon](#charts-and-icons), by its name on [lucide.dev/icons](https://lucide.dev/icons), in place of emoji and drawings of your own |
| `flamingo/table` | [Many records](#tables-of-records) to sort, search, filter, select, page through and export |
| `flamingo/csv` | [Reading and writing CSV files](#csv-files): do not split lines yourself |
| `flamingo/command` | [A command palette](#finding-by-typing) (⌘K) |
| `flamingo/combobox` | [A choice among many](#finding-by-typing), found by typing; one or several. For a few, use `Select`. Its `UserPicker` chooses [people](#people-and-comments) |
| `flamingo/calendar` | [A day or a range of days](#days): `DatePicker` and `Calendar` |
| `flamingo/editor` | [Text that people format](#formatted-text): headings, lists, tasks, links. For plain text, use `Textarea` |
| `flamingo/sortable` | [Dragging into order](#dragging-into-order): `Board`, cards in columns, and `SortableList` |
| `flamingo/3d` | [Things in 3D](#3d) that can be turned: a model from a file, or shapes of your own |

## Charts and Icons

```jsx
import { Chart, Sparkline } from "flamingo/charts";
import Rocket from "flamingo/icons/rocket";

<Chart type="line" data={visits} x="day" y={["web", "app"]} labels={{ web: "Website", app: "App" }} aria-label="Visits by day" />
<Chart data={costs} x="month" y="total" series="team" stacked format={{ style: "currency", currency: "EUR" }} aria-label="Costs by team" />
<Stat label="Signups" value={<>1,204 <Sparkline values={lastWeek} /></>} />
<Button><Rocket /> Launch</Button>
```

- **`Chart`** draws `type="bar"` (the default), `"line"`, `"area"` and `"donut"` in the theme's colors, with a legend, tooltips, keyboard control and a table for screen readers. `aria-label` is required.
- **`data`** has one object for each place on the chart, in the order to show. Add records up first: `x` names the field with the category or the time (a `Date`, or a text such as `2026-03` or `2026-03-01`), and `y` the field with the number.
- **Several series:** give `y` several fields, or name the field that tells rows apart with `series`. `stacked` (or `"percent"`) puts them on top of each other, and `horizontal` suits long names.
- **While the data loads,** pass `undefined`: `data={tasks.loading ? undefined : rows}`. The chart shows that it is loading.
- **Any other chart** (scatter plot, histogram, heatmap, tree, flow): `<Plot definition={defineChart({ marks, scales })} />`, with the marks and scales of [TanStack Charts](https://tanstack.com/charts), which `flamingo/charts` exports.
- **An icon** has the size and the color of the text around it. One without words needs a name: `<Button size="icon" aria-label="Delete"><Trash2 /></Button>`.

## Tables of Records

```jsx
import { DataTable } from "flamingo/table";

const orders = useLive("orders", { orderBy: [{ field: "createdAt", dir: "desc" }], limit: 500 });

<DataTable
  aria-label="Orders"
  data={orders.loading ? undefined : orders.records}
  columns={[
    { accessorKey: "data.customer", header: "Customer" },
    { accessorKey: "data.state", header: "State", filter: true, cell: ({ getValue }) => <Badge>{getValue()}</Badge> },
    { accessorKey: "data.due", header: "Due" },
    { accessorKey: "data.total", header: "Total", format: { style: "currency", currency: "EUR" } },
    { id: "margin", header: "Margin", accessorFn: (order) => order.data.total - order.data.cost },
  ]}
  search="Search orders"
  defaultSort={{ id: "data.total", desc: true }}
  exportAs="orders.csv"
/>
```

- **Columns** take their value from a field (`accessorKey`, with dots) or a function (`accessorFn`, which needs an `id`). Numbers and days are written as people do. `cell` decides what shows; sorting, search and the file go by the value.
- **`filter: true`** on a column adds a choice of its values above the table. `search` looks in all columns.
- **`onRowClick={(row) => …}`** opens a record, such as in a `Sheet`. `actions={(rows, clear) => <Button …/>}` lets people select rows, and shows this for them.
- **Sorting, search and pages** (`pageSize`, 50) work on the records you pass, so load all that people should find: the query's `limit` counts.
- A few rows that need none of this are for `Table` of `flamingo/react`.

## CSV Files

```jsx
import { parseCsv, toCsv } from "flamingo/csv";

<Input type="file" accept=".csv" onChange={async (event) => setRows(parseCsv(await event.target.files[0].text()))} />
<Button variant="outline" onClick={() => site.download(toCsv(rows), "orders.csv")}>Export</Button>
```

- **`parseCsv(text)`** gives an object for each line, named by the first one: `{ Customer: "Ada", Total: "12.50" }`. It knows commas, semicolons, tabs and quotes. Every value is a text: turn numbers into numbers yourself, and show people what is wrong before you write anything.
- **`toCsv(rows, columns)`** opens in Excel as it is. `columns` is `[{ header, value: (row) => … }]`; without it, every field is one.

## Finding by Typing

```jsx
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "flamingo/command";
import { Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList } from "flamingo/combobox";

useShortcuts({ "mod+k": () => setOpen(true) });

<CommandDialog open={open} onOpenChange={setOpen}>
  <CommandInput placeholder="Type a command or search…" />
  <CommandList>
    <CommandEmpty>Nothing found</CommandEmpty>
    <CommandGroup heading="Tasks">
      <CommandItem keywords={["add"]} onSelect={() => { setOpen(false); create(); }}>New task</CommandItem>
    </CommandGroup>
  </CommandList>
</CommandDialog>

<Field>
  <FieldLabel>City</FieldLabel>
  <Combobox items={cities} value={city} onValueChange={setCity}>
    <ComboboxInput placeholder="Search cities" />
    <ComboboxContent>
      <ComboboxEmpty>No such city</ComboboxEmpty>
      <ComboboxList>{(city) => <ComboboxItem key={city} value={city}>{city}</ComboboxItem>}</ComboboxList>
    </ComboboxContent>
  </Combobox>
</Field>
```

- **A command palette** also needs a button that opens it: a phone has no ⌘K.
- **Items of a combobox** may be objects: give `itemToStringLabel={(person) => person.name}` and `isItemEqualToValue={(a, b) => a.id === b.id}`. With `multiple`, `value` is a list, and `ComboboxChips`, `ComboboxChip` and `ComboboxChipsInput` show it.

## Days

```jsx
import { Calendar, DatePicker } from "flamingo/calendar";

<Field><FieldLabel>Due</FieldLabel><DatePicker value={task.data.due} onChange={(due) => save({ due })} /></Field>
<Calendar mode="range" selected={range} onSelect={setRange} disabled={{ before: new Date() }} />
```

- **`DatePicker`** takes and gives a text such as `2026-03-05`, or null: store that, and it sorts and means the same day everywhere. `min` and `max` are such texts too. On a phone it is the phone's own.
- **`Calendar`** shows the month in the page, with `Date` objects: one, several (`mode="multiple"`) or a range (`{ from, to }`).

## Formatted Text

```jsx
import { Editor } from "flamingo/editor";

<Field><FieldLabel>Notes</FieldLabel><Editor value={notes} onChange={setNotes} placeholder="What was decided?" /></Field>
<Markdown>{meeting.data.notes}</Markdown>
```

- **`Editor`** shows text as it will look, with buttons for headings, lists, tasks, quotes, links and code. `value` and what `onChange` is called with are Markdown (a text, not an event): store that, and show it with `Markdown`.
- **People need not know Markdown,** and those who do can type or paste it. A button changes to the source and back. Text with parts that the editor would lose, such as HTML, opens as source.
- **Save with a button,** or in `onBlur`, when someone leaves the field: `onChange` is called on every key.

## Dragging into Order

```jsx
import { Board, rankBetween, SortableList } from "flamingo/sortable";

const tasks = useLive("tasks", { orderBy: [{ field: "rank", dir: "asc" }], limit: 500 });

<Board
  aria-label="Tasks"
  columns={[{ id: "todo", title: "To do" }, { id: "doing", title: "Doing" }, { id: "done", title: "Done" }]}
  items={tasks.loading ? undefined : tasks.records}
  columnOf={(task) => task.data.state}
  onMove={(task, { column, previous, next }) =>
    db.collection("tasks").update(task.id, { state: column, rank: rankBetween(previous?.data.rank, next?.data.rank) })
  }
>
  {(task) => task.data.title}
</Board>
```

- **It works** by mouse, by finger (a phone scrolls as usual) and by keyboard: each item has a handle, where the space bar picks it up and drops it, and the arrow keys move it one place or one column, into empty columns too. Do not write drag and drop yourself, nor another way to move items by keyboard.
- **`onMove`** stores the new place and returns the write. `previous` and `next` are the item's new neighbors, undefined at an end. The item stays where it was dropped until the write is done, and goes back with a message if it fails.
- **`rankBetween(previous, next)`** gives a text that sorts between two others, so a move writes one record, and the query sorts by it. Give each new record one: `rankBetween(tasks.records.at(-1)?.data.rank, null)` puts it last. Records without a rank need one first, in order. Do not store positions such as 1, 2, 3.
- **A column** may also have an `icon` and `actions`, such as a button that adds an item. A board that sorts by something else, such as a date, stores only the column.
- **`SortableList`** takes `items`, `onMove(item, { previous, next })` and `empty`. `disabled` on either is for those who may only look.

## 3D

```jsx
import { Html, Model, Scene, useThemeColor } from "flamingo/3d";
import chair from "./chair.glb";

<Scene aria-label="Our chair, which can be turned">
  <Model src={chair} />
</Scene>

const [plain, marked] = [useThemeColor("--chart-2"), useThemeColor("--chart-1")];

<Scene aria-label="The building, floor by floor" shadows>
  {floors.map(({ id, data }, level) => (
    <mesh key={id} position={[0, level * 0.7, 0]} onClick={() => setChosen(id)}>
      <boxGeometry args={[2, 0.6, 1.6]} />
      <meshStandardMaterial color={id === chosen ? marked : plain} />
      {id === chosen && <Html center><Badge>{data.name}</Badge></Html>}
    </mesh>
  ))}
</Scene>
```

- **`Scene`** brings its own light and camera, shows all that is in it, and can be turned with a finger or the mouse. `lights={false}`, `fit={false}` with `camera={[x, y, z]}`, and `orbit={false}` switch these off. It is 380 pixels high unless `style` says otherwise. `aria-label` is required.
- **`Model`** shows a `.glb` file: one beside your code, up to the 2 MiB Git takes; a larger one, or one that people upload, as an [asset](assets.md): `<Model src={product.data.model} />`; or what someone chose in a file field. The scene says so when a file cannot be shown, and shows the next one it is given. Convert other formats to `.glb` first, in Blender for example.
- **Inside a scene** are the elements of React Three Fiber (`<mesh>`, `<group>`, `<sphereGeometry>`, …), `useThree`, `extend` and `THREE` itself, and `Center`, `ContactShadows`, `Edges`, `Grid`, `Line` and `RoundedBox`.
- **What moves** uses `useFrame((state, seconds) => { ref.current.rotation.y += seconds; })` in a component inside the scene. Without one, a scene is drawn only when something changes, which saves the phone's battery.
- **`Html`** is a piece of the page at a place in the scene. **`useThemeColor`** gives a color of the theme, which a material cannot read from CSS.
- Say what matters in text beside it too: not everyone can see or turn a scene. For numbers, a chart is easier to read than anything in 3D.

## Documents

A guide, a report, a handbook or an article is Markdown, and with MDX it can have live components in it.
Write it in a file of its own, and show it on a page:

```mdx
{/* on-call.mdx, beside pages/ */}
import { OnCall } from "@/components/on-call";
import { Chart } from "flamingo/charts";

# On call

<OnCall />

See [rolling back](#rolling-back).

## Rolling back

| Level | Whom to call |
| --- | --- |
| SEV1 | The head of engineering |
```

```tsx
// pages/index.tsx
import { Page } from "flamingo/react";
import { createFileRoute } from "flamingo/router";
import Guide from "@/on-call.mdx";

export const Route = createFileRoute("/")({ component: () => <Page className="max-w-190"><title>On call</title><Guide /></Page> });
```

- **What is live** goes in a component of its own: `components/on-call.tsx` exports `OnCall`, which calls `useLive()`. The text stays Markdown that anyone can edit.
- **A site that is one document and nothing else** can be the file `site/app.mdx`, without `pages/`.
- **Tables, task lists, footnotes** and code with its colors work, a `mermaid` fence is drawn as a diagram, and every heading can be linked to (`#rolling-back`).
- **`{` and `<` are code in MDX:** write `\{` and `\<` where you mean the characters, except in code.
- **How it looks** comes from `flamingo/mdx`, which you do not import: Flamingo does.
- **Text from the database** is for `<Markdown>` of `flamingo/react`, which also makes what others wrote safe to show.

## Growing Out of It

Every build uses a project that Flamingo keeps out of your sight. To use other npm packages, have it written out:

```sh
npx @semistrict/flamingo eject
```

This adds what every other build makes for itself and takes away again: `package.json`, `vite.config.js`, `tsconfig.json`, `tailwind.css`, and the few lines that start the app.
Your code stays as it is, `flamingo/react` included, and `dev` and `deploy` work as before.
Install packages with [pnpm](https://pnpm.io), such as `pnpm add date-fns`. `pnpm dev` and `pnpm build` are the usual scripts of a Vite project.
From then on the versions of React and `flamingo/react` are yours to update.
There is no command for the way back; use Git.
