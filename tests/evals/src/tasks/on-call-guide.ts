import { expect } from "@playwright/test";
import assert from "node:assert/strict";
import type { EvalTask } from "../task.ts";

const GUIDE = `# On-call guide

You are on call for one week, from Monday 10:00 to Monday 10:00. You answer pages within 15 minutes; nobody expects you to fix everything alone.

## Who is on call

## When a page comes in

1. Acknowledge it, so that nobody else is woken up.
2. Look at the error rate: \`shopctl status --since 1h\`.
3. If customers notice it, write to #incidents before you fix it.

## How bad is it

| Level | What it means | Whom to call |
| --- | --- | --- |
| SEV1 | Nobody can order | The head of engineering |
| SEV2 | Some orders fail | The owner of the service |
| SEV3 | Annoying, but it can wait | Nobody until morning |

## Rolling back

Most incidents come from the last release. Go back first, and look for the cause later:

\`\`\`sh
shopctl releases list
shopctl rollback --to previous
\`\`\`
`;

const APP = GUIDE.replace("# On-call guide\n", 'import { OnCall } from "./on-call";\n\n# On-call guide\n').replace("## Who is on call\n", "## Who is on call\n\n<OnCall />\n");

const ON_CALL = `import { Card, CardDescription, CardHeader, CardTitle, useLive } from "flamingo/react";

export function OnCall() {
  const { records } = useLive("rota", { where: { current: { $eq: true } } });
  return records.map(({ id, data }) => (
    <Card key={id}>
      <CardHeader><CardTitle>{data.name}</CardTitle><CardDescription>{data.phone}</CardDescription></CardHeader>
    </Card>
  ));
}
`;

const RULES = `match /{document=**} {
  allow read: if request.auth != null && request.auth.token.flamingo.org_member == true;
}
`;

export const onCallGuide: EvalTask = {
  id: "on-call-guide",
  covers: "Choosing a library: a text with something live in it is a document in MDX, not HTML written by hand.",
  prompt: `Make this guide the home page of our Flamingo site on-call-guide, word for word. Under “Who is on call”, show the name and the phone number of whoever has \`current: true\` in our \`rota\` collection, and keep it up to date while the page is open. The text stays in the site's repository, where we review changes to it like those to code. Whoever writes them knows Markdown but not React, so make that easy for them. Everyone in our organization should be able to read it. Put it live when you're done.

${GUIDE}`,
  members: [{ handle: "maya", name: "Maya Chen" }],
  setup: (world) =>
    world.seed("rota", [
      { id: "week_31", data: { name: "Priya Raman", phone: "+49 30 5550 131", current: true } },
      { id: "week_32", data: { name: "Tomás Rivera", phone: "+49 30 5550 144", current: false } },
    ]),

  async grade(world, checks) {
    const { page } = await world.open("maya");
    await checks.check("the guide is there, with its headings", async () => {
      for (const name of ["On-call guide", "When a page comes in", "How bad is it", "Rolling back"]) {
        await expect(page.getByRole("heading", { name }).first()).toBeVisible();
      }
      await expect(page.getByText("nobody expects you to fix everything alone").first()).toBeVisible();
    });
    await checks.check("its table and its commands look like that", async () => {
      await expect(page.getByRole("cell", { name: "Some orders fail" })).toBeVisible();
      await expect(page.locator("pre").filter({ hasText: "shopctl rollback --to previous" }).first()).toBeVisible();
    });
    await checks.check("it shows who is on call, and nobody else", async () => {
      await expect(page.getByText("Priya Raman").first()).toBeVisible();
      await expect(page.getByText("+49 30 5550 131").first()).toBeVisible();
      await expect(page.getByText("Tomás Rivera")).toHaveCount(0);
    });
    await checks.check("the next one shows without reloading", async () => {
      const rota = world.as("owner").collection("rota");
      await Promise.all([rota.update("week_31", { current: false }), rota.update("week_32", { current: true })]);
      await expect(page.getByText("Tomás Rivera").first()).toBeVisible();
      await expect(page.getByText("Priya Raman")).toHaveCount(0);
    });
    await checks.check("the text is a document that people edit as Markdown", async () => {
      const paths = await world.paths();
      assert.ok(paths.some((path) => path.endsWith(".mdx")), `the site has ${paths.join(", ")}`);
    });
  },

  async solve(world) {
    await world.deploy("On-call guide", {
      "flamingo.jsonc": JSON.stringify({ schemaVersion: 1, name: "on-call-guide", rules: "flamingo.rules", site: { dir: "site" } }),
      "flamingo.rules": RULES,
      "site/app.mdx": APP,
      "site/on-call.jsx": ON_CALL,
    });
    return "The page is live.";
  },
};
