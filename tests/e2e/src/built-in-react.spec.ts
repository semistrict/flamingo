import type { Page, Response, WebSocketRoute } from "@playwright/test";
import { triangleGlb } from "@flamingo/protocol/testing";
import { finishFilling, startFilling } from "../../../apps/cloudflare/src/sites/preview-fill.ts";
import { expect, test } from "./support/fixtures.ts";
import { bootstrapOrg, createSite, writeRecords } from "./support/flamingo.ts";
import { deploySiteFiles, signInToSite, siteUrl } from "./support/site.ts";

/**
 * An app in built-in React, from `git push` to a browser: the project holds three files, no HTML
 * and no build. What the server's side of it does in every case: `apps/cloudflare/test/site-app.test.ts`.
 */

const APP_JSX = `import { useState } from "react";
import { Badge, Button, Card, CardAction, CardContent, CardHeader, CardTitle, Input, Page, useAction, useLive, useLocation, useSite } from "flamingo/react";

export default function App() {
  const { db, site } = useSite();
  const { path } = useLocation();
  const tasks = useLive("tasks");
  const [title, setTitle] = useState("");
  const add = useAction(async () => {
    await db.collection("tasks").create({ title });
    setTitle("");
  });
  return (
    <Page>
      <title>Our tasks</title>
      <Card>
        <CardHeader>
          <CardTitle>Tasks</CardTitle>
          <CardAction><Badge>{tasks.records.length} open</Badge></CardAction>
        </CardHeader>
        <CardContent>
        <p id="route">{path}</p>
        <Input aria-label="Title" value={title} onChange={(event) => setTitle(event.target.value)} />
        <Button onClick={add.run}>Add</Button>
        <a href="/tasks/42">Task 42</a>
        <ul>{tasks.records.map((task) => <li key={task.id}>{task.data.title}</li>)}</ul>
        </CardContent>
      </Card>
    </Page>
  );
}
`;

const PROJECT = {
  "flamingo.jsonc": `{ "rules": "flamingo.rules" }`,
  "flamingo.rules": "match /tasks/{task} {\n  allow read, write: if request.auth != null;\n}\n",
  "site/app.jsx": APP_JSX,
};

/** What goes wrong in the page, or on the way to it. */
function problems(page: Page): string[] {
  const found: string[] = [];
  page.on("pageerror", (error) => found.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") found.push(message.text());
  });
  return found;
}

test("a pushed app.jsx is a page that shows records as they appear", async ({ page, flamingo }) => {
  const org = await bootstrapOrg(flamingo.url, "Built-in React");
  const siteId = await createSite(org, "tasks");
  await deploySiteFiles(org, siteId, PROJECT);
  await writeRecords(org, siteId, "tasks", [{ id: "first", data: { title: "Write it" } }]);

  const wrong = problems(page);
  const files: Response[] = [];
  page.on("response", (response) => {
    if (new URL(response.url()).pathname.startsWith("/__flamingo/react/")) files.push(response);
  });
  await signInToSite(page, org, siteId);
  await page.goto(siteUrl(org, siteId));
  const app = page.frameLocator("#flamingo-site");
  await expect(app.getByRole("listitem")).toHaveText(["Write it"]);
  await expect(app.getByRole("heading", { name: "Tasks" })).toBeVisible();
  await expect(page).toHaveTitle(/Our tasks/);

  // Written elsewhere, shown here.
  await writeRecords(org, siteId, "tasks", [{ id: "second", data: { title: "Ship it" } }]);
  await expect(app.getByRole("listitem")).toHaveText(["Write it", "Ship it"]);
  await expect(app.getByText("2 open")).toBeVisible();

  // Written here, by the page's viewer.
  await app.getByRole("textbox", { name: "Title" }).fill("Tell them");
  await app.getByRole("button", { name: "Add" }).click();
  await expect(app.getByRole("listitem").filter({ hasText: "Tell them" })).toBeVisible();
  await expect(app.getByRole("textbox", { name: "Title" })).toHaveValue("");

  expect(files.length).toBeGreaterThan(0);
  expect(new Set(files.map((file) => file.url())).size).toBe(files.length);
  for (const file of files) {
    expect(file.status(), file.url()).toBe(200);
    expect(await file.allHeaders()).toMatchObject({
      "access-control-allow-origin": "*",
      "cache-control": "public, max-age=31536000, immutable",
    });
  }
  expect(wrong).toEqual([]);
});

