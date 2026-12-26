import { join } from "node:path";
import { expect, type Locator } from "@playwright/test";
import { runCli } from "./support/cli.ts";
import { test } from "./support/fixtures.ts";
import { bootstrapOrg } from "./support/flamingo.ts";
import { installTemplate, openSite, REPO } from "./support/template.ts";

/**
 * The templates as users get them: deployed with the real CLI (`flamingo deploy --create` +
 * `flamingo seed`), then used through their hosted pages in Chromium. The interactive forms
 * exercise stored bindings and the charts exercise CSV import, subscriptions and the outside API
 * bridge.
 */

test("templates/polls: deployed by the CLI, its page opens, votes, changes a vote and closes polls only through POLLS", async ({
  page,
  flamingo,
}) => {
  const org = await bootstrapOrg(flamingo.url, "Polls template");
  const siteId = await installTemplate(org, "polls");
  const { site, errors } = await openSite(page, org, siteId);

  // The seeded polls, listed by POLLS.list() (the collections themselves are shut).
  const offsite = site.locator("article", { has: site.getByRole("heading", { name: "Where should the team offsite be?" }) });
  await expect(offsite).toBeVisible();
  await expect(site.getByRole("heading", { name: "Move standup to 10:00?" })).toBeVisible();
  await expect(offsite).toContainText("0 votes");

  // Vote, then change the vote: one ballot each, totals follow.
  await offsite.getByRole("button", { name: /Kyoto/ }).click();
  await expect(offsite.getByRole("button", { name: /Kyoto/ })).toHaveAttribute("aria-pressed", "true");
  await expect(offsite).toContainText("1 vote");
  const ballot = (choice: RegExp) => offsite.getByRole("button", { name: choice }).getByLabel("Your vote");
  await expect(ballot(/Kyoto/)).toBeVisible();
  await offsite.getByRole("button", { name: /Lisbon/ }).click();
  await expect(ballot(/Lisbon/)).toBeVisible();
  await expect(ballot(/Kyoto/)).toHaveCount(0);
  await expect(offsite.getByText("1 vote", { exact: true })).toBeVisible();
  await expect(offsite.getByRole("button", { name: /Lisbon/ })).toContainText("1 · 100%");
  await expect(offsite.getByRole("button", { name: /Kyoto/ })).toContainText("0 · 0%");

  // Open a poll through the form, vote in it, and close it (whoever opened a poll may).
  await site.getByLabel("Question").fill("Ship on Friday?");
  await site.getByLabel("Choices, one per line").fill("Yes\nNo");
  // Until the end of today: the calendar opens on it.
  await site.getByRole("button", { name: /^Last day to vote/ }).click();
  await expect(site.getByRole("dialog", { name: "No end" })).toBeVisible();
  await page.keyboard.press("Enter");
  await site.getByRole("button", { name: "Open poll" }).click();
  const friday = site.locator("article", { has: site.getByRole("heading", { name: "Ship on Friday?" }) });
  await expect(friday).toBeVisible();
  await expect(site.getByLabel("Question")).toHaveValue("");
  await expect(friday).toContainText(/closes .*11:59/);
  await friday.getByRole("button", { name: /^No/ }).click();
  await expect(friday.getByRole("button", { name: /^No/ })).toHaveAttribute("aria-pressed", "true");
  await friday.getByRole("button", { name: "Close poll" }).click();
  await expect(friday).toContainText("closed");
  await expect(friday.getByRole("button", { name: /^Yes/ })).toBeDisabled();
  await expect(friday.getByRole("button", { name: "Close poll" })).toHaveCount(0);

  // A poll needs two choices: the page shows why the binding refuses.
  await site.getByLabel("Question").fill("Only one?");
  await site.getByLabel("Choices, one per line").fill("Yes");
  await site.getByRole("button", { name: "Open poll" }).click();
  await expect(site.getByText(/2 to 10 choices/).first()).toBeVisible();

  // An agent sees the same totals through the same binding.
  const run = await org.mcp.call<{ result: unknown }>("code_execute", {
    siteId,
    code: `export default (env) => env.POLLS.poll("offsite").results()`,
  });
  expect(errors).toEqual([]);
  expect(run.result).toMatchObject({
    results: [
      { choice: "Lisbon", votes: 1 },
      { choice: "Kyoto", votes: 0 },
      { choice: "Mexico City", votes: 0 },
    ],
    ballots: 1,
    open: true,
  });

  // The agent votes too: the open page shows it at once, pushed by POLLS (no reload, no polling).
  await org.mcp.call("code_execute", { siteId, code: `export default (env) => env.POLLS.poll("offsite").vote("Kyoto")` });
  await expect(offsite.getByRole("button", { name: /Kyoto/ })).toContainText("1 · 50%");
  await expect(offsite.getByRole("button", { name: /Lisbon/ })).toContainText("1 · 50%");
  await expect(ballot(/Lisbon/)).toBeVisible();
  expect(errors).toEqual([]);
});

