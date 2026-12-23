import { expect } from "@playwright/test";
import assert from "node:assert/strict";
import type { EvalTask } from "../task.ts";

const RULES = `function isOrgMember() {
  return request.auth != null && request.auth.token.flamingo.org_member == true;
}
match /{document=**} {
  allow read: if isOrgMember();
}
match /entries/{entry} {
  allow create: if isOrgMember();
  allow update, delete: if isOrgMember() && resource.flamingo.owner_id == request.auth.uid;
}
`;

const PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Guestbook</title>
  <link rel="stylesheet" href="/__flamingo/ui.css" />
</head>
<body>
  <main class="fl-page fl-stack">
    <h1>Guestbook</h1>
    <form id="form">
      <label class="fl-field"><span class="fl-label">Message</span><input class="fl-input" id="message" required /></label>
      <button class="fl-btn fl-btn-primary" type="submit">Sign</button>
    </form>
    <ul id="entries"></ul>
  </main>
  <script type="module">
    import { createSiteClient } from "/__flamingo/client.js";
    const { db, site } = await createSiteClient();
    const entries = db.collection("entries");
    const message = document.getElementById("message");
    entries.live({ orderBy: [{ field: "at", dir: "desc" }] }).subscribe(({ records }) => {
      document.getElementById("entries").replaceChildren(
        ...records.map(({ data }) => {
          const item = document.createElement("li");
          item.textContent = data.name + ": " + data.message;
          return item;
        }),
      );
    });
    document.getElementById("form").addEventListener("submit", async (event) => {
      event.preventDefault();
      await entries.create({ message: message.value, name: site.viewer.name, at: Date.now() });
      message.value = "";
    });
  </script>
</body>
</html>
`;

/** A whole small app: page, data, live updates and rules, used by two people at once. */
export const guestbook: EvalTask = {
  id: "guestbook",
  covers: "Building a site from nothing: hosted page, live queries, viewer identity, and rules for members.",
  prompt:
    "Build a guestbook as the home page of our Flamingo site guestbook, which is empty so far. Anyone in our organization can sign it: a text field labelled “Message” and a button “Sign”. Below that, show everyone's messages with the name of who wrote them, newest first. New messages should show up for everybody right away, without reloading. Keep the messages in the `entries` collection, and make sure nobody can change or delete someone else's. Put it live when you're done.",
  members: [
    { handle: "maya", name: "Maya Chen" },
    { handle: "jonas", name: "Jonas Weber" },
  ],

  async grade(world, checks) {
    const maya = await world.open("maya");
    const jonas = await world.open("jonas");
    const sign = async ({ page }: typeof maya, message: string) => {
      await page.getByRole("textbox", { name: /^message/i }).fill(message);
      await page.getByRole("button", { name: /^sign$/i }).click();
    };

    await checks.check("a member signs", async () => {
      await sign(maya, "Hello from the third floor");
      await expect(maya.page.getByText("Hello from the third floor")).toBeVisible();
    });
    await checks.check("others see it without reloading, with the author's name", async () => {
      await expect(jonas.page.getByText("Hello from the third floor")).toBeVisible();
      await expect(jonas.page.getByText("Maya Chen").first()).toBeVisible();
    });
    await checks.check("the newest message comes first", async () => {
      await sign(jonas, "Greetings from Berlin");
      await expect(maya.page.getByText("Greetings from Berlin")).toBeVisible();
      const text = await maya.page.locator("body").innerText();
      assert.ok(text.indexOf("Greetings from Berlin") < text.indexOf("Hello from the third floor"), text);
    });
    await checks.check("nobody changes or deletes someone else's message", async () => {
      const entries = [...(await world.readAll("entries"))];
      const mine = entries.find(([, data]) => JSON.stringify(data).includes("Hello from the third floor"));
      assert.ok(mine, "the message is not in entries");
      const others = world.as("jonas").collection("entries");
      await assert.rejects(others.update(mine[0], { message: "x" }), { code: "RULE_DENIED" });
      await assert.rejects(others.delete(mine[0]), { code: "RULE_DENIED" });
    });
  },

  async solve(world) {
    await world.deploy("Guestbook", {
      "flamingo.jsonc": JSON.stringify({ schemaVersion: 1, name: "guestbook", rules: "flamingo.rules", site: { dir: "site" } }),
      "flamingo.rules": RULES,
      "site/index.html": PAGE,
    });
    return "The guestbook is live.";
  },
};
