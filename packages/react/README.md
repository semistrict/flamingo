# flamingo/react

Hooks for a Flamingo site's live data, and components in its organization's theme. Beside it are packages that
a page loads only when its code imports them: [charts](#charts) and [icons](#icons). A site can also be [a document](#documents-in-mdx).

```tsx
import { Button, Card, Empty, Page, Skeleton, Stack, useAction, useLive, useSite } from "flamingo/react";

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
          <Card key={task.id} title={task.data.title} actions={<Button size="sm" onClick={() => finish.run(task.id)}>Finish</Button>} />
        ))}
      </Stack>
    </Page>
  );
}
```

A site served by Flamingo needs no build and no installation: `flamingo/react` and React are there, and
`app.jsx` is mounted by itself. The rest of this page is what they offer; every prop is described in the types.

## Hooks

| Hook | Gives |
| --- | --- |
| `useSite()` | the site: `db`, `location`, `navigate()` |
| `useViewer()` | who is looking at the page |
| `useLocation()` | the address within the site, rendering again when it changes. Plain `<a href="/tasks/42">` links move within the app |
| `useLive(collection, options)` | the records of a collection, kept up to date. `null` waits until there is a collection. Options may be written inline: only a change in what they say asks again |
| `useLiveAll(queries)` | several live queries as one; the list may change |
| `usePresence(room, options)` | who else is here now, and what they share |
| `useEnv()` | the site's bindings (`bindings/*.ts`), whose methods you call. After a lost connection the component renders with a new `env` |
| `useWatch(key, (push) => env.POLLS.watch(push))` | what a binding pushes to a callback: `data`, `error` and `loading`. It follows again after a lost connection, and is closed with the component |
| `useLoad(key, (signal) => load())` | something asked for once, such as from an outside API: `data`, `error`, `loading` and `reload()`. Another `key` asks again |
| `useAction(run, { success, errorToast })` | `run()`, `pending` and `error` for a write. `success` is the toast after it, or a function of the result that gives one. A failure is a toast too, unless `errorToast` is false because the page shows `error` in place |
| `useShortcuts({ c: create, "mod+k": search })` | keys that work anywhere on the page, except where they mean something else, as while typing |
| `useMedia("(max-width: 640px)")` | whether a media query holds now |
| `useNow()` | the time, again every half minute |

## Components

- **Layout:** `Page`, `Stack`, `Row`, `Card`, `Table`, `Tabs`
- **Controls:** `Button`, `Field`, `Input`, `Textarea`, `Select`, `Switch`, `Checkbox`. `onChange` of `Input` and `Textarea` is React's; the others are called with the value.
- **Popups:** `Dialog`, `Sheet` (a panel at the side), `Menu`, `Popover`, `Tooltip`, and the functions `toast()` and `confirm()`
- **Display:** `Badge`, `Stat`, `Empty`, `Skeleton`, `Kbd`, `RelativeTime`
- **Text:** `Markdown` (with the HTML that READMEs use, and safe for what others wrote), `Code`, `Diagram` (Mermaid). Each loads what it needs when it is first shown.

All of them work with a finger as well as with a mouse. On a phone, dialogs and sheets come from the bottom edge and can be
swiped away, and controls are as large as a phone's own.

Their looks are the `fl-` classes of `/__flamingo/ui.css`, which `className` and `style` add to.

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

<Button icon={<Rocket />}>Launch</Button>
```

There is one for each name on [lucide.dev/icons](https://lucide.dev/icons). `size` is by default a little more than the
text around it, and the color is the text's. An icon without words needs an `aria-label`, on it or on its button.

## Documents in MDX

`app.mdx` instead of `app.jsx` makes the site a document: Markdown with components in it.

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

```sh
npm install flamingo@npm:@semistrict/flamingo-react react react-dom
```

The imports stay the same. React is the app's own, and the page must link `/__flamingo/ui.css` and mount
the app itself:

```tsx
import { mount } from "flamingo/react";
import App from "./app";

mount(App);
```

Use the version of the package that belongs to your Flamingo: each release is made for one version of React.

## Working on it

In Flamingo's repository, this is `packages/react`. `scripts/build/entries.ts` lists the packages; what one imports is in no
page without it, which the tests check.

- `pnpm run build` (about 3 seconds) writes two directories.
  - `dist-react/` is what Flamingo serves: hashed files, `types/`, and `manifest.json`, which for `production` and
    `development` names the file of each `import` and what to `preload`.
  - `dist-package/` is the npm package. It contains the same files without React.
- `pnpm test` builds, then tests the hooks against a fake site, the components, and what was built, sizes included.
- `pnpm run gallery` serves a page with every component, in the frame and under the security policy of a real site.
- `node gallery/look.ts <directory>` uses that page by keyboard in Chrome, and saves pictures of it in four themes
  at 390 and 1200 pixels.

The styles are in `apps/cloudflare/src/browser/ui-kit/`, one file for each group of components. How to mix
colors in them is at the top of `ui-kit.css`.
