import { createSiteInConsole, expect, test } from "./support/console.ts";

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
