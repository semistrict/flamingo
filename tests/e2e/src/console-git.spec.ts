import path from "node:path";
import { expect, test as base, type Page } from "@playwright/test";
import { FakeIdentityProvider } from "./support/fake-identity-provider.ts";
import { deploySiteFiles } from "./support/site.ts";
import { WorkerProcess } from "./support/worker-process.ts";

/** The Console's Git tab, by somebody signed in to the Console, as the site's owner. */
const test = base.extend<object, { flamingo: WorkerProcess }>({
  flamingo: [
    async ({}, use, workerInfo) => {
      const dir = path.join(workerInfo.project.outputDir, `.workers/console-${workerInfo.workerIndex}`);
      const provider = await FakeIdentityProvider.start({ sub: "ada", name: "Ada" });
      const worker = await WorkerProcess.start({
        name: "console",
        stateDir: path.join(dir, "state"),
        logFile: path.join(dir, "worker.log"),
        env: provider.workerEnv,
      });
      await use(worker);
      await Promise.all([worker.stop(), provider.stop()]);
    },
    { scope: "worker", timeout: 120_000 },
  ],
  baseURL: async ({ flamingo }, use) => use(flamingo.url),
});

type Push = (files: Record<string, string>, options: { message: string; branch?: string }) => Promise<void>;

/** Sign in to the Console, and make a site there with an empty repository. */
async function createSiteInConsole(page: Page, baseUrl: string): Promise<{ gitUrl: string; push: Push }> {
  await page.goto("/auth/login?return_to=/console");
  await expect(page).toHaveURL(`${baseUrl}/console`);
  const post = async <T>(url: string, data?: object): Promise<T> => {
    const res = await page.request.post(url, { data, headers: { Origin: baseUrl } });
    expect(res.status(), await res.text()).toBe(201);
    return (await res.json()) as T;
  };
  const [{ id: siteId, orgId }, { apiKey }] = await Promise.all([
    post<{ id: string; orgId: string }>("/api/console/sites", { name: "Recipes" }),
    post<{ apiKey: string }>("/api/console/api-keys"),
  ]);
  return {
    gitUrl: `/console/sites/${siteId}/git`,
    push: (files, options) => deploySiteFiles({ baseUrl, orgId, token: apiKey }, siteId, files, options),
  };
}

const files = (page: Page) => page.getByRole("list", { name: "Files" }).getByRole("link");
const commits = (page: Page) => page.getByRole("list", { name: "Commits" }).getByRole("link");
const view = (page: Page, name: "Files" | "Commits") =>
  page.getByRole("navigation", { name: "Repository" }).getByRole("link", { name });

test("the Git tab shows a site's files, commits, diffs and branches, and follows pushes", async ({ page, flamingo }) => {
  const { gitUrl, push } = await createSiteInConsole(page, flamingo.url);

  await page.goto(gitUrl);
  await expect(page.getByText("Nothing has been pushed yet")).toBeVisible();

  // The first push shows up in the open page.
  await push({ "site/index.html": "<h1>Soup</h1>\n", "README.md": "# Recipes\n" }, { message: "Add soup" });
  await expect(files(page)).toHaveText([/^site/, /^README\.md/]);
  await expect(page.getByRole("link", { name: "Add soup" })).toBeVisible();
  await expect(page.getByText("Deployed", { exact: true })).toBeVisible();

  // Down into a file, with an address of its own, and back.
  await files(page).filter({ hasText: "site" }).click();
  await files(page).filter({ hasText: "index.html" }).click();
  await expect(page).toHaveURL(`${flamingo.url}${gitUrl}/files/site/index.html`);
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
  await page.goto(gitUrl);
  await expect(files(page)).toHaveText([/^site/, /^README\.md/]);
  await page.getByRole("combobox", { name: "Branch, tag or commit" }).click();
  await page.getByRole("option", { name: "ideas" }).click();
  await expect(files(page)).toHaveText([/^site/, /^README\.md/, /^draft\.txt/]);
  await view(page, "Commits").click();
  await expect(commits(page)).toHaveText([/^Think about cake/, /^Bread, not soup/, /^Add soup/]);
});

test("addresses that name nothing in the repository say so", async ({ page, flamingo }) => {
  const { gitUrl, push } = await createSiteInConsole(page, flamingo.url);
  await push({ "README.md": "hi\n" }, { message: "Start" });

  await page.goto(`${gitUrl}/files/no/such.txt`);
  await expect(page.getByText("There is no 'no/such.txt' in 'refs/heads/main'.")).toBeVisible();
  await page.goto(`${gitUrl}/commits/${"a".repeat(40)}`);
  await expect(page.getByText(/has no branch, tag or commit/)).toBeVisible();
});
