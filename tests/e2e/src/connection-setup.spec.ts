import type { Page } from "@playwright/test";
import { createSiteInConsole, expect, test } from "./support/console.ts";
import { sitePainted } from "./support/site.ts";

/** Connecting outside services from the site that asks for them, by an admin who never opens Settings. */

const api = (name: string, host: string) =>
  JSON.stringify({ hosts: [host], paths: ["/"], methods: ["GET"], auth: { type: "connection", name } });

const FILES = {
  "flamingo.rules": "match /{path=**} { allow read, write, invoke: if true; }",
  "apis/aws.jsonc": api("aws", "s3.us-east-1.amazonaws.com"),
  "apis/aws-role.jsonc": api("aws-role", "logs.eu-west-1.amazonaws.com"),
  "apis/github.jsonc": api("github", "api.github.com"),
  "apis/billing.jsonc": api("billing", "billing.example.com"),
  "site/index.html": `<!doctype html><title>Ops board</title>
<main></main>
<script type="module">
  import { createSiteClient } from "/__flamingo/client.js";
  const { site } = await createSiteClient();
  for (const id of ["aws", "aws-role", "github", "billing"]) {
    const button = document.createElement("button");
    button.textContent = "Connect " + id;
    const state = document.createElement("output");
    state.setAttribute("aria-label", id);
    button.onclick = async () => {
      const { grantState } = await site.apis.open(id).requestAccess({ reason: "Show what is running." });
      state.textContent = grantState;
    };
    document.querySelector("main").append(button, state);
  }
</script>`,
};

async function openBoard(page: Page, baseUrl: string) {
  const { liveUrl, push } = await createSiteInConsole(page, baseUrl, "Ops board");
  await push(FILES, { message: "Ask for connections" });
  await page.goto(liveUrl);
  const site = page.frameLocator("iframe").first();
  await site.getByRole("button", { name: "Connect billing" }).waitFor();
  await sitePainted(site);
  const modal = page.locator("flamingo-access-modal");
  const form = modal.frameLocator("iframe");
  return {
    modal,
    form,
    ask: (id: string) => site.getByRole("button", { name: `Connect ${id}`, exact: true }).click(),
    approve: async (id: string) => {
      await modal.getByRole("button", { name: "Approve org connection" }).click();
      await expect(modal).toBeHidden();
      await expect(site.getByRole("status", { name: id, exact: true })).toHaveText("ready");
    },
  };
}

test("an admin connects AWS in the site's own dialog, with an access key or a role", async ({ page, flamingo }) => {
  const { modal, form, ask, approve } = await openBoard(page, flamingo.url);

  await ask("aws");
  await expect(modal.getByText("Show what is running.")).toBeVisible();
  await expect(form.getByRole("tab", { name: "Keyless (OIDC)" })).toHaveAttribute("aria-selected", "true");
  await form.getByRole("tab", { name: "Access key" }).click();
  await form.getByLabel("Access key ID").fill("ASIAIOSFODNN7EXAMPLE");
  await form.getByLabel("Secret access key", { exact: true }).fill("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY");
  await form.getByRole("button", { name: "Create and review access" }).click();
  await expect(form.getByRole("alert")).toContainText("Temporary AWS access keys");
  await form.getByLabel("Access key ID").fill("AKIAIOSFODNN7EXAMPLE");
  await form.getByRole("button", { name: "Create and review access" }).click();
  await approve("aws");

  // A role has to trust the connection first, and what to put on it is known only once it exists.
  await ask("aws-role");
  await form.getByLabel("IAM Role ARN").fill("arn:aws:iam::123456789012:role/flamingo-ops");
  await form.getByRole("button", { name: "Create and review access" }).click();
  await expect(form.getByText(/:connection:[0-9a-f-]{36}/).first()).toBeVisible();
  await expect(form.getByRole("button", { name: "Test" })).toBeVisible();
  await form.getByRole("button", { name: "Review access" }).click();
  await approve("aws-role");
});

test("an admin connects other services there too, and can change their mind", async ({ page, flamingo }) => {
  const { modal, form, ask, approve } = await openBoard(page, flamingo.url);

  // One's own token is the other way to connect GitHub, so the form comes after a choice, and leads back to it.
  await ask("github");
  const setUp = modal.getByRole("button", { name: "Set up organization connection" });
  await setUp.click();
  await form.getByRole("button", { name: "Cancel" }).click();
  await setUp.click();
  await form.getByRole("tab", { name: "API Key / Token" }).click();
  await form.getByLabel("Personal access token").fill("github_pat_example");
  await form.getByRole("button", { name: "Create and review access" }).click();
  await approve("github");

  await ask("billing");
  await setUp.click();
  await form.getByLabel("Bearer token").fill("example-token");
  // Escape leaves the form as Cancel does, from inside its frame.
  await form.getByLabel("Bearer token").press("Escape");
  await setUp.click();
  await expect(form.getByLabel("Bearer token")).toHaveValue("");
  await form.getByLabel("Bearer token").fill("example-token");
  await form.getByRole("button", { name: "Create and review access" }).click();
  await approve("billing");
});