test("templates/board: deployed by the CLI, its page posts, replies, reacts, labels, finds and works a task through BOARD", async ({
  page,
  flamingo,
}) => {
  const org = await bootstrapOrg(flamingo.url, "Board template");
  const siteId = await installTemplate(org, "board");
  const { site, errors } = await openSite(page, org, siteId);

  // Everyone's latest, with what the seed brings.
  const activity = site.getByRole("region", { name: "Activity" });
  await expect(activity).toContainText("www@a1b2c3 is live");
  await expect(activity.getByRole("status")).toHaveText("live");

  // A first post makes its channel.
  await activity.getByLabel("Channel", { exact: true }).fill("release/notes");
  const start = activity.getByLabel("Start a thread");
  await start.fill("**Version 2** is out");
  await start.press("Enter");
  const channels = site.getByRole("navigation", { name: "Board" });
  await channels.getByRole("link", { name: "#notes" }).click();
  const channel = site.getByRole("region", { name: "#release/notes" });
  const post = channel.locator("[data-message]", { hasText: "Version 2 is out" });
  await expect(post.locator("strong", { hasText: "Version 2" })).toBeVisible();

  await post.hover();
  await post.getByRole("button", { name: "React" }).click();
  await site.getByRole("button", { name: "tada" }).click();
  await expect(post.getByRole("button", { name: "🎉 1" })).toHaveAttribute("aria-pressed", "true");

  await post.hover();
  await post.getByRole("button", { name: "More" }).click();
  await site.getByRole("menuitem", { name: "Label…" }).click();
  await post.getByRole("textbox", { name: "Labels" }).fill("status=draft");
  await post.getByRole("button", { name: "Save" }).click();
  await expect(post.getByRole("link", { name: "status=draft" })).toBeVisible();

  // A thread, which becomes a task, which is claimed and completed.
  await post.hover();
  await post.getByRole("button", { name: "More" }).click();
  await site.getByRole("menuitem", { name: "Make it a task" }).click();
  const thread = site.getByRole("complementary", { name: "Thread" });
  await thread.getByLabel("Reply to thread").fill("Proofreading");
  await thread.getByRole("button", { name: "send", exact: true }).click();
  await expect(thread.getByRole("heading", { name: "1 reply" })).toBeVisible();
  await thread.getByRole("button", { name: "Claim" }).click();
  await thread.getByRole("button", { name: "Complete" }).click();
  await thread.getByRole("textbox", { name: "Complete" }).fill("Read twice, sent");
  await thread.locator("form").getByRole("button", { name: "Complete" }).click();
  await expect(thread.locator("[data-state=completed]")).toBeVisible();
  await expect(thread.locator("[data-message]", { hasText: "Read twice, sent" })).toBeVisible();
  await thread.getByRole("button", { name: "Close thread" }).click();

  // Found by label from everywhere, replies included; the address says so, and survives a reload.
  await post.getByRole("link", { name: "status=draft" }).click();
  await expect(channel.locator("[data-message]")).toHaveCount(3);
  await page.reload();
  await expect(channel.locator("[data-message]")).toHaveCount(3);
  await expect(page).toHaveURL(/\/channels\/release%2Fnotes\?find=status%3Ddraft$/);

  // What is typed quickly is found whole. A thread stays open from view to view, until it is closed.
  await channel.getByLabel("Find messages").press("End");
  await channel.getByLabel("Find messages").pressSequentially(" out");
  await expect(channel.getByLabel("Find messages")).toHaveValue("status=draft out");
  await expect(page).toHaveURL(/find=status%3Ddraft\+out$/);
  await channels.getByRole("link", { name: "release/" }).click();
  const under = site.getByRole("region", { name: "#release/" });
  await under.getByRole("link", { name: "completed" }).click();
  await expect(thread).toBeVisible();
  await channels.getByRole("link", { name: "inbox" }).click();
  await expect(site.getByRole("region", { name: "Inbox" })).toBeVisible();
  await expect(thread.locator("[data-message]", { hasText: "Read twice, sent" })).toBeVisible();
  await thread.getByRole("button", { name: "Close thread" }).click();
  await expect(thread).toHaveCount(0);

  // A scheduled post is sent on time, once.
  await channels.getByRole("link", { name: "#deploys" }).click();
  const deploys = site.getByRole("region", { name: "#deploys" });
  await deploys.getByRole("button", { name: "Send later" }).click();
  await deploys.getByPlaceholder("10m, every 1d").fill("2s");
  await deploys.getByLabel("Start a thread").fill("Deploying in a moment");
  await deploys.getByRole("button", { name: "send", exact: true }).click();
  await expect(deploys.locator("[data-message]", { hasText: "Deploying in a moment" })).toHaveCount(1);

  // The seeded plan, under tasks.
  await channels.getByRole("link", { name: "tasks" }).click();
  const tasks = site.getByRole("region", { name: "Tasks" });
  await expect(tasks.locator("[data-task]", { hasText: "Guard the empty upload list" })).toContainText("ready");
  await expect(tasks.locator("[data-task]", { hasText: "Announce the new uploader" })).toContainText("waiting");

  expect(errors).toEqual([]);
});

