import { test as base, expect, type BrowserContext, type FrameLocator, type Page } from "@playwright/test";
import path from "node:path";
import { startEmbedHost } from "./support/embed-host.ts";
import { OLIVE, REMY, SAM, startEmbedStack, type EmbedStack, type Panel } from "./support/embed-stack.ts";

/**
 * Hosted pages as another app's side panels (`packages/protocol/src/embed.ts`): the app is a page
 * of another site, and people sign in by clicking through Flamingo's own pages.
 */
const test = base.extend<object, { stack: EmbedStack }>({
  stack: [
    async ({}, use, workerInfo) => {
      const dir = path.join(workerInfo.project.outputDir, `.workers/embed-${workerInfo.workerIndex}`);
      const stack = await startEmbedStack({ dir });
      await use(stack);
      await stack.stop();
    },
    { scope: "worker", timeout: 120_000 },
  ],
});

/** What `embed-host.ts` keeps for each panel. */
interface HostPanel {
  messages: Record<string, unknown>[];
  states: string[];
  state: string | null;
  tools: { name: string }[];
  readies: number;
  send(message: unknown): void;
  request(message: Record<string, unknown>): Promise<Record<string, unknown>>;
}
type HostWindow = { panels: HostPanel[] };

const shell = (page: Page, n = 0) => page.frameLocator("iframe").nth(n);
const site = (page: Page, n = 0): FrameLocator => shell(page, n).frameLocator("#flamingo-site");

const read = <K extends "states" | "state" | "tools" | "messages" | "readies">(page: Page, key: K, n = 0): Promise<HostPanel[K]> =>
  page.evaluate(([k, i]) => (window as unknown as HostWindow).panels[i as number]![k as K], [key, n] as const);
const request = (page: Page, message: Record<string, unknown>, n = 0) =>
  page.evaluate(([m, i]) => (window as unknown as HostWindow).panels[i as number]!.request(m as Record<string, unknown>), [message, n] as const);
const state = (page: Page, n = 0) => expect.poll(() => read(page, "state", n), { timeout: 20_000 });

/** Sign in from a panel, through the page it opens; `person` picks themselves at the identity provider if asked to. */
async function signIn(page: Page, context: BrowserContext, person: string, { n = 0, origin = "" } = {}): Promise<void> {
  await state(page, n).toBe("sign-in");
  const opening = context.waitForEvent("page");
  await shell(page, n).getByRole("link", { name: "Sign in to Flamingo" }).click();
  const popup = await opening;
  await popup.waitForLoadState();
  const chooser = popup.getByRole("link", { name: `Continue as ${person}` });
  await chooser.or(popup.getByRole("button", { name: "Allow" })).first().waitFor();
  if (await chooser.isVisible()) await chooser.click();
  await popup.getByRole("button", { name: "Allow" }).waitFor();
  const code = await shell(page, n).locator(".code").textContent();
  await expect(popup.locator(".code")).toHaveText(code!);
  if (origin) await expect(popup.locator("code").first()).toHaveText(origin);
  await popup.getByRole("button", { name: "Allow" }).click();
  await popup.getByText("You're signed in").waitFor();
  await popup.close();
}

async function openPanel(
  page: Page,
  context: BrowserContext,
  stack: EmbedStack,
  panel: Panel,
  person: string,
  { sandboxed = false } = {},
): Promise<void> {
  await page.goto(stack.host.showing(panel.url) + (sandboxed ? "&sandbox=1" : ""));
  await signIn(page, context, person, { origin: stack.host.origin });
  await state(page).toBe("ready");
}

test("a teammate signs in from the panel once, and sees it live, in the app's look, without being able to change it", async ({
  page,
  context,
  stack,
}) => {
  const panel = await stack.createPanel("Launch checklist");
  await panel.db.collection("items").create({ text: "Write the post" });
  await openPanel(page, context, stack, panel, REMY.name);

  await expect(site(page).locator("#viewer")).toHaveText("Signed in as Remy");
  await expect(site(page).locator("#context")).toHaveText("In Plan the launch (dark)");
  await expect(site(page).locator("#items li")).toHaveText(["Write the post"]);
  await panel.db.collection("items").create({ text: "Send it" });
  await expect(site(page).locator("#items li")).toHaveText(["Write the post", "Send it"]);

  // No bar of Flamingo's own, and the app shows through.
  await expect(shell(page).locator("flamingo-shell-chrome, #flamingo-chrome")).toHaveCount(0);
  const looks = await site(page).locator("body").evaluate((body) => {
    const root = getComputedStyle(document.documentElement);
    return { body: getComputedStyle(body).backgroundColor, root: root.backgroundColor, scheme: root.colorScheme, text: getComputedStyle(body).color };
  });
  expect(looks).toEqual({ body: "rgba(0, 0, 0, 0)", root: "rgba(0, 0, 0, 0)", scheme: "dark", text: "rgb(200, 210, 220)" });

  // Remy may read, not write: the page's tool says so, and the app learns why.
  const refused = await request(page, { type: "call", name: "add_item", arguments: { text: "Sneak in" } });
  expect(refused).toMatchObject({ type: "call-result", ok: false, error: expect.stringContaining("denied by rules") });

  // Neither a reload nor another panel of the same app asks again.
  await page.goto(stack.host.showing(panel.url, (await stack.createPanel("Another")).url));
  await state(page, 0).toBe("ready");
  await state(page, 1).toBe("ready");
  expect(await read(page, "states", 0)).toEqual(["loading", "ready"]);
});

