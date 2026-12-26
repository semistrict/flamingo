import type { FrameLocator, Page } from "@playwright/test";
import { expect, test } from "./support/fixtures.ts";
import { bootstrapOrg, createSite, type Org } from "./support/flamingo.ts";
import { deploySiteFiles, signInToSite, siteUrl } from "./support/site.ts";

/**
 * `flamingo/router` in a site: TanStack Router follows the browser's address, which belongs to the
 * shell around the site's sandboxed frame.
 */

const APP_JSX = `import { useState } from "react";
import { Button, Input, useLive, useLocation as useAddress, useSite } from "flamingo/react";
import { createRootRoute, createRoute, createRouter, Link, Outlet, RouterProvider, useBlocker, useCanGoBack, useNavigate, useRouter } from "flamingo/router";

const root = createRootRoute({ component: Layout });
const home = createRoute({ getParentRoute: () => root, path: "/", component: Home });
const list = createRoute({
  getParentRoute: () => root,
  path: "/tasks",
  validateSearch: ({ page }) => ({ page: Number(page) || 1 }),
  component: List,
});
const task = createRoute({ getParentRoute: () => root, path: "/tasks/$id", component: Task });
const form = createRoute({ getParentRoute: () => root, path: "/new", component: Form });
let fails = true;
const broken = createRoute({
  getParentRoute: () => root,
  path: "/broken",
  component() {
    if (fails) throw new Error("It broke");
    return <h1>Mended</h1>;
  },
});
const router = createRouter({ routeTree: root.addChildren([home, list, task, form, broken]) });

export default function App() {
  return <RouterProvider router={router} />;
}

function Layout() {
  const { site } = useSite();
  const { href } = useAddress();
  const [clicks, setClicks] = useState(0);
  const { records, status } = useLive("tasks");
  const runThrough = () => Array.from({ length: 15 }, (_, n) => site.navigate("/tasks/" + n));
  return (
    <>
      <nav style={{ position: "sticky", top: 0 }}>
        <Link to="/">Home</Link> <Link to="/tasks">Tasks</Link> <Link to="/tasks/$id" params={{ id: "a b" }}>Task a b</Link>
        <a href="/tasks/plain">Plain link</a> <a href="/nowhere">Nowhere</a> <Link to="/new">New</Link>
        <Button onClick={() => site.navigate("/tasks/called")}>site.navigate</Button>
        <Button onClick={() => setClicks(clicks + 1)}>Clicked {clicks}</Button>
        <Button onClick={runThrough}>Run through 15</Button>
        <Back />
      </nav>
      <output data-testid="address">{href}</output>
      <output data-testid="live">{status}: {records.map(({ data }) => data.title).join()}</output>
      <Outlet />
    </>
  );
}

function Back() {
  const router = useRouter();
  return useCanGoBack() ? <Button onClick={() => router.history.back()}>Go back</Button> : null;
}

function Home() {
  return <h1>Home</h1>;
}

function List() {
  const { page } = list.useSearch();
  const navigate = useNavigate({ from: "/tasks" });
  return (
    <>
      <h1>Page {page}</h1>
      <Button onClick={() => navigate({ search: { page: page + 1 } })}>Next page</Button>
      <div style={{ height: 3000 }} />
      <Link to="/tasks/$id" params={{ id: "last" }}>The last task</Link>
    </>
  );
}

function Task() {
  const { id } = task.useParams();
  return <h1>Task {id}</h1>;
}

function Form() {
  const [title, setTitle] = useState("");
  const { proceed, reset, status } = useBlocker({ shouldBlockFn: () => title !== "", withResolver: true, enableBeforeUnload: false });
  return (
    <>
      <h1>New task</h1>
      <Input aria-label="Title" value={title} onChange={(event) => setTitle(event.target.value)} />
      {status === "blocked" && <p role="alert">Unsaved <Button onClick={proceed}>Leave</Button> <Button onClick={reset}>Stay</Button></p>}
    </>
  );
}

addEventListener("message", ({ data }) => data === "mend" && (fails = false));
`;

interface Opened {
  org: Org;
  siteId: string;
  app: FrameLocator;
  problems: string[];
  heading(text: string): Promise<void>;
  address(path: string): Promise<void>;
}

async function open(page: Page, url: string, at = "/"): Promise<Opened> {
  const org = await bootstrapOrg(url, "Router");
  const siteId = await createSite(org, "tasks");
  await deploySiteFiles(org, siteId, { "flamingo.jsonc": "{}", "flamingo.rules": "match /tasks/{id} { allow read, write: if true; }", "site/app.jsx": APP_JSX });
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => message.type() === "error" && problems.push(message.text()));
  await signInToSite(page, org, siteId);
  await page.goto(siteUrl(org, siteId, at));
  const app = page.frameLocator("#flamingo-site");
  return {
    org,
    siteId,
    app,
    problems,
    heading: (text) => expect(app.getByRole("heading", { level: 1 })).toHaveText(text),
    // The browser's, the router's and what `flamingo/react` says are one.
    async address(path) {
      await expect(page).toHaveURL(siteUrl(org, siteId, path));
      await expect(app.getByTestId("address")).toHaveText(path);
    },
  };
}