test("templates/issue-tracker: deployed by the CLI, its page files, edits, moves, comments on and deletes issues through TRACKER", async ({
  page,
  flamingo,
}) => {
  const org = await bootstrapOrg(flamingo.url, "Issue tracker template");
  const siteId = await installTemplate(org, "issue-tracker");
  const { site, errors } = await openSite(page, org, siteId);

  // The seeded issues, live.
  const row = (identifier: string) => site.getByRole("article", { name: identifier, exact: true });
  await expect(row("ENG-101")).toBeVisible();
  await expect(row("ENG-104")).toBeVisible();

  // File an issue: the binding mints its identifier (the team's next number) and opens it.
  await site.getByRole("button", { name: "New Issue", exact: true }).click();
  await site.getByPlaceholder("Issue title").fill("Page files through TRACKER");
  const choose = async (within: Locator, field: string, option: string) => {
    await within.getByRole("combobox", { name: field }).click();
    await site.getByRole("option", { name: option }).click();
  };
  await choose(site.getByRole("dialog", { name: "New Issue" }), "Team", "Engineering");
  await site.getByRole("button", { name: "Create Issue" }).click();
  const drawer = site.getByRole("complementary", { name: "Issue details" });
  await expect(drawer.getByText("ENG-110", { exact: true })).toBeVisible();
  await expect(row("ENG-110")).toContainText("Page files through TRACKER");

  // Its address leads to it.
  await expect(page).toHaveURL(/\/issues\/ENG-110$/);
  await page.goto(`${page.url()}?viewAs=member`);
  await expect(drawer.getByText("ENG-110", { exact: true })).toBeVisible();

  // Edit it in the drawer: status and priority go through Issue.edit().
  const status = drawer.getByRole("combobox", { name: "Status" });
  const priority = drawer.getByRole("combobox", { name: "Priority" });
  await choose(drawer, "Status", "In Progress");
  await expect(status).toContainText("In Progress");
  await choose(drawer, "Priority", "Urgent");
  await expect(priority).toContainText("Urgent");

  // It is assigned to whoever filed it, a person of the organization, and can be anyone's.
  const assignee = drawer.getByRole("combobox", { name: "Assignee" });
  await expect(assignee).toHaveValue("Owner");
  await drawer.getByRole("button", { name: "Clear" }).click();
  await expect(row("ENG-110").getByRole("img", { name: "Owner" })).toHaveCount(0);
  await choose(drawer, "Assignee", "Owner");
  await expect(row("ENG-110").getByRole("img", { name: "Owner" })).toBeVisible();

  // Comment: the binding signs it with who wrote it.
  await drawer.getByPlaceholder(/Write a comment/).fill("Filed from the page");
  await drawer.getByRole("button", { name: "Comment" }).click();
  const comment = drawer.getByRole("article");
  await expect(comment).toHaveCount(1);
  await expect(comment).toContainText("Filed from the page");
  await expect(comment.locator(".fl-user-name")).toHaveText("Owner");

  // Moving from the row's status button advances it (in progress → in review).
  await row("ENG-110").getByTitle(/click to advance/).click();
  await expect(status).toContainText("In Review");

  // On the board, moving its card to the column before does the same, here by keyboard.
  await site.getByRole("tab", { name: "Board" }).click();
  await site.getByRole("listitem").filter({ hasText: "ENG-110" }).getByRole("button", { name: "Move" }).focus();
  for (const [key, heard] of [["Space", /^Picked up/], ["ArrowLeft", /^In Progress, /], ["Space", /^Dropped\. In Progress, /]] as const) {
    await page.keyboard.press(key);
    await expect(site.getByRole("status").filter({ hasText: heard })).toHaveCount(1);
  }
  await expect(status).toContainText("In Progress");
  await expect(site.getByRole("region", { name: "In Progress" })).toContainText("ENG-110");
  await site.getByRole("tab", { name: "List" }).click();

  // Closing someone else's issue is the binding's call: it refuses (the viewer is no lead), and the
  // page shows why.
  await row("ENG-102").click();
  await expect(drawer.getByText("ENG-102", { exact: true })).toBeVisible();
  await choose(drawer, "Status", "Done");
  await expect(site.locator(".fl-toast-error")).toHaveText("ENG-102 is assigned to Maya Chen: only they or a lead may close it");
  await row("ENG-110").click();
  await expect(drawer.getByText("ENG-110", { exact: true })).toBeVisible();

  // The palette finds issues by their words.
  await site.getByRole("button", { name: /^Find a command/ }).click();
  await site.getByPlaceholder(/^Type a command/).fill("contrast ratios");
  await page.keyboard.press("Enter");
  await expect(drawer.getByText("DES-102", { exact: true })).toBeVisible();
  await row("ENG-110").click();
  await expect(drawer.getByText("ENG-110", { exact: true })).toBeVisible();

  // Delete it, its comment with it (it was filed here, so deleting is allowed).
  await drawer.getByRole("button", { name: "Delete" }).click();
  await expect(row("ENG-110")).toHaveCount(0);
  await expect(drawer).toHaveCount(0);
  const comments = await org.mcp.call<{ records: unknown[] }>("records_query", {
    siteId,
    collection: "comments",
    collectionGroup: true,
  });
  expect(comments.records.filter((c) => JSON.stringify(c).includes("Filed from the page"))).toEqual([]);

  // What the page did, an agent sees through the same binding.
  const run = await org.mcp.call<{ result: unknown }>("code_execute", {
    siteId,
    code: `export default async (env) => (await env.TRACKER.search("Page files through TRACKER")).length`,
  });
  expect(run.result).toBe(0);
  expect(errors).toEqual([]);
});