test("the app's agent uses the page's tools, and the page suggests a prompt only when clicked", async ({ page, context, stack }) => {
  const panel = await stack.createPanel("Tools");
  // In a frame the app sandboxes, too.
  await openPanel(page, context, stack, panel, OLIVE.name, { sandboxed: true });
  await expect.poll(async () => (await read(page, "tools")).map((tool) => tool.name)).toEqual(["add_item", "list_items"]);

  expect(await request(page, { type: "call", name: "add_item", arguments: { text: "From the agent" } })).toMatchObject({ ok: true });
  await expect(site(page).locator("#items li")).toHaveText(["From the agent"]);
  expect(await request(page, { type: "call", name: "list_items", arguments: {} })).toMatchObject({ ok: true, result: ["From the agent"] });

  // Whatever the app sends, it gets an answer or nothing, and the panel goes on working.
  expect(await request(page, { type: "call", name: 7 })).toMatchObject({ type: "call-result", ok: false });
  expect(await request(page, { type: "call", name: "add_item", arguments: "x" })).toMatchObject({ ok: false });
  expect(await request(page, { type: "call", name: "add_item", arguments: { text: "x".repeat(2 ** 20) } })).toMatchObject({ ok: false });
  await page.evaluate(() => {
    const { send } = (window as unknown as HostWindow).panels[0]!;
    for (const junk of [null, 7, "x", [], { type: "query", id: "q", sql: "DROP" }, { type: "theme", appearance: "blue" }]) send(junk);
  });

  expect((await read(page, "messages")).filter((message) => message.type === "suggest-prompt")).toEqual([]);
  await site(page).getByRole("button", { name: "Ask the agent" }).click();
  await expect
    .poll(async () => (await read(page, "messages")).filter((message) => message.type === "suggest-prompt"))
    .toEqual([{ type: "suggest-prompt", text: "Finish the checklist", label: "Finish it" }]);

  // The app changes its look.
  await page.evaluate(() =>
    (window as unknown as HostWindow).panels[0]!.send({ type: "theme", appearance: "light", tokens: { foreground: "rgb(1, 2, 3)" } }),
  );
  await expect(site(page).locator("#context")).toHaveText("In Plan the launch (light)");
  await expect(site(page).locator("body")).toHaveCSS("color", "rgb(1, 2, 3)");

  // Flamingo's controls take the app's tint: cream here, never pink.
  await page.evaluate(() =>
    (window as unknown as HostWindow).panels[0]!.send({
      type: "theme",
      appearance: "light",
      tokens: { background: "#f3f0e6", card: "#fbf9f2" },
    }),
  );
  await expect(site(page).locator("#item-text")).toHaveCSS("background-color", /^oklab\(0\.9\d+ -0\.000\d+ 0\.01\d+\)$/);
});

test("copying a panel gives its viewer their own, even when the page's own code is broken", async ({ page, context, stack }) => {
  const panel = await stack.createPanel("Broken", "<!doctype html><title>Broken</title><script>throw new Error('crashed')</script>");
  await panel.db.collection("items").create({ text: "Kept" });
  await openPanel(page, context, stack, panel, REMY.name);

  const copy = await request(page, { type: "clone", name: "Fork", key: "thread-2" });
  expect(copy).toMatchObject({ type: "clone-result", ok: true, url: expect.stringMatching(/\/sites\/[^/]+\/db_[^/]+\/$/) });
  expect(copy.url).not.toBe(panel.url);
  expect((await request(page, { type: "clone", name: "Fork", key: "thread-2" })).url).toBe(copy.url);
  expect(await request(page, { type: "clone", name: "Fork" })).toMatchObject({ type: "clone-result", ok: false });

  await page.goto(stack.host.showing(copy.url as string));
  await state(page).toBe("ready");
});

