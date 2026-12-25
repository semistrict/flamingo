import { createSiteClient } from "/__flamingo/client.js";
import { flToast } from "/__flamingo/ui.js";

const { db, site } = await createSiteClient();
const statusEl = document.getElementById("status");
const countEl = document.getElementById("count");
const itemsEl = document.getElementById("items");
const formEl = document.getElementById("create-form");
const titleInput = document.getElementById("title-input");

statusEl.textContent = `Signed in as ${site.viewer.name ?? site.viewer.principalType}`;

const byId = new Map();
function render() {
  const records = [...byId.values()];
  countEl.textContent = `${records.length} ${records.length === 1 ? "item" : "items"}`;
  if (records.length === 0) {
    const empty = document.createElement("div");
    empty.className = "fl-empty";
    empty.textContent = "No items yet. Add your first item above.";
    itemsEl.replaceChildren(empty);
    return;
  }
  itemsEl.replaceChildren(
    ...records.map((rec) => {
      const row = document.createElement("div");
      row.className = "fl-row fl-row-between";
      row.style.padding = "8px 10px";
      row.style.borderRadius = "calc(var(--radius) - 2px)";
      row.style.border = "1px solid var(--border)";
      const title = document.createElement("span");
      title.textContent = rec.data.title ?? rec.id;
      row.appendChild(title);
      return row;
    }),
  );
}

formEl.addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = titleInput.value.trim();
  if (!title) return;
  try {
    await db.collection("items").create({ title });
    titleInput.value = "";
    flToast({ title: "Item added", variant: "success" });
  } catch (err) {
    flToast({ title: err?.message ?? "Could not add item", variant: "error" });
  }
});

db.collection("items").subscribe(
  { includeInitial: true },
  {
    onSnapshot: (records) => {
      byId.clear();
      for (const r of records) byId.set(r.id, r);
      render();
    },
    onCreate: (r) => {
      byId.set(r.id, r);
      render();
    },
    onUpdate: (r) => {
      byId.set(r.id, r);
      render();
    },
    onDelete: (r) => {
      byId.delete(r.id);
      render();
    },
  },
);
