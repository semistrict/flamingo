import type { Locator, Page } from "@playwright/test";
import { createSiteInConsole, expect, test } from "./support/console.ts";

/** The Console's Source tab, by the site's owner. */

const files = (page: Page) => page.getByRole("list", { name: "Files" }).getByRole("link");
const commits = (page: Page) => page.getByRole("list", { name: "Commits" }).getByRole("link");
const codeLines = (code: Locator) => code.locator("[data-line]");
const tree = (page: Page, name: "Repository" | "Changed files") => page.getByLabel(name, { exact: true }).getByRole("treeitem");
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
  await expect(codeLines(page.getByRole("region", { name: "Contents of site/index.html" }))).toHaveText(["<h1>Soup</h1>"]);
  await page.reload();
  await expect(codeLines(page.getByRole("region", { name: "Contents of site/index.html" }))).toHaveText(["<h1>Soup</h1>"]);
  await page.goBack();
  await expect(files(page)).toHaveText([/^index\.html/]);

  // The log, and what a commit changed.
  await push({ "site/index.html": "<h1>Bread</h1>\n" }, { message: "Bread, not soup\n\nWe ran out of leeks." });
  await view(page, "Commits").click();
  await expect(commits(page)).toHaveText([/^Bread, not soup.*Deployed/, /^Add soup/]);
  await commits(page).first().click();
  await expect(page.getByText("We ran out of leeks.")).toBeVisible();
  const diff = page.getByRole("group", { name: "site/index.html" });
  await expect(diff.locator("[data-line-type=change-deletion][data-line]")).toHaveText(["<h1>Soup</h1>"]);
  await expect(diff.locator("[data-line-type=change-addition][data-line]")).toHaveText(["<h1>Bread</h1>"]);

  // The files as they were in an older commit.
  await page.goBack();
  await commits(page).filter({ hasText: "Add soup" }).click();
  await page.getByRole("link", { name: "Browse files" }).click();
  await expect(page.getByRole("combobox", { name: "Branch, tag or commit" })).toHaveText(/^commit [0-9a-f]{7}$/);
  await files(page).filter({ hasText: "site" }).click();
  await files(page).filter({ hasText: "index.html" }).click();
  await expect(codeLines(page.getByRole("region", { name: "Contents of site/index.html" }))).toHaveText(["<h1>Soup</h1>"]);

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

const SOUPS = ["leek", "onion", "tomato", "lentil", "barley", "miso", "pea", "corn", "beet", "fish", "nettle", "squash"];
const soupsModule = (first: string, last: string) =>
  [first, ...SOUPS, last].map((name) => `export const ${name} = "${name}";\n`).join("");

test("code has its language's colors, in the Console's appearance", async ({ page, flamingo }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const { consoleUrl, push } = await createSiteInConsole(page, flamingo.url, "Recipes");
  const rules = "match /soups/{soup} {\n  allow read: if resource.data.cook != null;\n}\n";
  await push({ "site/app.jsx": "export default () => <b>Leek</b>;\n", "flamingo.rules": rules }, { message: "Start" });
  const colorOf = (code: Locator, token: string) =>
    code.locator("[data-line] span").filter({ hasText: new RegExp(`^\\s*${token}\\s*$`) }).first()
      .evaluate((span) => getComputedStyle(span).color);

  await page.goto(`${consoleUrl}/source/files/site/app.jsx`);
  const jsx = page.getByRole("region", { name: "Contents of site/app.jsx" });
  await expect(codeLines(jsx)).toHaveText(["export default () => <b>Leek</b>;"]);
  await expect.poll(async () => (await colorOf(jsx, "export")) !== (await colorOf(jsx, "b"))).toBe(true);

  // The Console's appearance decides, whatever the system's is.
  await page.emulateMedia({ colorScheme: "light" });
  const background = () =>
    jsx.locator("pre").evaluate((pre) => getComputedStyle(pre).getPropertyValue("color-scheme"));
  await page.getByRole("button", { name: /^Appearance/ }).click();
  await page.getByRole("menuitemradio", { name: "Dark" }).click();
  await expect.poll(background).toBe("dark");
  const dark = await colorOf(jsx, "export");
  await page.getByRole("menuitemradio", { name: "Light" }).click();
  await expect.poll(background).toBe("light");
  expect(await colorOf(jsx, "export")).not.toBe(dark);

  // Security Rules too, in their file and on the tab of the deployed ones.
  for (const address of ["source/files/flamingo.rules", "rules"]) {
    await page.goto(`${consoleUrl}/${address}`);
    const code = page.getByRole("region", { name: "Contents of flamingo.rules" });
    await expect(codeLines(code)).toHaveText(rules.trimEnd().split("\n"));
    await expect.poll(async () => (await colorOf(code, "allow")) !== (await colorOf(code, "null"))).toBe(true);
  }
  expect(errors).toEqual([]);
});

test("trees lead to a repository's files and to a commit's, whose unchanged lines can be shown", async ({ page, flamingo }) => {
  const { consoleUrl, push } = await createSiteInConsole(page, flamingo.url, "Recipes");
  await push({ "site/js/soups.js": soupsModule("ada", "zoe"), "README.md": "# Recipes\n" }, { message: "Add soups" });
  await push({ "site/js/soups.js": soupsModule("bea", "yan"), "README.md": "# Soups\n" }, { message: "Rename cooks" });

  await page.goto(`${consoleUrl}/source`);
  await tree(page, "Repository").filter({ hasText: "README.md" }).click();
  await expect(page).toHaveURL(/\/source\/files\/README\.md$/);
  await page.getByLabel("Search files").fill("soups");
  await tree(page, "Repository").filter({ hasText: "soups.js" }).click();
  await expect(page).toHaveURL(/\/source\/files\/site\/js\/soups\.js$/);
  await expect(page.getByRole("region", { name: "Contents of site/js/soups.js" })).toContainText("bea");

  // An address opens the directories down to its file.
  await page.reload();
  await expect(tree(page, "Repository").filter({ hasText: "soups.js" })).toHaveAttribute("aria-selected", "true");

  await view(page, "Commits").click();
  await commits(page).filter({ hasText: "Rename cooks" }).click();
  await expect(tree(page, "Changed files").filter({ hasText: "soups.js" })).toBeVisible();
  const diff = page.getByRole("group", { name: "site/js/soups.js" });
  await expect(diff).not.toContainText("miso");
  await diff.getByRole("button").first().click();
  await expect(diff).toContainText("miso");
  // Nothing follows the last hunk.
  await expect(page.getByText("More unchanged context may be available").filter({ visible: true })).toHaveCount(0);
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