test("a router follows links, calls, Back and Forward, and answers an address opened by itself", async ({ page, flamingo }) => {
  const { app, problems, heading, address } = await open(page, flamingo.url, "/tasks/7");
  await heading("Task 7");
  await expect(app.getByRole("button", { name: "Go back" })).toHaveCount(0);

  await app.getByRole("button", { name: "Clicked 0" }).click();
  await app.getByRole("link", { name: "Task a b" }).click();
  await heading("Task a b");
  await address("/tasks/a%20b");
  await app.getByRole("link", { name: "Plain link" }).click();
  await heading("Task plain");
  await app.getByRole("button", { name: "site.navigate" }).click();
  await heading("Task called");
  await address("/tasks/called");
  await app.getByRole("link", { name: "Tasks" }).click();
  await heading("Page 1");
  await app.getByRole("button", { name: "Next page" }).click();
  await heading("Page 2");
  await address("/tasks?page=2");

  for (const [text, path] of [["Page 1", "/tasks?page=1"], ["Task called", "/tasks/called"], ["Task plain", "/tasks/plain"], ["Task a b", "/tasks/a%20b"], ["Task 7", "/tasks/7"]] as const) {
    await page.goBack();
    await heading(text);
    await address(path);
  }
  await page.goForward();
  await heading("Task a b");
  await app.getByRole("button", { name: "Go back" }).click();
  await heading("Task 7");
  // All of it in one document.
  await expect(app.getByRole("button", { name: "Clicked 1" })).toBeVisible();

  await page.goForward();
  await page.reload();
  await heading("Task a b");
  await page.goBack();
  await heading("Task 7");
  expect(problems).toEqual([]);
});

test("a router puts a page back to where it was scrolled, and starts a new one at its top", async ({ page, flamingo }) => {
  const { app, heading } = await open(page, flamingo.url, "/tasks");
  const scrolled = () => app.locator("html").evaluate((html) => html.scrollTop);
  await app.getByRole("link", { name: "The last task" }).click();
  await heading("Task last");
  expect(await scrolled()).toBe(0);
  await page.goBack();
  await heading("Page 1");
  await expect.poll(scrolled).toBeGreaterThan(1000);
});

test("a router asks before unsaved work is left, by link and by Back", async ({ page, flamingo }) => {
  const { app, heading, address } = await open(page, flamingo.url, "/");
  await app.getByRole("link", { name: "Tasks" }).click();
  await heading("Page 1");
  await app.getByRole("link", { name: "New" }).click();
  await heading("New task");
  await app.getByRole("textbox", { name: "Title" }).fill("Paint");
  await app.getByRole("link", { name: "Home" }).click();
  await app.getByRole("button", { name: "Stay" }).click();
  await heading("New task");
  await address("/new");
  await expect(app.getByRole("textbox", { name: "Title" })).toHaveValue("Paint");

  await page.goBack();
  await app.getByRole("button", { name: "Stay" }).click();
  await address("/new");
  await page.goBack();
  await app.getByRole("button", { name: "Leave" }).click();
  await heading("Page 1");
  await address("/tasks?page=1");
});

test("an address without a page says so, and an error is the app's, to be tried again", async ({ page, flamingo }) => {
  const { org, siteId, app, heading } = await open(page, flamingo.url, "/");
  await app.getByRole("link", { name: "Nowhere" }).click();
  await expect(app.getByText("There is no page here")).toBeVisible();
  await app.getByRole("link", { name: "Go to the start" }).click();
  await heading("Home");

  await page.goto(siteUrl(org, siteId, "/broken"));
  await expect(app.getByText("It broke")).toBeVisible();
  await page.frames().at(-1)!.evaluate(() => window.postMessage("mend", "*"));
  await app.getByRole("button", { name: /again/i }).click();
  await heading("Mended");
});

test("live queries go on while a router runs through many pages", async ({ page, flamingo }) => {
  const { org, siteId, app, problems, heading } = await open(page, flamingo.url);
  const live = app.getByTestId("live");
  await expect(live).toHaveText("live:");
  await app.getByRole("button", { name: "Run through 15" }).click();
  await heading("Task 14");
  await org.mcp.call("records_mutate", { siteId, operations: [{ op: "create", collection: "tasks", data: { title: "Paint" } }] });
  await expect(live).toHaveText("live: Paint");
  expect(problems).toEqual([]);
});

const ROUTES = {
  "site/routes/__root.jsx": `import { createRootRoute, Link, Outlet } from "flamingo/router";
export const Route = createRootRoute({ component: () => <><Link to="/">Tasks</Link><Outlet /></> });
`,
  "site/routes/index.jsx": `import { createFileRoute, Link } from "flamingo/router";
export const Route = createFileRoute("/")({ component: () => <><h1>Tasks</h1><Link to="/tasks/$id" params={{ id: "42" }}>Task 42</Link></> });
`,
  "site/routes/tasks.$id.jsx": `import { createFileRoute } from "flamingo/router";
export const Route = createFileRoute("/tasks/$id")({ component: Task });
function Task() {
  return <h1>Task {Route.useParams().id}</h1>;
}
`,
};

test("each file in routes/ is a page, whose code loads when somebody opens it", async ({ page, flamingo }) => {
  const org = await bootstrapOrg(flamingo.url, "File routes");
  const siteId = await createSite(org, "tasks");
  await deploySiteFiles(org, siteId, ROUTES);
  const loaded: string[] = [];
  page.on("request", (request) => loaded.push(new URL(request.url()).pathname));
  await signInToSite(page, org, siteId);
  await page.goto(siteUrl(org, siteId));
  const app = page.frameLocator("#flamingo-site");
  const heading = app.getByRole("heading", { level: 1 });
  await expect(heading).toHaveText("Tasks");
  // What the page looks like is not loaded yet, only that there is one.
  const ofTask = () => loaded.filter((path) => /\/assets\/tasks\./.test(path)).length;
  const before = ofTask();

  await app.getByRole("link", { name: "Task 42" }).click();
  await expect(heading).toHaveText("Task 42");
  expect(ofTask()).toBe(before + 1);
  await expect(page).toHaveURL(siteUrl(org, siteId, "/tasks/42"));
  await page.reload();
  await expect(heading).toHaveText("Task 42");
  await page.goBack();
  await expect(heading).toHaveText("Tasks");
});