test("templates/charts: a CSV file imported on the page changes every chart, and the public feed shows as numbers, a globe and a table", async ({ page, flamingo }) => {
  const org = await bootstrapOrg(flamingo.url, "Chart templates");
  const siteId = await installTemplate(org, "charts");
  const { site, errors } = await openSite(page, org, siteId);
  const totals = site.getByRole("region", { name: "Totals" });
  await expect(totals).toContainText("$585,500");
  await expect(site.getByLabel("Sales by month").first()).toBeVisible();

  // What is wrong in a file is shown, and nothing of it is stored.
  await site.getByRole("button", { name: "Import CSV" }).click();
  const choose = (csv: string) => site.getByLabel("CSV file").setInputFiles({ name: "sales.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
  await choose("month,online,retail\n2025-12,50000,30000\n2026-01,41000,many\n");
  await expect(site.getByText("1 of 2 rows need correcting in the file")).toBeVisible();
  await expect(site.getByRole("button", { name: "Import 2 months" })).toBeDisabled();

  // A month that is there gets the new numbers, and another is added.
  await choose("month,online,retail\n2025-12,50000,30000\n2026-01,41000,22000\n");
  await site.getByRole("button", { name: "Import 2 months" }).click();
  await expect(totals).toContainText("$652,500");
  await expect(site.getByRole("table", { name: "Months" }).getByRole("row").nth(1)).toContainText("2026-01");

  // The CLI imports the project's own file into the open page.
  const stdout = await runCli([
    "records", "import", join(REPO, "templates/charts/sales.csv"),
    "--collection", "sales", "--id-column", "month", "--mode", "upsert", "--site", siteId,
  ], { ...process.env, FLAMINGO_URL: org.baseUrl, FLAMINGO_TOKEN: org.token, FLAMINGO_ORG_ID: org.orgId });
  expect(JSON.parse(stdout)).toMatchObject({ created: 0, updated: 12 });
  await expect(totals).toContainText("$648,500");

  // The normal suite uses fixed data. Opt in to exercise the actual provider.
  const live = process.env.FLAMINGO_LIVE_USGS === "1";
  let strongest = 6.1;
  if (!live) {
    const generated = Date.UTC(2026, 5, 30, 12);
    const quake = (id: string, mag: number | null, place: string, coordinates: number[]) => ({
      id, properties: { mag, place, time: generated - 3_600_000, url: "https://earthquake.usgs.gov/", type: "earthquake" }, geometry: { coordinates },
    });
    await page.route("**/apis/proxy/earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_week.geojson", (route) =>
      route.fulfill({ json: {
        metadata: { generated },
        features: [quake("a", 2.5, "Nikiski, Alaska", [-151, 60, 40]), quake("b", strongest, "Fiji", [178, -18, 600]), quake("c", 4.4, "Chile", [-71, -30, 20]), quake("d", 2, "Nevada", [-117, 38, 5]), quake("e", null, "Utah", [-111, 39, 5])],
      } }),
    );
  }
  await site.getByRole("tab", { name: "Earthquakes" }).click();
  await expect(page).toHaveURL(/\/earthquakes$/);
  const list = site.getByRole("table", { name: "Earthquakes", exact: true });
  // Without a graphics card, the browser takes seconds to start drawing in 3D, more on a busy machine, and nothing of the page answers meanwhile.
  const globe = site.getByRole("figure", { name: live ? /\d+ earthquakes on a globe/ : "3 earthquakes on a globe" });
  await expect(globe).toBeVisible({ timeout: 20_000 });
  if (!live) {
    await expect(site.getByRole("region", { name: "In short" })).toContainText("6.1");
    await expect(list.getByRole("row").nth(1)).toContainText("Fiji");
    await site.getByRole("searchbox", { name: "Search places" }).fill("chile");
    await expect(list.getByRole("row")).toHaveCount(2);
    // The one that is chosen is named on the globe.
    await list.getByRole("row", { name: /Chile/ }).click();
    await expect(site.getByText("4.4 · Chile", { exact: true })).toBeVisible();
    // It has an address, where there is more about it.
    await expect(page).toHaveURL(/\/earthquakes\/c$/);
    await expect(site.getByRole("region", { name: "Chosen earthquake" })).toContainText("20 km deep");
    // What changes in the feed shows when it is asked again.
    strongest = 6.3;
    await site.getByRole("button", { name: "Reload from USGS" }).click();
    await expect(site.getByRole("region", { name: "In short" })).toContainText("6.3");
  }
  await page.setViewportSize({ width: 390, height: 820 });
  expect(await site.locator("body").evaluate((body) => body.scrollWidth <= body.clientWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test("templates/workspace-calendar: explains setup and renders a read-only agenda on mobile", async ({ page, flamingo }) => {
  const org = await bootstrapOrg(flamingo.url, "Calendar template");
  const siteId = await installTemplate(org, "workspace-calendar", false);
  await page.setViewportSize({ width: 390, height: 820 });
  const { site, errors } = await openSite(page, org, siteId);
  await expect(site.getByText(/has to allow it first/)).not.toContainText(siteId);
  await site.getByRole("button", { name: "Set up Google Calendar" }).click();
  await expect(page.locator("flamingo-access-modal")).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.locator("flamingo-access-modal")).toBeHidden();
  const week = site.getByRole("list", { name: "Next seven days" }).getByRole("listitem");
  await expect(week).toHaveCount(7);
  await expect(site.getByRole("button", { name: "Connect Google Calendar" })).toBeHidden();
  await page.route("**/apis", route => route.fulfill({ json: { apis: [
    { id: "agenda", auth: "oauth2", tokens: "viewer", connected: true, grantState: "ready", hosts: ["calendarmcp.googleapis.com"] },
  ] } }));
  // Until then the week is a sample, and says so.
  await expect(site.getByText("Sample", { exact: true })).toBeVisible();
  await expect(site.getByText("Design review")).toBeVisible();
  const today = localDay(new Date());
  let lunch = "Lunch";
  await page.route("**/apis/proxy/calendarmcp.googleapis.com/mcp/v1", async route => {
    expect(route.request().headers()["x-flamingo-api"]).toBe("agenda");
    expect(route.request().postDataJSON()).toMatchObject({ method: "tools/call", params: { name: "list_events" } });
    await route.fulfill({ json: { id: 1, result: { structuredContent: { events: [
      { start: { date: today }, summary: "Planning day" },
      { start: { dateTime: `${today}T12:00:00` }, end: { dateTime: `${today}T13:00:00` }, summary: lunch },
    ] } } } });
  });
  await site.getByRole("button", { name: "Check again" }).click();
  await expect(site.locator("article")).toHaveCount(2);
  await expect(site.locator("article").first()).toContainText("All dayPlanning day");
  await expect(site.locator("article").last()).toContainText("Lunch");
  await expect(week.first()).toContainText("Lunch");
  await expect(site.getByText("Sample", { exact: true })).toHaveCount(0);
  // What changes in the calendar shows when it is asked again.
  lunch = "Late lunch";
  await site.getByRole("button", { name: "Reload from Google Calendar" }).click();
  await expect(site.locator("article").last()).toContainText("Late lunch");
  await page.emulateMedia({ colorScheme: "dark" });
  expect(await site.locator("body").evaluate((body) => body.scrollWidth <= body.clientWidth)).toBe(true);
  expect(errors).toEqual([]);
});

/** The date on this machine's clock, such as 2026-08-25. */
const localDay = (date: Date) => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
