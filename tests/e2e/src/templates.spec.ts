import { execFile } from "node:child_process";
import { cp, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, type FrameLocator, type Locator, type Page } from "@playwright/test";
import { runCli } from "./support/cli.ts";
import { test } from "./support/fixtures.ts";
import { bootstrapOrg, type Org } from "./support/flamingo.ts";
import { signInToSite, siteUrl } from "./support/site.ts";

/**
 * The templates as users get them: deployed with the real CLI (`flamingo deploy --create` +
 * `flamingo seed`), then used through their hosted pages in Chromium. The interactive forms
 * exercise stored bindings and the charts exercise CSV import, subscriptions and the outside API
 * bridge.
 */

const execFileAsync = promisify(execFile);
const REPO = fileURLToPath(new URL("../../../", import.meta.url));

/** Every file under `dir` with its size and modification time: what the CLI must leave alone. */
async function snapshot(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = await Promise.all(
    entries
      .filter((e) => e.isFile())
      .map(async (e) => {
        const path = join(e.parentPath, e.name);
        const s = await stat(path);
        return `${path} ${s.size} ${s.mtimeMs}`;
      }),
  );
  return files.sort();
}

/** A new site with `template` (a directory under templates/) deployed via Git by the CLI, seed included. */
async function installTemplate(org: Org, template: string, seed = true): Promise<string> {
  const dir = join(REPO, "templates", template);
  const before = await snapshot(dir);
  // A temp home and standalone Git copy so nothing of whoever runs the tests or the monorepo applies.
  const workRoot = await mkdtemp(join(tmpdir(), "flamingo-e2e-cli-"));
  const home = join(workRoot, "home");
  const projectDir = join(workRoot, template);
  const cliEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    FLAMINGO_URL: org.baseUrl,
    FLAMINGO_TOKEN: org.token,
    FLAMINGO_ORG_ID: org.orgId,
  };
  let siteId = "";
  try {
    await cp(dir, projectDir, { recursive: true });
    const git = (args: string[]) => execFileAsync("git", args, { cwd: projectDir });
    await git(["init", "-b", "main"]);
    await git(["config", "user.name", "E2E"]);
    await git(["config", "user.email", "e2e@flamingo.test"]);
    await git(["add", "-A"]);
    await git(["commit", "-m", `Initial ${template} commit`]);

    const deployOut = await runCli(["deploy", projectDir, "--create", "--name", template], cliEnv);
    const deployed = JSON.parse(deployOut) as { deployed: boolean; siteId: string };
    expect(deployed).toMatchObject({ deployed: true });
    expect(deployed.siteId.startsWith("site_")).toBe(true);
    siteId = deployed.siteId;

    if (seed) {
      const seedOut = await runCli(["seed", projectDir, "--site", siteId], cliEnv);
      expect(JSON.parse(seedOut)).toMatchObject({ siteId });
    }
  } finally {
    await rm(workRoot, { recursive: true, force: true });
  }
  // Deploying from a copy never writes into templates/.
  expect(await snapshot(dir)).toEqual(before);
  return siteId;
}

/**
 * Open the template's site as the organization's admin, viewing as a member (Security Rules apply),
 * and collect what the page and its shell log as errors (none are expected).
 */
