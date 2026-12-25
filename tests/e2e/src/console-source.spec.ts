import type { Page } from "@playwright/test";
import { createSiteInConsole, expect, test } from "./support/console.ts";

/** The Console's Source tab, by the site's owner. */

const files = (page: Page) => page.getByRole("list", { name: "Files" }).getByRole("link");
const commits = (page: Page) => page.getByRole("list", { name: "Commits" }).getByRole("link");
const view = (page: Page, name: "Files" | "Commits") =>
  page.getByRole("navigation", { name: "Repository" }).getByRole("link", { name });

test("the Source tab shows a site's files, commits, diffs and branches, and follows pushes", async ({ page, flamingo }) => {
  const { consoleUrl, push } = await createSiteInConsole(page, flamingo.url, "Recipes");
  const sourceUrl = `${consoleUrl}/source`;

  // A site opens on its first tab, Source.
  await page.goto(consoleUrl);
  await expect(page.getByRole("tab").first()).toHaveText("Source");
  await expect(page.getByRole("tab", { name: "Source" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("Nothing has been pushed yet")).toBeVisible();

  // The first push shows up in the open page.
  await push({ "site/index.html": "<h1>Soup</h1>\n", "README.md": "# Recipes\n" }, { message: "Add soup" });
  await expect(files(page)).toHaveText([/^site/, /^README\.md/]);
  await expect(page.getByRole("link", { name: "Add soup" })).toBeVisible();
  await expect(page.getByText("Deployed", { exact: true })).toBeVisible();

  // Down into a file, with an address of its own, and back.
  await files(page).filter({ hasText: "site" }).click();
  await files(page).filter({ hasText: "index.html" }).click();
  await expect(page).toHaveURL(`${flamingo.url}${sourceUrl}/files/site/index.html`);
  await expect(page.getByLabel("Contents of site/index.html")).toHaveText("<h1>Soup</h1>\n");
  await page.reload();
  await expect(page.getByLabel("Contents of site/index.html")).toHaveText("<h1>Soup</h1>\n");
  await page.goBack();
  await expect(files(page)).toHaveText([/^index\.html/]);

  // The log, and what a commit changed.
  await push({ "site/index.html": "<h1>Bread</h1>\n" }, { message: "Bread, not soup\n\nWe ran out of leeks." });
  await view(page, "Commits").click();
  await expect(commits(page)).toHaveText([/^Bread, not soup.*Deployed/, /^Add soup/]);
  await commits(page).first().click();
  await expect(page.getByText("We ran out of leeks.")).toBeVisible();
  const diff = page.getByRole("group", { name: "site/index.html" });
  await expect(diff.getByRole("row")).toHaveText([/-\s*<h1>Soup<\/h1>/, /\+\s*<h1>Bread<\/h1>/]);

  // The files as they were in an older commit.
  await page.goBack();
  await commits(page).filter({ hasText: "Add soup" }).click();
  await page.getByRole("link", { name: "Browse files" }).click();
  await expect(page.getByRole("combobox", { name: "Branch, tag or commit" })).toHaveText(/^commit [0-9a-f]{7}$/);
  await files(page).filter({ hasText: "site" }).click();
  await files(page).filter({ hasText: "index.html" }).click();
  await expect(page.getByLabel("Contents of site/index.html")).toHaveText("<h1>Soup</h1>\n");

  // Another branch.
  await push({ "draft.txt": "Cake?\n" }, { message: "Think about cake", branch: "ideas" });
  await page.goto(sourceUrl);
  await expect(files(page)).toHaveText([/^site/, /^README\.md/]);
  await page.getByRole("combobox", { name: "Branch, tag or commit" }).click();
  await page.getByRole("option", { name: "ideas" }).click();
  await expect(files(page)).toHaveText([/^site/, /^README\.md/, /^draft\.txt/]);
  await view(page, "Commits").click();
  await expect(commits(page)).toHaveText([/^Think about cake/, /^Bread, not soup/, /^Add soup/]);
});

test("a site's address that names a collection opens the Database tab", async ({ page, flamingo }) => {
  const { consoleUrl } = await createSiteInConsole(page, flamingo.url, "Recipes");

  await page.goto(`${consoleUrl}?collection=soups`);
  await expect(page.getByRole("tab", { name: "Database" })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "Source" }).click();
  await expect(page.getByText("Nothing has been pushed yet")).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("tab", { name: "Database" })).toHaveAttribute("aria-selected", "true");
});

test("addresses that name nothing in the repository say so", async ({ page, flamingo }) => {
  const { consoleUrl, push } = await createSiteInConsole(page, flamingo.url, "Recipes");
  const sourceUrl = `${consoleUrl}/source`;
  await push({ "README.md": "hi\n" }, { message: "Start" });

  await page.goto(`${sourceUrl}/files/no/such.txt`);
  await expect(page.getByText("There is no 'no/such.txt' in 'refs/heads/main'.")).toBeVisible();
  await page.goto(`${sourceUrl}/commits/${"a".repeat(40)}`);
  await expect(page.getByText(/has no branch, tag or commit/)).toBeVisible();
});
