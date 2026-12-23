import { test as base, expect, type FrameLocator, type Page } from "@playwright/test";
import path from "node:path";
import type { VouchedPerson } from "./support/fake-issuer.ts";
import { signInToSite } from "./support/site.ts";
import { OLIVE, REMY, SAM, startEmbedStack, type EmbedStack, type Panel } from "./support/embed-stack.ts";

/**
 * Hosted pages as another app's side panels (`packages/protocol/src/embed.ts`): the app is a page
 * of another site, which vouches for whoever is signed in to it. Nobody ever signs in to Flamingo.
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
type HostWindow = { panels: HostPanel[]; viewer: string };

const shell = (page: Page, n = 0) => page.frameLocator("iframe").nth(n);
const site = (page: Page, n = 0): FrameLocator => shell(page, n).frameLocator("#flamingo-site");

const read = <K extends "states" | "state" | "tools" | "messages" | "readies">(page: Page, key: K, n = 0): Promise<HostPanel[K]> =>
  page.evaluate(([k, i]) => (window as unknown as HostWindow).panels[i as number]![k as K], [key, n] as const);
const request = (page: Page, message: Record<string, unknown>, n = 0) =>
  page.evaluate(([m, i]) => (window as unknown as HostWindow).panels[i as number]!.request(m as Record<string, unknown>), [message, n] as const);
const state = (page: Page, n = 0) => expect.poll(() => read(page, "state", n), { timeout: 20_000 });

/** Who is looking from now on, as far as the app is concerned (see `embed-host.ts`). */
const setViewer = (page: Page, viewer: string) =>
  page.evaluate((name) => void ((window as unknown as HostWindow).viewer = name), viewer);
const asked = async (page: Page) => (await read(page, "messages")).filter((message) => message.type === "identity-request").length;

async function openPanel(
  page: Page,
  stack: EmbedStack,
  panel: Panel,
  viewer: VouchedPerson,
  { sandboxed = false } = {},
): Promise<void> {
  await page.goto(stack.host.showing(viewer, panel.url) + (sandboxed ? "&sandbox=1" : ""));
  await state(page).toBe("ready");
}

test("a teammate sees a panel at once, live and in the app's look, without being able to change it", async ({
  page,
  stack,
}) => {
  const panel = await stack.createPanel("Launch checklist");
  await panel.db.collection("items").create({ text: "Write the post" });
  await openPanel(page, stack, panel, REMY);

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

  // The app was asked who is looking, by the id of the page's organization; no cookie of Flamingo's came of it.
  expect((await read(page, "messages")).filter((message) => message.type === "identity-request")).toEqual([
    { type: "identity-request", id: expect.any(String), organization: panel.orgId },
  ]);
  expect((await page.context().cookies()).map(({ name }) => name)).toEqual([]);
  await page.goto(stack.host.showing(REMY, panel.url, (await stack.createPanel("Another")).url));
  await state(page, 0).toBe("ready");
  await state(page, 1).toBe("ready");
  expect(await read(page, "states", 0)).toEqual(["loading", "ready"]);
});