async function openSite(page: Page, org: Org, siteId: string): Promise<{ site: FrameLocator; errors: string[] }> {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  await signInToSite(page, org, siteId, 5 * 60_000);
  await page.goto(siteUrl(org, siteId, "/?viewAs=member"));
  return { site: page.frameLocator("#flamingo-site"), errors };
}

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
  await expect(offsite).toContainText("you voted Kyoto");
  await offsite.getByRole("button", { name: /Lisbon/ }).click();
  await expect(offsite).toContainText("you voted Lisbon");
  await expect(offsite).toContainText("1 vote ·");
  await expect(offsite.getByRole("button", { name: /Lisbon/ })).toContainText("1 · 100%");
  await expect(offsite.getByRole("button", { name: /Kyoto/ })).toContainText("0 · 0%");

  // Open a poll through the form, vote in it, and close it (whoever opened a poll may).
  await site.getByLabel("Question").fill("Ship on Friday?");
  await site.getByLabel("Choices, one per line").fill("Yes\nNo");
  await site.getByRole("button", { name: "Open poll" }).click();
  const friday = site.locator("article", { has: site.getByRole("heading", { name: "Ship on Friday?" }) });
  await expect(friday).toBeVisible();
  await expect(site.getByLabel("Question")).toHaveValue("");
  await friday.getByRole("button", { name: /^No/ }).click();
  await expect(friday).toContainText("you voted No");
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
  await expect(offsite).toContainText("you voted Lisbon");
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
  await channels.getByRole("button", { name: "#notes" }).click();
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
  await expect(post.getByRole("button", { name: "status=draft" })).toBeVisible();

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
  await post.getByRole("button", { name: "status=draft" }).click();
  await expect(channel.locator("[data-message]")).toHaveCount(3);
  await page.reload();
  await expect(channel.locator("[data-message]")).toHaveCount(3);

  // A scheduled post is sent on time, once.
  await channels.getByRole("button", { name: "#deploys" }).click();
  const deploys = site.getByRole("region", { name: "#deploys" });
  await deploys.getByRole("button", { name: "Send later" }).click();
  await deploys.getByPlaceholder("10m, every 1d").fill("2s");
  await deploys.getByLabel("Start a thread").fill("Deploying in a moment");
  await deploys.getByRole("button", { name: "send", exact: true }).click();
  await expect(deploys.locator("[data-message]", { hasText: "Deploying in a moment" })).toHaveCount(1);

  // The seeded plan, under tasks.
  await channels.getByRole("button", { name: "tasks" }).click();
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
  const row = (identifier: string) => site.locator(".issue-row", { has: site.locator(".issue-id", { hasText: identifier }) });
  await expect(row("ENG-101")).toBeVisible();
  await expect(row("ENG-104")).toBeVisible();

  // File an issue: the binding mints its identifier (the team's next number) and opens it.
  await site.getByRole("button", { name: "+ New Issue" }).click();
  await site.getByPlaceholder("Issue title").fill("Page files through TRACKER");
  const choose = async (within: Locator, field: string, option: string) => {
    await within.getByRole("combobox", { name: field }).click();
    await site.getByRole("option", { name: option }).click();
  };
  await choose(site.getByRole("dialog", { name: "New Issue" }), "Team", "Engineering");
  await site.getByRole("button", { name: "Create Issue" }).click();
  const drawer = site.getByRole("complementary", { name: "Issue details" });
  await expect(drawer.locator(".issue-id")).toHaveText("ENG-110");
  await expect(row("ENG-110")).toContainText("Page files through TRACKER");

  // Edit it in the drawer: status and priority go through Issue.edit().
  const status = drawer.getByRole("combobox", { name: "Status" });
  const priority = drawer.getByRole("combobox", { name: "Priority" });
  await choose(drawer, "Status", "In Progress");
  await expect(status).toContainText("In Progress");
  await choose(drawer, "Priority", "Urgent");
  await expect(priority).toContainText("Urgent");

  // Comment: the binding signs it with who wrote it.
  await drawer.getByPlaceholder(/Write a comment/).fill("Filed from the page");
  await drawer.getByRole("button", { name: "Comment" }).click();
  const comment = drawer.locator(".comment-card");
  await expect(comment).toHaveCount(1);
  await expect(comment).toContainText("Filed from the page");
  await expect(comment.locator("strong")).toHaveText("Owner");

  // Moving from the row's status button advances it (in progress → in review).
  await row("ENG-110").locator(".status-btn").click();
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
  await expect(drawer.locator(".issue-id")).toHaveText("ENG-102");
  await choose(drawer, "Status", "Done");
  await expect(site.locator(".fl-toast-error")).toHaveText("ENG-102 is assigned to Maya Chen: only they or a lead may close it");
  await row("ENG-110").click();
  await expect(drawer.locator(".issue-id")).toHaveText("ENG-110");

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