test("an app answers nested routes, by link and by address", async ({ page, flamingo }) => {
  const org = await bootstrapOrg(flamingo.url, "Built-in React routes");
  const siteId = await createSite(org, "tasks");
  await deploySiteFiles(org, siteId, PROJECT);

  const wrong = problems(page);
  await signInToSite(page, org, siteId);
  await page.goto(siteUrl(org, siteId));
  const app = page.frameLocator("#flamingo-site");
  await expect(app.locator("#route")).toHaveText("/");
  await app.getByRole("link", { name: "Task 42" }).click();
  await expect(app.locator("#route")).toHaveText("/tasks/42");
  await expect(page).toHaveURL(siteUrl(org, siteId, "/tasks/42"));
  await page.reload();
  await expect(app.locator("#route")).toHaveText("/tasks/42");
  expect(wrong).toEqual([]);
});

test("an app's env works again after its connection broke", async ({ page, flamingo }) => {
  const org = await bootstrapOrg(flamingo.url, "Built-in React env");
  const siteId = await createSite(org, "env");
  await deploySiteFiles(org, siteId, {
    ...PROJECT,
    "site/app.jsx": `import { useState } from "react";
import { Button, useAction, useEnv } from "flamingo/react";
export default function App() {
  const env = useEnv();
  const [count, setCount] = useState("none");
  const read = useAction(async () => setCount((await env.DB.query({ collection: "tasks" })).records.length));
  return <><Button onClick={read.run}>Read</Button><output>{count}</output></>;
}
`,
  });
  await writeRecords(org, siteId, "tasks", [{ id: "first", data: { title: "Write it" } }]);

  // The shell holds this one for the page. The page's own connection, to the shell, stays.
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/rpc$/, (socket) => {
    socket.connectToServer();
    sockets.push(socket);
  });
  await signInToSite(page, org, siteId);
  await page.goto(siteUrl(org, siteId));
  const app = page.frameLocator("#flamingo-site");
  const read = app.getByRole("button", { name: "Read" });
  await read.click();
  await expect(app.locator("output")).toHaveText("1");

  await writeRecords(org, siteId, "tasks", [{ id: "second", data: { title: "Ship it" } }]);
  const opened = sockets.length;
  await Promise.all(sockets.map((socket) => socket.close({ code: 1012 })));
  await read.click();
  await expect(app.locator(".fl-toast-error")).toContainText("The connection to Flamingo was lost. Try again.");
  await read.click();
  await expect(app.locator("output")).toHaveText("2");
  expect(sockets.length).toBeGreaterThan(opened);
});

test("site_preview fills in a field that React controls", async ({ page, flamingo }) => {
  const org = await bootstrapOrg(flamingo.url, "Built-in React preview");
  const siteId = await createSite(org, "fields");
  await deploySiteFiles(org, siteId, {
    ...PROJECT,
    "site/app.jsx": `import { useState } from "react";
export default function App() {
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const [size, setSize] = useState("s");
  return (
    <>
      <input value={text} onChange={(event) => setText(event.target.value)} />
      <textarea value={note} onChange={(event) => setNote(event.target.value)} />
      <select value={size} onChange={(event) => setSize(event.target.value)}><option>s</option><option>m</option></select>
      <p>{[text, note, size].join(" ")}</p>
    </>
  );
}
`,
  });
  await signInToSite(page, org, siteId);
  await page.goto(siteUrl(org, siteId));
  const app = page.frameLocator("#flamingo-site");
  await expect(app.locator("p")).toHaveText("s");
  // The server's browser runs these functions in the page, and types; here Playwright's does.
  for (const [selector, value] of [["input", "one"], ["textarea", "two"], ["select", "m"]] as const) {
    const field = app.locator(`#root ${selector}`);
    if (await field.evaluate(startFilling, value)) await page.keyboard.insertText(value);
    await field.evaluate(finishFilling);
  }
  await expect(app.locator("p")).toHaveText("one two m");
});

