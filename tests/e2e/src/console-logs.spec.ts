import type { Page } from "@playwright/test";
import { createSiteInConsole, expect, signInAsColleague, test } from "./support/console.ts";

const BROKEN_PAGE = `<!doctype html><title>Bakery</title><h1>Bread</h1><script>console.error("The oven is cold")</script>`;

const entries = (page: Page) => page.getByRole("table", { name: "Log entries" }).getByRole("row");
const failures = (page: Page) => entries(page).filter({ hasText: "The oven is cold" });
const pushes = (page: Page) => entries(page).filter({ hasText: "Pushed Git refs" });

async function choose(page: Page, filter: string, option: string): Promise<void> {
  await page.getByRole("combobox", { name: filter }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

test("the Logs tab has a page's errors and the site's audit log in one list", async ({ page, flamingo }) => {
  const { consoleUrl, liveUrl, push } = await createSiteInConsole(page, flamingo.url, "Bakery");
  await page.goto(`${consoleUrl}/logs`);
  await expect(entries(page).filter({ hasText: "Created site" })).toBeVisible();

  // Both show up in the open list by themselves, the newest on top.
  await push({ "site/index.html": BROKEN_PAGE }, { message: "Open shop" });
  await expect(pushes(page)).toHaveCount(1);
  const visitor = await page.context().newPage();
  await visitor.goto(liveUrl);
  await expect(failures(page)).toHaveCount(1);
  await visitor.close();
  await expect(entries(page).nth(1)).toContainText("The oven is cold");

  // By source, with the audit log's own filters while it is on its own.
  await choose(page, "Source", "Audit");
  await expect(pushes(page)).toHaveCount(1);
  await expect(failures(page)).toHaveCount(0);
  await choose(page, "Filter by action", "Created site");
  await expect(entries(page).filter({ hasText: "Created site" })).toHaveCount(1);
  await expect(pushes(page)).toHaveCount(0);
  await choose(page, "Source", "Site");
  await expect(failures(page)).toHaveCount(1);
  await expect(entries(page).filter({ hasText: "Created site" })).toHaveCount(0);
  await choose(page, "Source", "All sources");
  await expect(pushes(page)).toHaveCount(1);

  // By level and by text.
  await page.getByRole("button", { name: "1 error" }).click();
  await expect(failures(page)).toHaveCount(1);
  await expect(pushes(page)).toHaveCount(0);
  await page.getByRole("button", { name: "1 error" }).click();
  await page.getByRole("textbox", { name: "Search messages" }).fill("pushed git");
  await expect(pushes(page)).toHaveCount(1);
  await expect(failures(page)).toHaveCount(0);

  // Pausing and following again repeats nothing.
  await page.getByRole("textbox", { name: "Search messages" }).fill("");
  await page.getByRole("button", { name: "Live", exact: true }).click();
  await page.getByRole("button", { name: "Paused" }).click();
  const again = await page.context().newPage();
  await again.goto(liveUrl);
  await expect(failures(page)).toHaveCount(2);

  // The audit log's address of before leads here.
  await page.goto(`${consoleUrl}/audit`);
  await expect(page).toHaveURL(`${flamingo.url}${consoleUrl}/logs`);
});

test("people who don't own the site see its audit log there, and nothing else", async ({
  page,
  browser,
  flamingo,
  identityProvider,
}) => {
  const { consoleUrl, liveUrl, push } = await createSiteInConsole(page, flamingo.url, "Bakery");
  await push({ "site/index.html": BROKEN_PAGE }, { message: "Open shop" });
  const access = await page.request.put("/api/console/org/default-access", {
    data: { defaultSiteAccess: "viewer" },
    headers: { Origin: flamingo.url },
  });
  expect(access.ok(), await access.text()).toBe(true);
  await page.goto(`${consoleUrl}/logs`);
  const visitor = await page.context().newPage();
  await visitor.goto(liveUrl);
  await expect(failures(page)).toHaveCount(1);

  const context = await browser.newContext({ baseURL: flamingo.url });
  const colleague = await context.newPage();
  await signInAsColleague(colleague, identityProvider);
  await colleague.goto(`${consoleUrl}/logs`);
  await expect(pushes(colleague)).toHaveCount(1);
  await expect(failures(colleague)).toHaveCount(0);
  await expect(colleague.getByRole("combobox", { name: "Source" })).toHaveCount(0);
  await expect(colleague.getByRole("alert")).toHaveCount(0);
  await context.close();
});