test("templates/charts: CSV import updates the open site and the public feed uses the API bridge", async ({ page, flamingo }) => {
  const org = await bootstrapOrg(flamingo.url, "Chart templates");
  const siteId = await installTemplate(org, "charts", false);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 390, height: 820 });
  const { site, errors } = await openSite(page, org, siteId);
  await expect(site.getByRole("status")).toContainText("Import sales.csv");
  const importSales = async () => {
    const stdout = await runCli([
      "records", "import", join(REPO, "templates/charts/sales.csv"),
      "--collection", "sales", "--id-column", "month", "--mode", "upsert", "--site", siteId,
    ], { ...process.env, FLAMINGO_URL: org.baseUrl, FLAMINGO_TOKEN: org.token, FLAMINGO_ORG_ID: org.orgId });
    return JSON.parse(stdout);
  };
  expect(await importSales()).toMatchObject({ created: 12, updated: 0 });
  const total = site.locator("#total");
  await expect(total).toHaveText("$585,500");
  expect(await importSales()).toMatchObject({ created: 0, updated: 12 });
  await site.getByRole("button", { name: "Retail" }).click();
  await expect(total).toHaveText("$372,000");
  await site.getByRole("button", { name: /February 2025/ }).focus();
  await expect(site.locator("#detail")).toContainText("$20,100");
  expect(await site.locator("body").evaluate((body) => body.scrollWidth <= body.clientWidth)).toBe(true);

  // The normal suite uses a fixed clock and data. Opt in to exercise the actual provider.
  const live = process.env.FLAMINGO_LIVE_USGS === "1";
  if (!live) {
    const generated = Date.UTC(2026, 5, 30, 12);
    await page.route("**/apis/proxy/earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_week.geojson", (route) =>
      route.fulfill({ json: {
        metadata: { generated },
        features: [2.5, 3.2, 4, 5, 2, null].map((mag) => ({ properties: { time: generated - 3600000, mag, type: "earthquake" } })),
      } }),
    );
  }
  await site.getByRole("button", { name: "USGS earthquakes" }).click();
  await expect(site.locator("#source")).toContainText("USGS · Seven days");
  await expect(site.locator(".bar")).toHaveCount(8);
  expect(await site.locator("body").evaluate((body) => body.scrollWidth <= body.clientWidth)).toBe(true);
  await expect(total).toHaveText(live ? /^[1-9][\d,]*$/ : "4");
  if (!live) {
    await site.getByRole("button", { name: "5+", exact: true }).click();
    await expect(total).toHaveText("3");
  }
  await site.getByRole("button", { name: "Sales CSV" }).click();
  await expect(total).toHaveText("$372,000");
  expect(errors).toEqual([]);
});

test("templates/workspace-calendar: explains setup and renders a read-only agenda on mobile", async ({ page, flamingo }) => {
  const org = await bootstrapOrg(flamingo.url, "Calendar template");
  const siteId = await installTemplate(org, "workspace-calendar", false);
  await page.setViewportSize({ width: 390, height: 820 });
  const { site, errors } = await openSite(page, org, siteId);
  await expect(site.getByText(/A maintainer needs to approve/)).not.toContainText(siteId);
  await site.getByRole("button", { name: "Set up Google Calendar" }).click();
  await expect(page.locator("flamingo-access-modal")).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.locator("flamingo-access-modal")).toBeHidden();
  await expect(site.locator("#week li")).toHaveCount(7);
  await expect(site.getByRole("button", { name: "Connect Google Calendar" })).toBeHidden();
  await page.route("**/apis", route => route.fulfill({ json: { apis: [
    { id: "agenda", auth: "oauth2", tokens: "viewer", connected: true, hosts: ["calendarmcp.googleapis.com"] },
  ] } }));
  await page.route("**/apis/proxy/calendarmcp.googleapis.com/mcp/v1", async route => {
    expect(route.request().headers()["x-flamingo-api"]).toBe("agenda");
    expect(route.request().postDataJSON()).toMatchObject({ method: "tools/call", params: { name: "list_events" } });
    await route.fulfill({ json: { id: 1, result: { structuredContent: { events: [
      { start: { date: "2026-08-25" }, summary: "Planning day" },
      { start: { dateTime: "2026-08-25T12:00:00" }, summary: "Lunch" },
    ] } } } });
  });
  await site.getByRole("button", { name: "Check again" }).click();
  await expect(site.locator("article")).toHaveCount(2);
  await expect(site.locator("article").first()).toContainText("All dayPlanning day");
  await expect(site.locator("article").last()).toContainText("Lunch");
  await page.emulateMedia({ colorScheme: "dark" });
  expect(await site.locator("body").evaluate((body) => body.scrollWidth <= body.clientWidth)).toBe(true);
  expect(errors).toEqual([]);
});