test("the app's agent uses the page's tools, and the page suggests a prompt only when clicked", async ({ page, stack }) => {
  const panel = await stack.createPanel("Tools");
  // In a frame the app sandboxes, too.
  await openPanel(page, stack, panel, OLIVE, { sandboxed: true });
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

test("copying a panel gives its viewer their own, even when the page's own code is broken", async ({ page, stack }) => {
  const panel = await stack.createPanel("Broken", "<!doctype html><title>Broken</title><script>throw new Error('crashed')</script>");
  await panel.db.collection("items").create({ text: "Kept" });
  await openPanel(page, stack, panel, REMY);

  const copy = await request(page, { type: "clone", name: "Fork", key: "thread-2" });
  expect(copy).toMatchObject({ type: "clone-result", ok: true, url: expect.stringMatching(/\/sites\/[^/]+\/site_[^/]+\/$/) });
  expect(copy.url).not.toBe(panel.url);
  expect((await request(page, { type: "clone", name: "Fork", key: "thread-2" })).url).toBe(copy.url);
  expect(await request(page, { type: "clone", name: "Fork" })).toMatchObject({ type: "clone-result", ok: false });

  await page.goto(stack.host.showing(REMY, copy.url as string));
  await state(page).toBe("ready");
});

test("an open panel follows its files, once per push, and stays where it was", async ({ page, stack }) => {
  const html = (version: number) => `<!doctype html><title>V</title><h1>Version ${version}</h1><script type="module">
    import { createSiteClient } from "/__flamingo/client.js"; await createSiteClient();
    document.modelContext.registerTool({ name: "version_${version}", description: "v", execute: () => ${version} });
  </script>`;
  const panel = await stack.createPanel("Pushed", html(1));
  await openPanel(page, stack, panel, REMY);
  await expect(site(page).locator("h1")).toHaveText("Version 1");
  await expect.poll(async () => (await read(page, "tools")).map((tool) => tool.name)).toEqual(["version_1"]);

  for (const version of [2, 3, 4]) await panel.db.collection("flamingo:pages").update("home", { body: html(version) });
  await expect(site(page).locator("h1")).toHaveText("Version 4");
  await expect.poll(async () => (await read(page, "tools")).map((tool) => tool.name)).toEqual(["version_4"]);
  // One reload, by the page's frame alone: the app never saw it leave.
  const listed = (await read(page, "messages")).filter((message) => message.type === "tools") as unknown as { tools: { name: string }[] }[];
  expect(listed.flatMap((message) => message.tools.map((tool) => tool.name))).not.toContain("version_2");
  expect(await read(page, "readies")).toBe(1);
  expect(await read(page, "states")).toEqual(["loading", "ready"]);
});

test("an open panel goes on for hours as it is, and is covered only while nobody can say who is looking", async ({ page, stack }) => {
  const panel = await stack.createPanel("Kept open");
  await page.clock.install();
  await openPanel(page, stack, panel, OLIVE);
  await site(page).locator("#item-text").fill("Half a thought");

  // Access is renewed before it ends, unseen.
  const before = await asked(page);
  await page.clock.fastForward("11:00");
  await expect.poll(() => asked(page)).toBe(before + 1);
  await page.clock.fastForward("11:00");
  await expect.poll(() => asked(page)).toBe(before + 2);
  await panel.db.collection("items").create({ text: "Hours later" });
  await expect(site(page).locator("#items li")).toHaveText(["Hours later"]);

  // The app can't say for a while, and then does not even answer.
  await setViewer(page, "unavailable");
  await page.clock.fastForward("11:00");
  await expect.poll(() => asked(page)).toBeGreaterThan(before + 2);
  expect(await read(page, "states")).toEqual(["loading", "ready"]);
  await setViewer(page, "silent");
  await page.clock.fastForward("05:00");
  await expect(shell(page).locator("#flamingo-site")).toBeHidden();
  await page.clock.fastForward("00:11");
  await expect(shell(page).getByText("Trying again")).toBeVisible();
  await state(page).toBe("loading");
  expect(await request(page, { type: "call", name: "list_items", arguments: {} })).toMatchObject({ ok: false });

  await setViewer(page, OLIVE.name);
  await expect(async () => {
    await page.clock.fastForward("00:30");
    expect(await read(page, "state")).toBe("ready");
  }).toPass();
  // The very same page: it never loaded again.
  await expect(site(page).locator("#item-text")).toHaveValue("Half a thought");
  await expect(shell(page).locator("flamingo-embed-screen")).toHaveCount(0);
  await site(page).locator("#item-text").press("Enter");
  await expect(site(page).locator("#items li")).toHaveText(["Hours later", "Half a thought"]);
  expect(await read(page, "states")).toEqual(["loading", "ready", "loading", "ready"]);
  expect(await read(page, "readies")).toBe(1);
});

test("an open panel closes when its viewer signs out of the app or leaves, and is another's when they sign in", async ({ page, stack }) => {
  const panel = await stack.createPanel("Handed over");
  await page.clock.install();
  await openPanel(page, stack, panel, REMY);
  await expect(site(page).locator("#viewer")).toHaveText("Signed in as Remy");
  await setViewer(page, OLIVE.name);
  await page.clock.fastForward("11:00");
  await expect(site(page).locator("#viewer")).toHaveText("Signed in as Olive");

  await setViewer(page, "signed-out");
  await page.clock.fastForward("11:00");
  await state(page).toBe("sign-in");
  // Nothing of Flamingo's own: the app offers its sign-in instead.
  await expect(shell(page).locator("body")).toHaveText("");
  await expect(shell(page).locator("iframe")).toHaveCount(0);
  expect(await read(page, "tools")).toEqual([]);
  expect(await request(page, { type: "clone", name: "Fork", key: "late" })).toMatchObject({ ok: false });

  await openPanel(page, stack, panel, REMY);
  await setViewer(page, "not-member");
  await page.clock.fastForward("11:00");
  await state(page).toBe("no-access");
  await expect(shell(page).getByText("You don't have access to this page")).toBeVisible();
});

test("a panel is closed to outsiders and to whoever is not signed in to the app, and says when there is no page", async ({ page, stack }) => {
  const panel = await stack.createPanel("Apart");
  await page.goto(stack.host.showing(null, panel.url));
  await state(page).toBe("sign-in");
  await expect(shell(page).locator("body")).toHaveText("");
  await page.goto(stack.host.showing(SAM, panel.url));
  await state(page).toBe("no-access");
  // Nobody could vouch for a member of an organization from Bouncer: by its slug it is not even asked about.
  await page.goto(stack.host.showing(REMY, `${stack.flamingo.url}/s/acme/launch/`));
  await state(page).toBe("no-access");
  expect(await asked(page)).toBe(0);
  await page.goto(stack.host.showing(REMY, `${stack.flamingo.url}/sites/${panel.orgId}/site_missing/`));
  await state(page).toBe("not-found");
});

test("the same page opened on its own has nobody around it, and works", async ({ page, context, stack }) => {
  const panel = await stack.createPanel("Alone");
  await signInToSite(page, { ...panel, baseUrl: stack.flamingo.url, ownerUserId: stack.issuer.userId(OLIVE) }, panel.databaseId);
  await page.goto(panel.url);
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
