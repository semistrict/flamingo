import { expect, test } from "@playwright/test";
import {
  createPiFlamingoAgent,
  fauxAssistantMessage,
  fauxToolCall,
} from "./pi-agent.ts";

async function sealSitePreviewCookie(secret: string, payload: unknown): Promise<string> {
  const enc = new TextEncoder();
  const hash = await crypto.subtle.digest("SHA-256", enc.encode(`flamingo:site-preview\u0000${secret}`));
  const key = await crypto.subtle.importKey("raw", hash, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(payload)));
  const b64u = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
  return `${b64u(iv)}.${b64u(new Uint8Array(ct))}`;
}

/**
 * End-to-end test:
 * 1. Boots the real built Cloudflare Worker (`vite preview`) with 4 SQLite DOs + R2.
 * 2. Exchanges Agent OAuth 2.1 `client_credentials` for `/mcp`.
 * 3. Runs a real `@earendil-works/pi-durable` durable agent that creates a Database,
 *    applies Security Rules, uploads an R2 JS app bundle via `assets_upload`, writes a live
 *    HTML + JS site into `flamingo:pages`, and seeds a task via MCP.
 * 4. Opens the hosted `/sites/:tenantId/:databaseId/` URL in Playwright Chromium: the shell frames
 *    the site in a network-less sandbox, and the site renders the seeded task via `createSiteClient()`.
 * 5. Has the Pi Durable agent insert a second task via MCP while Chromium stays open,
 *    and verifies the live browser DOM updates in real time over WebSocket LiveQuery!
 */
