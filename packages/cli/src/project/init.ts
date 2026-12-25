import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  DEFAULT_RULES_FILENAME,
  DEFAULT_SITE_DIR,
  FlamingoError,
  PROJECT_MANIFEST_FILENAME,
} from "@flamingo/protocol";
import { fileExists, findManifestPath } from "./load.ts";
import type { InitProjectOptions, InitProjectResult } from "./types.ts";

const STARTER_RULES = `// Flamingo Security Rules
// Every org member reads every document; owners write.
match /{document=**} {
  allow read: if request.auth != null && request.auth.token.flamingo.org_member == true;
}

// Example: allow signed-in org members to create/update items.
match /items/{itemId} {
  allow create, update: if request.auth != null && request.auth.token.flamingo.org_member == true;
}
`;

const STARTER_INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Flamingo App</title>
  <link rel="stylesheet" href="/__flamingo/ui.css" />
  <script type="module" src="/__flamingo/ui.js"></script>
</head>
<body>
  <main class="fl-page fl-stack" style="--fl-page-max: 44rem;">
    <header class="fl-row fl-row-between">
      <div>
        <h1 style="margin: 0; font-size: 1.5rem;">Flamingo App</h1>
        <p id="status" style="margin: 4px 0 0; color: var(--muted-foreground); font-size: 13px;">Connecting…</p>
      </div>
      <span id="count" class="fl-badge">0 items</span>
    </header>

    <section class="fl-card">
      <div class="fl-card-body fl-stack fl-stack-sm">
        <form id="create-form" class="fl-row fl-row-sm fl-row-nowrap">
          <input id="title-input" class="fl-input" placeholder="Add a new item…" required />
          <button type="submit" class="fl-btn fl-btn-primary">Add</button>
        </form>
        <div id="items" class="fl-stack fl-stack-xs"></div>
      </div>
    </section>
  </main>
  <script type="module" src="./app.js"></script>
</body>
</html>
`;

const STARTER_APP_JS = `import { createSiteClient } from "/__flamingo/client.js";
import { flToast } from "/__flamingo/ui.js";

const { db, site } = await createSiteClient();
const statusEl = document.getElementById("status");
const countEl = document.getElementById("count");
const itemsEl = document.getElementById("items");
const formEl = document.getElementById("create-form");
const titleInput = document.getElementById("title-input");

statusEl.textContent = \`Signed in as \${site.viewer.name ?? site.viewer.principalType}\`;

const byId = new Map();
function render() {
  const records = [...byId.values()];
  countEl.textContent = \`\${records.length} \${records.length === 1 ? "item" : "items"}\`;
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
`;

function runGitSilent(args: string[], cwd: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const child = spawn("git", args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "ignore", "ignore"],
    });
    child.on("error", () => resolvePromise(false));
    child.on("close", (code) => resolvePromise(code === 0));
  });
}

/** Scaffold a new Git-backed Flamingo site project directory on disk. */
export async function initProject(dir: string, options: InitProjectOptions = {}): Promise<InitProjectResult> {
  const root = resolve(dir);
  const manifestPath = join(root, PROJECT_MANIFEST_FILENAME);
  if (!options.force && (await findManifestPath(root))) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `A Flamingo manifest already exists in '${root}'. Pass --force to overwrite.`,
    );
  }

  const name = options.name ?? (basename(root) || "my-flamingo-app");
  const withSite = options.withSite !== false;

  const manifestLines = [
    "// Flamingo site project manifest (JSONC — comments and trailing commas are supported).",
    "// Run locally: npx @semistrict/flamingo dev  |  Deploy via Git: npx @semistrict/flamingo deploy --create",
    "{",
    '  "schemaVersion": 1,',
    `  "name": ${JSON.stringify(name)},`,
    '  "rules": "flamingo.rules",',
    "  // Equality-indexed fields (nothing is indexed unless declared; queries read at most 5000 documents):",
    '  // "indexedFields": [{ "match": "tasks/{taskId}", "fields": ["status"] }],',
    "  // Composite, full-text, or vector index specs:",
    '  // Ordered indexes: a query they serve reads only the page it returns, however long the list:',
    '  // "indexes": [{ "name": "latest", "collection": "tasks", "fields": [{ "field": "createdAt", "dir": "desc" }] }],',
    ...(withSite
      ? [
          '  "site": {',
          `    "dir": "${DEFAULT_SITE_DIR}",`,
          '    "spa": true,',
          '    "theme": "inherit", // "inherit" | "flamingo" | "none"',
          "  },",
        ]
      : []),
    '  // Outside APIs: drop <id>.jsonc files in apis/ or declare inline under "apis": { ... }',
    '  // "apis": "apis",',
    "  // Stored bindings: live objects sites and agents' code use as env.<NAME>",
    '  // "bindings": { "TASKS": { "description": "...", "source": "bindings/tasks.ts" } },',
    "}",
    "",
  ];

  const written: string[] = [];
  await mkdir(root, { recursive: true });
  await writeFile(manifestPath, manifestLines.join("\n"), "utf8");
  written.push(PROJECT_MANIFEST_FILENAME);

  const rulesPath = join(root, DEFAULT_RULES_FILENAME);
  if (options.force || !(await fileExists(rulesPath))) {
    await writeFile(rulesPath, STARTER_RULES, "utf8");
    written.push(DEFAULT_RULES_FILENAME);
  }

  if (withSite) {
    const siteDir = join(root, DEFAULT_SITE_DIR);
    await mkdir(siteDir, { recursive: true });
    const htmlPath = join(siteDir, "index.html");
    const jsPath = join(siteDir, "app.js");
    if (options.force || !(await fileExists(htmlPath))) {
      await writeFile(htmlPath, STARTER_INDEX_HTML, "utf8");
      written.push(`${DEFAULT_SITE_DIR}/index.html`);
    }
    if (options.force || !(await fileExists(jsPath))) {
      await writeFile(jsPath, STARTER_APP_JS, "utf8");
      written.push(`${DEFAULT_SITE_DIR}/app.js`);
    }
  }

  let gitInitialized = false;
  const alreadyGit = await runGitSilent(["rev-parse", "--is-inside-work-tree"], root);
  if (!alreadyGit) {
    gitInitialized = await runGitSilent(["init", "-b", "main"], root);
  }

  return { projectDir: root, files: written, ...(gitInitialized ? { gitInitialized: true } : {}) };
}