test("an app shows a 3D model from a file of its own, and reads no other", async ({ page, flamingo }) => {
  const org = await bootstrapOrg(flamingo.url, "Built-in React 3D");
  const siteId = await createSite(org, "model");
  await deploySiteFiles(org, siteId, {
    ...PROJECT,
    "site/triangle.glb": triangleGlb(),
    "site/app.jsx": `import { useState } from "react";
import { Button, useAction, useSite } from "flamingo/react";
import { Model, Scene } from "flamingo/3d";
import triangle from "./triangle.glb";

export default function App() {
  const { site } = useSite();
  const [clicks, setClicks] = useState(0);
  const other = useAction(() => site.readFile("/console"));
  return (
    <>
      <Scene aria-label="A triangle"><Model src={triangle} onClick={() => setClicks((count) => count + 1)} /></Scene>
      <output>{clicks}</output>
      <Button onClick={other.run}>Read another</Button>
    </>
  );
}
`,
  });
  await signInToSite(page, org, siteId);
  await page.goto(siteUrl(org, siteId));
  const app = page.frameLocator("#flamingo-site");
  // It is there once a click in the middle hits it.
  await expect(async () => {
    await app.locator("canvas").click();
    await expect(app.locator("output")).not.toHaveText("0", { timeout: 500 });
  }).toPass();
  await app.getByRole("button", { name: "Read another" }).click();
  await expect(app.locator(".fl-toast-error")).toContainText("site.readFile() cannot read");
});

test("a push that does not compile says where, and the site stays as it was", async ({ page, flamingo }) => {
  const org = await bootstrapOrg(flamingo.url, "Built-in React errors");
  const siteId = await createSite(org, "tasks");
  await deploySiteFiles(org, siteId, PROJECT);

  const refused = await deploySiteFiles(org, siteId, {
    "site/app.jsx": `import { list } from "./list";\nexport default () => (\n  <div><span>{list}</div>\n);\n`,
    "site/list.jsx": `import pad from "left-pad";\nexport const list = pad;\n`,
  }).then(
    () => "",
    (error: { stderr: string }) => error.stderr,
  );
  expect(refused).toMatch(/^remote: site\/app\.jsx:3:\d+: .*'span'/m);
  expect(refused).toMatch(/\[remote rejected\] HEAD -> main \(site\/app\.jsx:3:\d+: /);

  await signInToSite(page, org, siteId);
  await page.goto(siteUrl(org, siteId));
  await expect(page.frameLocator("#flamingo-site").getByRole("heading", { name: "Tasks" })).toBeVisible();
});

test("a single-page app built elsewhere loads its files on a nested route", async ({ page, flamingo }) => {
  const org = await bootstrapOrg(flamingo.url, "Built SPA");
  const siteId = await createSite(org, "spa");
  await deploySiteFiles(org, siteId, {
    ...PROJECT,
    "site/app.jsx": "",
    "flamingo.jsonc": `{ "rules": "flamingo.rules", "site": { "dir": "dist" } }`,
    "dist/index.html": `<!doctype html><title>Built</title><link rel="stylesheet" href="./assets/app.css"><p id="out"></p><script type="module" src="./assets/app.js"></script>`,
    "dist/assets/app.js": `import { text } from "./text.js"; document.querySelector("#out").textContent = text;`,
    "dist/assets/text.js": `export const text = "Loaded";`,
    "dist/assets/app.css": "#out { color: rgb(1, 2, 3) }",
  });
  await signInToSite(page, org, siteId);
  await page.goto(siteUrl(org, siteId, "/deep/er/route"));
  const out = page.frameLocator("#flamingo-site").locator("#out");
  await expect(out).toHaveText("Loaded");
  await expect(out).toHaveCSS("color", "rgb(1, 2, 3)");
});
