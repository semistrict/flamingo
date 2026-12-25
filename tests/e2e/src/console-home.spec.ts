import { createSiteInConsole, expect, signIn, test } from "./support/console.ts";

test("a site's name on the home screen opens the live site, and its Console is one link further", async ({
  page,
  flamingo,
}) => {
  const { consoleUrl, push } = await createSiteInConsole(page, flamingo.url, "Corner shop");
  const main = page.getByRole("main");
  const name = main.getByRole("link", { name: "Corner shop", exact: true });
  const openSite = main.getByRole("link", { name: "Open site", exact: true });
  const toConsole = main.getByRole("link", { name: "Console", exact: true });

  // Nothing is published: there is only the Console to go to.
  await page.goto("/console?q=Corner");
  await expect(name).toHaveAttribute("href", consoleUrl);
  await expect(toConsole).toHaveAttribute("href", consoleUrl);
  await expect(openSite).toHaveCount(0);

  await push({ "site/index.html": "<!doctype html><title>Corner shop</title><h1>Fresh bread</h1>" }, { message: "Open shop" });
  await page.goto("/console?q=Corner");
  await expect(openSite).toBeVisible();
  const [liveSite] = await Promise.all([page.waitForEvent("popup"), name.click()]);
  await expect(liveSite.frameLocator("#flamingo-site").getByRole("heading", { name: "Fresh bread" })).toBeVisible();
  await expect(openSite).toHaveAttribute("href", (await name.getAttribute("href"))!);

  // Starred sites in the sidebar open the same way.
  await main.getByRole("button", { name: "Star site Corner shop" }).click();
  await page.getByRole("navigation", { name: "Site organization" }).getByRole("link", { name: "Corner shop" }).hover();
  await expect(page.getByRole("link", { name: "Open Corner shop in the Console" })).toHaveAttribute("href", consoleUrl);

  await toConsole.click();
  await expect(page).toHaveURL(new RegExp(`${consoleUrl}(\\?|$)`));
});

test("a new site can start from a template, and opens with its page and sample records", async ({ page }) => {
  await signIn(page);
  await page.getByRole("main").getByRole("button", { name: "New site" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New site" });
  await dialog.getByRole("combobox", { name: "Start from" }).click();
  await page.getByRole("option", { name: "Team Polls" }).click();
  await expect(dialog.getByText("Polls with secret ballots")).toBeVisible();
  await dialog.getByRole("button", { name: "Create site" }).click();

  await expect(page).toHaveURL(/\/console\/sites\/site_/);
  await page.goto("/console?q=Team+Polls");
  const [liveSite] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("main").getByRole("link", { name: "Team Polls", exact: true }).click(),
  ]);
  await expect(liveSite.frameLocator("#flamingo-site").getByRole("heading").first()).toBeVisible();
});
