import { expect, type FrameLocator, type Page } from "@playwright/test";
import { test } from "./support/fixtures.ts";
import { bootstrapOrg } from "./support/flamingo.ts";
import { installTemplate, openSite } from "./support/template.ts";
import type { WorkerProcess } from "./support/worker-process.ts";

/**
 * The templates that show what they were seeded with, or what an outside API says, in Chromium: each opens
 * without an error and shows it. Those whose pages also change records are in templates.spec.ts.
 */

async function open(page: Page, flamingo: WorkerProcess, template: string) {
  const org = await bootstrapOrg(flamingo.url, template);
  return openSite(page, org, await installTemplate(org, template));
}

/** The rows of the inventory's tab, once only those with `words` are left. */
async function searchInventory(site: FrameLocator, tab: string, words: string) {
  await site.getByRole("tab", { name: tab }).click();
  await site.getByRole("searchbox", { name: `Search ${tab}` }).fill(words);
  return site.getByRole("table", { name: tab }).locator("tbody tr");
}

test("templates/aws-ops: lists its sample inventory, searched and sorted", async ({ page, flamingo }) => {
  const { site, errors } = await open(page, flamingo, "aws-ops");
  await expect(site.getByRole("heading", { name: "Keyless AWS Ops" })).toBeVisible();
  const costs = await searchInventory(site, "Monthly Costs", "amazon");
  // The dearest first, until the viewer sorts them by name.
  await expect(costs).toContainText(["Amazon EC2", "Amazon RDS Aurora", "Amazon S3", "Amazon CloudWatch"]);
  await site.getByRole("table", { name: "Monthly Costs" }).getByRole("button", { name: "Service" }).click();
  await expect(costs).toContainText(["Amazon CloudWatch", "Amazon EC2", "Amazon RDS Aurora", "Amazon S3"]);
  expect(errors).toEqual([]);
});

test("templates/cloudflare-ops: lists its sample inventory, searched", async ({ page, flamingo }) => {
  const { site, errors } = await open(page, flamingo, "cloudflare-ops");
  await expect(await searchInventory(site, "Zones", "staging")).toContainText(["staging.acme.dev"]);
  await expect(await searchInventory(site, "Workers", "webhook")).toContainText(["webhook-dispatcher"]);
  expect(errors).toEqual([]);
});

test("templates/agent-board: shows its sample tasks by channel, takes a new one, and a reply to an agent", async ({ page, flamingo }) => {
  const { site, errors } = await open(page, flamingo, "agent-board");
  await expect(site.getByRole("region", { name: "Ready" })).toContainText("Fix OAuth token refresh race");
  // It waits for another.
  await expect(site.getByRole("region", { name: "Blocked" })).toContainText("Verify the refresh fix in staging");

  await site.getByRole("button", { name: /^Add a retry budget/ }).click();
  const details = site.getByRole("dialog", { name: "Add a retry budget to the sync worker" });
  await expect(details).toContainText("Claimed task; sketching the token bucket.");
  await details.getByLabel("Reply", { exact: true }).fill("Thanks, **go on**");
  await details.getByRole("button", { name: "Send" }).click();
  await expect(details.locator("strong", { hasText: "go on" })).toBeVisible();
  await page.keyboard.press("Escape");

  await site.getByRole("tab", { name: "QA" }).click();
  await site.getByRole("button", { name: "New task" }).click();
  await site.getByLabel("Title").fill("Check the invoices");
  await site.getByRole("button", { name: "File task" }).click();
  await expect(site.getByRole("region", { name: "Ready" }).getByRole("button")).toContainText(["Check the invoices"]);
  expect(errors).toEqual([]);
});

test("templates/explainer-doc: shows the document with its contents, diagrams and checklist", async ({ page, flamingo }) => {
  const { site, errors } = await open(page, flamingo, "explainer-doc");
  await expect(site.getByRole("heading", { level: 1 })).toContainText("Reactive LiveQuery");
  await expect(site.getByText("Confirm deterministic sequence numbers survive Durable Object hibernation")).toBeVisible();
  await expect(site.locator("figure svg[id]")).toHaveCount(3);
  // Made from the headings of document.mdx.
  await expect(site.getByRole("navigation", { name: "Table of contents" }).getByRole("link")).toHaveCount(8);
  await site.getByRole("link", { name: "Guarantees & Limits" }).click();
  await expect(site.getByRole("heading", { name: "Guarantees & Limits" })).toBeInViewport();
  expect(errors).toEqual([]);
});