test("an open panel follows its files, once per push, and stays where it was", async ({ page, context, stack }) => {
  const html = (version: number) => `<!doctype html><title>V</title><h1>Version ${version}</h1><script type="module">
    import { createSiteClient } from "/__flamingo/client.js"; await createSiteClient();
    document.modelContext.registerTool({ name: "version_${version}", description: "v", execute: () => ${version} });
  </script>`;
  const panel = await stack.createPanel("Pushed", html(1));
  await openPanel(page, context, stack, panel, REMY.name);
  await expect(site(page).locator("h1")).toHaveText("Version 1");
  await expect.poll(async () => (await read(page, "tools")).map((tool) => tool.name)).toEqual(["version_1"]);

  for (const version of [2, 3, 4]) await panel.db.collection("flamingo:pages").update("home", { body: html(version) });
  await expect(site(page).locator("h1")).toHaveText("Version 4");
  await expect.poll(async () => (await read(page, "tools")).map((tool) => tool.name)).toEqual(["version_4"]);
  // One reload, by the page's frame alone: the app never saw it leave.
  const listed = (await read(page, "messages")).filter((message) => message.type === "tools") as unknown as { tools: { name: string }[] }[];
  expect(listed.flatMap((message) => message.tools.map((tool) => tool.name))).not.toContain("version_2");
  expect(await read(page, "readies")).toBe(1);
  expect(await read(page, "states")).toEqual(["loading", "sign-in", "loading", "ready"]);
});

test("access ends in an open panel when its viewer removes the app", async ({ page, context, stack }) => {
  const panel = await stack.createPanel("Revoked");
  await openPanel(page, context, stack, panel, REMY.name);
  const removed = await context.request.delete(
    `${stack.flamingo.url}/api/console/embedding-apps?origin=${encodeURIComponent(stack.host.origin)}`,
    { headers: { Origin: stack.flamingo.url } },
  );
  expect(removed.status()).toBe(200);
  await panel.db.collection("items").create({ text: "Not for Remy's panel" });
  await panel.db.collection("flamingo:pages").update("home", { title: "Changed" });
  await state(page).toBe("sign-in");
  expect(await read(page, "tools")).toEqual([]);
  expect(await request(page, { type: "clone", name: "Fork", key: "late" })).toMatchObject({ ok: false });
});

test("every app asks for itself, outsiders get nowhere, and refusing is an answer", async ({ page, context, stack, browser }) => {
  const panel = await stack.createPanel("Apart");
  await openPanel(page, context, stack, panel, REMY.name);

  const other = await startEmbedHost();
  try {
    await page.goto(other.showing(panel.url));
    // Flamingo's own cookie is there by now, and changes nothing.
    await state(page).toBe("sign-in");
    const opening = context.waitForEvent("page");
    await shell(page).getByRole("link", { name: "Sign in to Flamingo" }).click();
    const popup = await opening;
    await expect(popup.locator("code").first()).toHaveText(other.origin);
    await popup.getByRole("button", { name: "Cancel" }).click();
    await popup.getByText("Not allowed").waitFor();
    await expect(shell(page).getByText("You chose not to allow this app.")).toBeVisible();
    expect(await read(page, "state")).toBe("sign-in");
  } finally {
    await other.stop();
  }

  const elsewhere = await browser.newContext();
  const theirs = await elsewhere.newPage();
  await theirs.goto(stack.host.showing(panel.url));
  await state(theirs).toBe("sign-in");
  const opening = elsewhere.waitForEvent("page");
  await shell(theirs).getByRole("link", { name: "Sign in to Flamingo" }).click();
  const popup = await opening;
  await popup.getByRole("link", { name: `Continue as ${SAM.name}` }).click();
  await popup.getByText("You don't have access to this page").waitFor();
  await state(theirs).toBe("no-access");
  await elsewhere.close();

  await page.goto(stack.host.showing(`${stack.flamingo.url}/sites/${panel.orgId}/db_missing/`));
  await state(page).toBe("not-found");
});

test("the same page opened on its own has nobody around it, and works", async ({ page, context, stack }) => {
  const panel = await stack.createPanel("Alone");
  await page.goto(panel.url);
  await page.getByRole("link", { name: `Continue as ${OLIVE.name}` }).click();
  const alone = page.frameLocator("iframe").first();
  await expect(alone.locator("#context")).toHaveText("On its own");
  await alone.getByRole("button", { name: "Ask the agent" }).click();
  await expect(alone.locator("#asked")).toHaveText("Nobody to ask");

  // Its embed address, opened as a page, is the page.
  const tab = await context.newPage();
  await tab.goto(`${panel.url}?flamingo_embed=1`);
  await tab.waitForURL(panel.url);
  await expect(tab.frameLocator("iframe").first().locator("#context")).toHaveText("On its own");
});
