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

test("templates/agent-board: shows its sample tasks", async ({ page, flamingo }) => {
  const { site, errors } = await open(page, flamingo, "agent-board");
  await expect(site.getByText("Fix OAuth token refresh race")).toBeVisible();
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

test("templates/github-desk: shows a repository of the viewer, with its commits as a chart", async ({ page, flamingo }) => {
  const repo = { full_name: "acme/fence", html_url: "https://github.com/acme/fence", description: "Paint", stargazers_count: 1, forks_count: 0, pushed_at: "2026-12-18T08:00:00Z" };
  const answers: Record<string, unknown> = {
    "/user": { login: "acme", public_repos: 1 },
    "/user/repos": [repo],
    "/search/issues": { items: [], total_count: 0 },
    "/repos/acme/fence": repo,
    "/repos/acme/fence/readme": "",
    "/repos/acme/fence/commits": [],
    "/repos/acme/fence/pulls": [],
    "/repos/acme/fence/issues": [],
    "/repos/acme/fence/stats/commit_activity": [3, 5, 4].map((total, week) => ({ week: 1_796_000_000 + week * 604_800, total })),
  };
  await page.route("**/apis/proxy/api.github.com/**", (route) => {
    const path = new URL(route.request().url()).pathname.split("/api.github.com")[1]!;
    return route.fulfill({ json: answers[path] });
  });
  const org = await bootstrapOrg(flamingo.url, "GitHub Desk template");
  const { site, errors } = await openSite(page, org, await installTemplate(org, "github-desk", false), "owner");
  await expect(site.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await site.getByRole("navigation", { name: "Repositories" }).getByRole("link", { name: "fence" }).click();
  await expect(site.getByText("12 commits in the last year")).toBeVisible();
  await expect(site.getByLabel("Commits by week").first()).toBeVisible();
  expect(errors).toEqual([]);
});