test("templates/github-repo-pulse: shows its sample repository", async ({ page, flamingo }) => {
  const { site, errors } = await open(page, flamingo, "github-repo-pulse");
  await expect(site.getByText("feat(rpc): pipeline batched live-query subscriptions over MessagePort")).toBeVisible();
  expect(errors).toEqual([]);
});

test("templates/github-repo-pulse: shows a repository of the viewer, once connected", async ({ page, flamingo }) => {
  const user = { login: "ada" };
  const item = (number: number, title: string) => ({ number, title, user, labels: [{ name: "bug" }], updated_at: "2026-12-18T08:00:00Z", html_url: `https://github.com/acme/fence/issues/${number}` });
  const answers: Record<string, unknown> = {
    "/user/repos": [{ full_name: "acme/fence" }],
    "/repos/acme/fence": { default_branch: "main", stargazers_count: 7, private: true },
    "/repos/acme/fence/pulls": [{ ...item(8, "Paint it green"), draft: true }],
    "/repos/acme/fence/issues": [{ ...item(9, "The gate squeaks"), comments: 2 }],
    "/repos/acme/fence/releases": [],
    "/repos/acme/fence/stats/commit_activity": [3, 5, 4].map((total, week) => ({ week: 1_796_000_000 + week * 604_800, total })),
  };
  await page.route("**/apis", (route) =>
    route.fulfill({ json: { apis: [{ id: "github", auth: "oauth2", tokens: "viewer", connected: true, grantState: "ready", hosts: ["api.github.com"] }] } }),
  );
  await page.route("**/apis/proxy/api.github.com/**", (route) => {
    const path = new URL(route.request().url()).pathname.split("/api.github.com")[1]!;
    return route.fulfill({ json: answers[path] });
  });
  const { site, errors } = await open(page, flamingo, "github-repo-pulse");
  await expect(site.getByRole("combobox", { name: "GitHub repository" })).toHaveValue("acme/fence");
  await expect(site.getByText("Paint it green")).toBeVisible();
  await expect(site.getByText(/branch main · 7 stars · private/)).toBeVisible();
  await expect(site.getByRole("button", { name: "Connect GitHub" })).toHaveCount(0);
  await expect(site.getByRole("figure").first()).toBeVisible();
  // What changes at GitHub shows when it is asked again.
  answers["/repos/acme/fence/pulls"] = [item(10, "Paint it blue")];
  await site.getByRole("button", { name: "Reload from GitHub" }).click();
  await expect(site.getByText("Paint it blue")).toBeVisible();
  expect(errors).toEqual([]);
});

test("templates/github-desk: shows a repository of the viewer, with its commits as a chart", async ({ page, flamingo }) => {
  const repo = { full_name: "acme/fence.js", html_url: "https://github.com/acme/fence.js", description: "Paint", stargazers_count: 1, forks_count: 0, pushed_at: "2026-12-18T08:00:00Z" };
  const answers: Record<string, unknown> = {
    "/user": { login: "acme", public_repos: 1 },
    "/user/repos": [repo],
    "/search/issues": { items: [], total_count: 0 },
    "/repos/acme/fence.js": repo,
    "/repos/acme/fence.js/readme": "",
    "/repos/acme/fence.js/commits": [],
    "/repos/acme/fence.js/pulls": [],
    "/repos/acme/fence.js/issues": [],
    "/repos/acme/fence.js/stats/commit_activity": [3, 5, 4].map((total, week) => ({ week: 1_796_000_000 + week * 604_800, total })),
  };
  await page.route("**/apis/proxy/api.github.com/**", (route) => {
    const path = new URL(route.request().url()).pathname.split("/api.github.com")[1]!;
    return route.fulfill({ json: answers[path] });
  });
  const org = await bootstrapOrg(flamingo.url, "GitHub Desk template");
  const { site, errors } = await openSite(page, org, await installTemplate(org, "github-desk", false), "owner");
  await expect(site.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await site.getByRole("navigation", { name: "Repositories" }).getByRole("link", { name: "fence.js" }).click();
  await expect(site.getByText("12 commits in the last year")).toBeVisible();
  await expect(site.getByLabel("Commits by week").first()).toBeVisible();
  // Its address leads to it, though its name ends like a file's.
  await page.reload();
  await expect(site.getByText("12 commits in the last year")).toBeVisible();
  await expect(site.getByRole("navigation", { name: "Repositories" }).getByRole("link", { name: "fence.js" })).toHaveAttribute("aria-current", "page");
  await expect(site.getByRole("navigation", { name: "Desk" }).getByRole("link", { name: "Inbox" })).not.toHaveAttribute("aria-current");
  expect(errors).toEqual([]);
});
