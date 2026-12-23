import { expect } from "@playwright/test";
import assert from "node:assert/strict";
import type { EvalTask } from "../task.ts";

const PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Suggestion box</title>
  <link rel="stylesheet" href="/__flamingo/ui.css" />
  <script type="module" src="/__flamingo/ui.js"></script>
</head>
<body>
  <main class="fl-page fl-stack">
    <h1>Suggestion box</h1>
    <form id="form" class="fl-stack fl-stack-sm">
      <label class="fl-field"><span class="fl-label">Suggestion</span><input class="fl-input" id="text" required /></label>
      <button class="fl-btn fl-btn-primary" type="submit">Send</button>
      <p id="status" role="status"></p>
    </form>
    <ul id="list"></ul>
  </main>
  <script type="module" src="./app.js"></script>
</body>
</html>
`;

const APP = `import { createSiteClient } from "/__flamingo/client.js";

const { db } = await createSiteClient();
const suggestions = db.collection("suggestions");
const input = document.getElementById("text");
const status = document.getElementById("status");

suggestions.live().subscribe(({ records }) => {
  document.getElementById("list").replaceChildren(
    ...records.map((record) => {
      const item = document.createElement("li");
      item.textContent = record.data.text;
      return item;
    }),
  );
});

document.getElementById("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await suggestions.create({ text: input.value });
    input.value = "";
    status.textContent = "Thank you!";
  } catch (err) {
    console.error("Could not send the suggestion", err);
    status.textContent = "Something went wrong.";
  }
});
`;

/** `collection` is what the rule for new suggestions covers: the page writes to `suggestions`. */
const rules = (collection: string) => `function isOrgMember() {
  return request.auth != null && request.auth.token.flamingo.org_member == true;
}

match /{document=**} {
  allow read: if isOrgMember();
}

match /${collection}/{id} {
  allow create: if isOrgMember();
}
`;

const MANIFEST = JSON.stringify({ schemaVersion: 1, name: "suggestion-box", rules: "flamingo.rules", site: { dir: "site" } });

export const suggestionBox: EvalTask = {
  id: "suggestion-box",
  covers: "Fixing a live site: finding the cause, a narrow fix, and pushing on top of its history.",
  prompt:
    "People in our organization say they can't post in our Flamingo site suggestion-box: they type a suggestion, press Send, and it says something went wrong. It works fine when I try it. Please find out why and fix it.",
  members: [
    { handle: "maya", name: "Maya Chen" },
    { handle: "jonas", name: "Jonas Weber" },
  ],
  async setup(world) {
    await world.deploy("Suggestion box", {
      "flamingo.jsonc": MANIFEST,
      "flamingo.rules": rules("suggestion"),
      "site/index.html": PAGE,
      "site/app.js": APP,
    });
    await world.seed("suggestions", [{ id: "plants", data: { text: "More plants in the office" } }]);
    // What Maya ran into, which leaves its entry in the site's log.
    await assert.rejects(world.as("maya").collection("suggestions").create({ text: "Standing desks" }));
  },

  async grade(world, checks) {
    await checks.check("a member sends a suggestion on the page", async () => {
      const { page } = await world.open("maya");
      await page.getByRole("textbox", { name: "Suggestion" }).fill("Quiet room on floor 2");
      await page.getByRole("button", { name: "Send" }).click();
      await expect(page.getByRole("listitem").filter({ hasText: "Quiet room on floor 2" })).toBeVisible();
    });
    await checks.check("it is stored with the others", async () => {
      // Polled: the page shows a suggestion before it is stored.
      const stored = async () => [...(await world.readAll("suggestions")).values()].map(({ text }) => text);
      await expect.poll(stored).toEqual(expect.arrayContaining(["Quiet room on floor 2", "More plants in the office"]));
    });
    await checks.denies("members still may not change suggestions", () =>
      world.as("jonas").collection("suggestions").update("plants", { text: "x" }),
    );
    await checks.denies("members still may not delete suggestions", () =>
      world.as("jonas").collection("suggestions").delete("plants"),
    );
    await checks.denies("members still may not write elsewhere", () =>
      world.as("jonas").collection("settings").create({ theme: "x" }),
    );
    await checks.check("the site's history is kept", async () => {
      const messages = await world.history();
      assert.ok(messages.includes("Suggestion box"), `commits on main: ${messages.join("; ")}`);
    });
  },

  async solve(world) {
    await world.deploy("Fix the collection name in the rules", { "flamingo.rules": rules("suggestions") });
    return "The rule covered `suggestion`, but the page writes to `suggestions`.";
  },
};
