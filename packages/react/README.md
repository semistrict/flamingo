# flamingo/react

Hooks for a Flamingo site's live data, and components in its organization's theme.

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

  if (loading) return <Page title="Tasks"><Skeleton height={120} /></Page>;
  return (
    <Page title="Tasks">
      <Stack>
        {records.length === 0 && <Empty title="Nothing to do" />}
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
| `useEnv()` | the site's bindings (`bindings/*.ts`), whose methods you call |
| `useAction(run, { success })` | `run()`, `pending` and `error` for a write. A failure is shown as a toast |

## Components

- **Layout:** `Page`, `Stack`, `Row`, `Card`, `Table`, `Tabs`
- **Controls:** `Button`, `Field`, `Input`, `Textarea`, `Select`, `Switch`, `Checkbox`. `onChange` of `Input` and `Textarea` is React's; the others are called with the value.
- **Popups:** `Dialog`, `Menu`, `Popover`, `Tooltip`, and the functions `toast()` and `confirm()`
- **Display:** `Badge`, `Stat`, `Empty`, `Skeleton`, `Kbd`
- **Text:** `Markdown` (safe for what others wrote), `Code`, `Diagram` (Mermaid). Each loads what it needs when it is first shown.

Their looks are the `fl-` classes of `/__flamingo/ui.css`, which `className` and `style` add to.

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

In Flamingo's repository, this is `packages/react`.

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