test("Pi Durable agent builds a hosted flamingo:pages app and streams live updates to Playwright", async ({
  page,
  baseURL,
}) => {
  const url = baseURL!;

  // 1. Bootstrap Tenant + Owner + Pi Agent via live Worker
  const bootRes = await fetch(`${url}/_admin/bootstrap`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Flamingo-Platform-Secret": "e2e-secret",
    },
    body: JSON.stringify({
      tenantName: "Pi E2E Org",
      ownerName: "Ramon",
      agentName: "pi-durable-builder",
      agentScopes: ["*"],
    }),
  });
  expect(bootRes.status).toBe(201);
  const boot = (await bootRes.json()) as {
    tenantId: string;
    ownerUserId: string;
    agent: { agentId: string; clientId: string; clientSecret: string };
  };

  // 2. Exchange Agent OAuth 2.1 client_credentials at /oauth/token
  const tokRes = await fetch(`${url}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      tenant_id: boot.tenantId,
      client_id: boot.agent.clientId,
      client_secret: boot.agent.clientSecret,
    }),
  });
  expect(tokRes.status).toBe(200);
  const { access_token: oauthToken } = (await tokRes.json()) as { access_token: string };

  // 3. Spin up real @earendil-works/pi-durable agent Harness connected to Flamingo /mcp
  const agent = await createPiFlamingoAgent({ baseUrl: url, oauthToken });

  // Client-side JS bundle that Pi Durable will upload to R2 and serve from `flamingo:pages`
  const appJsSource = `
import { createSiteClient } from "/__flamingo/client.js";

const statusEl = document.getElementById("status");
const listEl = document.getElementById("tasks");
const byId = new Map();

function render() {
  listEl.innerHTML = "";
  for (const rec of byId.values()) {
    const li = document.createElement("li");
    li.dataset.taskId = rec.id;
    li.textContent = rec.data.title;
    listEl.appendChild(li);
  }
}

// The page runs sandboxed: no network and no cookies of its own.
const isolation = [];
try {
  await fetch("/rpc", { method: "POST", body: "[]" });
  isolation.push("fetch allowed");
} catch {
  isolation.push("fetch blocked");
}
try {
  void document.cookie;
  isolation.push("cookies allowed");
} catch {
  isolation.push("cookies blocked");
}
document.getElementById("isolation").textContent = isolation.join(", ");

const { db, site } = await createSiteClient();
document.getElementById("viewer").textContent = site.viewer.principalType;

const set = (rec) => { byId.set(rec.id, rec); render(); };
const drop = (rec) => { byId.delete(rec.id); render(); };
db.collection("tasks").subscribe(
  { where: { status: { $eq: "open" } }, includeInitial: true },
  {
    onSnapshot: (records) => {
      byId.clear();
      for (const rec of records) byId.set(rec.id, rec);
      statusEl.textContent = 'connected';
      render();
    },
    onCreate: set,
    onUpdate: set,
    onEnter: set,
    onDelete: drop,
    onLeave: drop,
  },
);

// Writes go through the bridge as the viewer: pages cannot write reserved flamingo: collections even as owner.
db.collection("flamingo:pages")
  .create({ route: "/nope", body: "blocked" })
  .then(() => "created", (err) => err.code)
  .then((result) => { document.getElementById("write").textContent = result; });

// Outside APIs: the shell's proxy adds the installed credential; the page never holds it.
site.fetch("https://postman-echo.com/get?from=page").then(
  async (res) => {
    const echo = await res.json();
    document.getElementById("api").textContent = res.status + " " + echo.args.from + " " + echo.headers["x-api-key"];
  },
  (err) => { document.getElementById("api").textContent = "error " + err.code + ": " + err.message; },
);
site.fetch("https://example.com/").then(
  () => { document.getElementById("api-denied").textContent = "allowed"; },
  (err) => { document.getElementById("api-denied").textContent = err.code; },
);

// OAuth sign-in: the shell opens the popup (the page itself cannot open windows).
document.getElementById("connect").addEventListener("click", () => {
  site.apis.connect("gh").then(
    (status) => { document.getElementById("connected").textContent = "connected: " + status.connected; },
    (err) => { document.getElementById("connected").textContent = "error " + err.code; },
  );
});

// The URL fragment of the shell's address reaches the page (client-side routes).
document.getElementById("hash").textContent = location.hash || "(none)";

// Client-side routing is mirrored in the shell's address bar.
history.pushState({}, "", "./board?view=open");
`.trim();

  const appJsBase64 = Buffer.from(appJsSource, "utf8").toString("base64");
  const indexHtml = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Flamingo Live Tasks</title></head>
  <body>
    <h1>Flamingo Live Tasks</h1>
    <div id="status">connecting</div>
    <div id="isolation"></div>
    <div id="viewer"></div>
    <div id="write"></div>
    <div id="api"></div>
    <div id="hash"></div>
    <div id="api-denied"></div>
    <a id="external" href="https://example.com/docs">Docs</a>
    <button id="connect">Connect GitHub</button>
    <div id="connected"></div>
    <ul id="tasks"></ul>
    <script type="module" src="./app.js"></script>
  </body>
</html>`;

  let databaseId = "";
  let assetId = "";

  try {
    // 4. Pi Durable Turn 1: Provision DB, apply Security Rules, upload R2 asset, deploy flamingo:pages, seed task
    const turn1 = await agent.submitTurn(
      "Create a Flamingo database, deploy a live tasks web app to flamingo:pages, and seed an initial open task.",
      [
        // Step 1: database_create
        fauxAssistantMessage(
          [
            fauxToolCall("flamingo_mcp", {
              tool: "database_create",
              arguments: { name: "pi-live-app" },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        // Step 2: dynamically inspect created databaseId -> rules_apply + assets_upload
        (ctx) => {
          const lastToolMsg = [...ctx.messages].reverse().find((m) => m.role === "toolResult");
          const textBlock = lastToolMsg?.content.find((c) => c.type === "text");
          const created = JSON.parse(textBlock?.type === "text" ? textBlock.text : "{}") as {
            id: string;
          };
          databaseId = created.id;
          return fauxAssistantMessage(
            [
              fauxToolCall("flamingo_mcp", {
                tool: "rules_apply",
                arguments: {
                  databaseId,
                  bundle: {
                    rules: `function isOrgMember() {
  return request.auth != null && request.auth.token.flamingo.org_member == true;
}
// Org-member hosted site and live task board; only editors write tasks.
match /flamingo:pages/{pageId} {
  allow read: if isOrgMember();
}
match /tasks/{taskId} {
  allow read: if isOrgMember();
  allow create, update: if isOrgMember() && 'editor' in request.auth.token.flamingo.roles;
}
// Org members' pages may call the installed echo API.
match /flamingo:apis/{api} {
  allow invoke: if isOrgMember();
}`,
                    unindexedFields: [{ match: "flamingo:pages/{pageId}", fields: ["body"] }],
                    indexes: [],
                  },
                },
              }),
              fauxToolCall("flamingo_mcp", {
                tool: "apis_install",
                arguments: {
                  databaseId,
                  id: "echo",
                  api: {
                    hosts: ["postman-echo.com"],
                    paths: ["/get"],
                    methods: ["GET"],
                    auth: { type: "headers", headers: { "X-Api-Key": { $secret: "e2e-key-4242" } } },
                  },
                },
              }),
              fauxToolCall("flamingo_mcp", {
                tool: "apis_install",
                arguments: {
                  databaseId,
                  id: "gh",
                  api: {
                    hosts: ["api.github.com"],
                    auth: { type: "oauth2", preset: "github", clientId: "Iv1.e2e", clientSecret: { $secret: "e2e-gh-secret-1234" }, scopes: ["repo"], tokens: "installer" },
                  },
                },
              }),
              fauxToolCall("flamingo_mcp", {
                tool: "assets_upload",
                arguments: {
                  databaseId,
                  filename: "app.js",
                  mimeType: "application/javascript; charset=utf-8",
                  contentBase64: appJsBase64,
                },
              }),
            ],
            { stopReason: "toolUse" },
          );
        },
        // Step 3: dynamically read uploaded assetId -> write flamingo:pages + seed task via records_mutate
        (ctx) => {
          const toolResults = ctx.messages.filter((m) => m.role === "toolResult");
          for (const tr of toolResults) {
            const tb = tr.content.find((c) => c.type === "text");
            if (tb?.type === "text" && tb.text.includes("assetId")) {
              assetId = (JSON.parse(tb.text) as { assetId: string }).assetId;
            }
          }
          return fauxAssistantMessage(
            [
              fauxToolCall("flamingo_mcp", {
                tool: "records_mutate",
                arguments: {
                  databaseId,
                  idempotencyKey: "deploy-site-v1",
                  operations: [
                    {
                      op: "create",
                      collection: "flamingo:pages",
                      id: "pg_index",
                      data: {
                        route: "/",
                        contentType: "text/html; charset=utf-8",
                        body: indexHtml,
                        spaFallback: true,
                      },
                    },
                    {
                      op: "create",
                      collection: "flamingo:pages",
                      id: "pg_app_js",
                      data: {
                        route: "/app.js",
                        contentType: "application/javascript; charset=utf-8",
                        asset: { $asset: assetId },
                      },
                    },
                    {
                      op: "create",
                      collection: "tasks",
                      id: "task_1",
                      data: { title: "Ship Flamingo", status: "open" },
                    },
                  ],
                },
              }),
            ],
            { stopReason: "toolUse" },
          );
        },
        // Step 4: done
        fauxAssistantMessage("Deployed Flamingo live tasks site and seeded initial task."),
      ],
    );

    expect(turn1.status).toBe("done");
    expect(databaseId.startsWith("db_")).toBe(true);
    expect(assetId.startsWith("ast_")).toBe(true);

    // 5a. Unauthenticated requests to the hosted site are always rejected (even with permissive rules).
    const unauthRes = await fetch(`${url}/sites/${boot.tenantId}/${databaseId}/`);
    expect(unauthRes.status).toBe(401);

    // 5b. Mint a single-DB org-member site cookie so Playwright opens the hosted `flamingo:pages` site
    //     as a signed-in non-admin org member (real Bouncer login is covered in Worker integration tests).
    const viewerUid = boot.ownerUserId;
    const sitePreviewToken = await sealSitePreviewCookie("e2e-session-secret", {
      v: 1,
      tenantId: boot.tenantId,
      databaseId,
      hideChrome: false,
      exp: Date.now() + 60_000,
      auth: {
        tenantId: boot.tenantId,
        principalType: "user",
        uid: viewerUid,
        issuer: null,
        member: { id: `mem_${boot.tenantId}:${viewerUid}`, roles: ["member"], dbGrants: ["*"] },
        dbRoles: [],
        agent: null,
        session: null,
        claims: { name: "Ramon" },
        scopes: ["*"],
      },
    });
    await page.context().addCookies([
      {
        name: "flg_site_preview",
        value: encodeURIComponent(sitePreviewToken),
        url,
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);

    // 5c. Playwright opens the hosted `flamingo:pages` site in real headless Chromium: Flamingo's
    //     shell frames the site in a sandbox, and the page reaches its database through the shell.
    await page.goto(`${url}/sites/${boot.tenantId}/${databaseId}/`);
    const site = page.frameLocator("#flamingo-site");
    await expect(site.locator("h1")).toHaveText("Flamingo Live Tasks");
    await expect(site.locator("#status")).toHaveText("connected");
    await expect(site.locator("#tasks li")).toHaveText(["Ship Flamingo"]);
    await expect(site.locator("#isolation")).toHaveText("fetch blocked, cookies blocked");
    await expect(site.locator("#viewer")).toHaveText("user");
    await expect(site.locator("#write")).toHaveText("FORBIDDEN_SCOPE");
    await expect(site.locator("#api")).toHaveText("200 page e2e-key-4242");
    await expect(site.locator("#api-denied")).toHaveText("NOT_FOUND");
    await expect(page).toHaveURL(`${url}/sites/${boot.tenantId}/${databaseId}/board?view=open`);
    await expect(page).toHaveTitle("Flamingo Live Tasks");

    // Deep links keep their fragment (client-side routes): the shell passes it to the page.
    await page.goto(`${url}/sites/${boot.tenantId}/${databaseId}/board#done`);
    await expect(site.locator("#hash")).toHaveText("#done");

    // Links out of the site go through the shell, which asks the viewer first.
    await site.locator("#external").click();
    const prompt = page.locator("flamingo-link-prompt");
    await expect(prompt.getByText("https://example.com/docs")).toBeVisible();
    const [external] = await Promise.all([page.waitForEvent("popup"), prompt.getByRole("button", { name: "Open" }).click()]);
    await external.waitForURL("https://example.com/docs");
    await external.close();
    await expect(prompt).toHaveCount(0);

    // A click in the sandboxed page lets the shell open the OAuth sign-in popup.
    const [signIn] = await Promise.all([page.waitForEvent("popup"), site.locator("#connect").click()]);
    await signIn.waitForURL(/github\.com\/login|\/apis\/gh\/connect/);
    await signIn.close();
    await expect(site.locator("#connected")).toHaveText("connected: false");

    // 6. While browser stays open, Pi Durable executes Turn 2 to add a live task via MCP!
    const turn2 = await agent.submitTurn("Add a live task called 'Built by Pi Durable'.", [
      fauxAssistantMessage(
        [
          fauxToolCall("flamingo_mcp", {
            tool: "records_mutate",
            arguments: {
              databaseId,
              idempotencyKey: "add-live-task-2",
              operations: [
                {
                  op: "create",
                  collection: "tasks",
                  id: "task_2",
                  data: { title: "Built by Pi Durable", status: "open" },
                },
              ],
            },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Added live task."),
    ]);
    expect(turn2.status).toBe("done");

    // 7. Browser DOM updates LIVE over WebSocket LiveQuery with ZERO page reload!
    await expect(site.locator("#tasks li")).toContainText([
      "Ship Flamingo",
      "Built by Pi Durable",
    ]);

    // 8. Agent patches app.js in place via `assets_edit` and Chromium sees the updated status label
    const turnEdit = await agent.submitTurn("Update connected label in app.js.", [
      fauxAssistantMessage(
        [
          fauxToolCall("flamingo_mcp", {
            tool: "assets_edit",
            arguments: {
              databaseId,
              path: "flamingo:pages/pg_app_js",
              field: "asset",
              edits: [{ target: `'connected'`, replacement: `'live-patched'` }],
            },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Patched app.js in place."),
    ]);
    expect(turnEdit.status).toBe("done");
    await page.reload();
    await expect(site.locator("#status")).toHaveText("live-patched");
    await expect(site.locator("#tasks li")).toContainText([
      "Ship Flamingo",
      "Built by Pi Durable",
    ]);

    // 9. Verify operation accounting recorded MCP tool calls in OrgDO
    const turn3 = await agent.submitTurn("Check tenant usage report.", [
      fauxAssistantMessage(
        [
          fauxToolCall("flamingo_mcp", {
            tool: "usage_report",
            arguments: { databaseId },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Usage checked."),
    ]);
    expect(turn3.status).toBe("done");
    const report = turn3.toolOutputs[0]?.result as { totals: Record<string, number> };
    expect(report.totals["mcp.tool_call"]).toBeGreaterThanOrEqual(5);
  } finally {
    await agent.close();
  }
});

test("Public Docs site renders agent-centered guides, sidebar filter, TOC, and raw .md endpoints", async ({
  page,
  baseURL,
  request,
}) => {
  const url = baseURL!;

  await page.goto(`${url}/docs`);
  await expect(page.locator("main h1")).toContainText("The backend built for agent interactions");
  await expect(page.getByText("Build an Agent Task Board (Zero Code)")).toBeVisible();
  await expect(page.getByText("Back an Agent for End Users")).toBeVisible();

  // Filter sidebar docs input
  const filterInput = page.getByPlaceholder("Filter docs…");
  await filterInput.fill("Task Board");
  await expect(page.locator("aside nav a", { hasText: "Build an Agent Task Board" })).toBeVisible();
  await expect(page.locator("aside nav a", { hasText: "Self-Healing Errors" })).toHaveCount(0);
  await filterInput.fill("");

  // Navigate to the Agent Task Board tutorial
  await page.getByText("Build an Agent Task Board (Zero Code)").click();
  await expect(page).toHaveURL(/\/docs\/build-an-agent-board$/);
  await expect(page.locator("article h1")).toContainText("Build an Agent Task Board");
  await expect(page.locator("article h2", { hasText: "Copy-Pasteable SKILL.md" })).toBeVisible();
  await expect(page.getByText("On this page")).toBeVisible();

  // Navigate via sidebar to Backing an Agent for End Users
  await page.locator("aside nav a", { hasText: "Backing an Agent for End Users" }).click();
  await expect(page).toHaveURL(/\/docs\/backing-end-user-agents$/);
  await expect(page.locator("article h1")).toContainText("Backing an Agent for End Users");

  // Raw .md endpoint serves text/markdown with zero internal implementation leaks
  const rawRes = await request.get(`${url}/docs/build-an-agent-board.md`);
  expect(rawRes.status()).toBe(200);
  expect(rawRes.headers()["content-type"]).toContain("text/markdown");
  const rawMd = await rawRes.text();
  expect(rawMd).toContain("ifVersion");
  expect(rawMd).not.toContain("DatabaseDO");
});
