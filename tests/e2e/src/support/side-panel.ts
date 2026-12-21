/**
 * A page written for an app's side panel: a checklist that follows the app's look, offers its tools
 * to the app's agent and suggests a prompt. It works the same opened on its own.
 */
export const SIDE_PANEL_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Checklist</title>
  <link rel="stylesheet" href="/__flamingo/ui.css">
</head>
<body>
  <h1>Checklist</h1>
  <p id="viewer"></p>
  <p id="context"></p>
  <ul id="items"></ul>
  <form id="add"><input id="item-text" class="fl-input" aria-label="New item" placeholder="Add an item"></form>
  <button id="ask" class="fl-btn">Ask the agent to finish it</button>
  <output id="asked"></output>
  <script type="module">
    import { createSiteClient } from "/__flamingo/client.js";
    const { db, site } = await createSiteClient();
    const byId = (id) => document.getElementById(id);

    byId("viewer").textContent = "Signed in as " + (site.viewer.name ?? site.viewer.uid);
    const showContext = () => {
      byId("context").textContent = site.host.embedded
        ? "In " + site.host.context.title + " (" + site.host.appearance + ")"
        : "On its own";
    };
    showContext();
    site.host.onChange(showContext);

    const items = db.collection("items");
    items.live({ orderBy: [{ field: "createdAt", dir: "asc" }] }).subscribe(({ records }) => {
      byId("items").replaceChildren(...records.map(({ data }) => {
        const item = document.createElement("li");
        item.textContent = data.text;
        return item;
      }));
    });

    byId("add").addEventListener("submit", async (event) => {
      event.preventDefault();
      const text = byId("item-text").value.trim();
      if (!text) return;
      await items.create({ text });
      byId("add").reset();
    });

    byId("ask").addEventListener("click", () => {
      const suggested = site.host.suggestPrompt("Finish the checklist", { label: "Finish it" });
      byId("asked").textContent = suggested ? "Suggested" : "Nobody to ask";
    });

    document.modelContext.registerTool({
      name: "add_item",
      description: "Add an item to the checklist",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      execute: async ({ text }) => (await items.create({ text })).id,
    });
    document.modelContext.registerTool({
      name: "list_items",
      description: "The checklist's items",
      annotations: { readOnlyHint: true },
      execute: async () => (await items.query()).records.map(({ data }) => data.text),
    });
  </script>
</body>
</html>`;
