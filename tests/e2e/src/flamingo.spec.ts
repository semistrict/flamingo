import { expect, test } from "./support/fixtures.ts";
import { bootstrapOrg } from "./support/flamingo.ts";
import { deploySiteFiles, signInToSite, siteUrl } from "./support/site.ts";
import {
  createPiFlamingoAgent,
  fauxAssistantMessage,
  fauxToolCall,
} from "./pi-agent.ts";

/** Whether an outside service answers at all, asked from here rather than through Flamingo. */
const reachable = (url: string): Promise<boolean> =>
  fetch(url, { signal: AbortSignal.timeout(10_000) }).then((res) => res.ok, () => false);

/**
 * End-to-end test:
 * 1. Serves the real built Cloudflare Worker (`vite preview`) with 4 SQLite DOs + R2 (fixture `flamingo`).
 * 2. Exchanges Agent OAuth 2.1 `client_credentials` for `/mcp`.
 * 3. Runs a real `@earendil-works/pi-durable` durable agent that creates a Site, deploys
 *    `flamingo.rules`, `flamingo.jsonc`, `apis/*.jsonc`, and `site/` HTML + JS via Git, mints
 *    one-time secret entry links via `apis_manage(request_secret)`, and seeds a task via MCP.
 * 4. Opens the hosted `/sites/:orgId/:siteId/` URL in Playwright Chromium: the shell frames
 *    the site in a network-less sandbox, and the site renders the seeded task via `createSiteClient()`.
 * 5. Has the Pi Durable agent insert a second task via MCP while Chromium stays open,
 *    and verifies the live browser DOM updates in real time over WebSocket LiveQuery!
 */
test("Pi Durable agent builds a Git-deployed hosted app and streams live updates to Playwright", async ({
  page,
  baseURL,
}) => {
  const url = baseURL!;

  // 1-2. Bootstrap Org + Owner + admin agent, and exchange its OAuth 2.1 client_credentials at /oauth/token
  const org = await bootstrapOrg(url, "Pi E2E Org");
  const oauthToken = org.token;

  // 3. Spin up real @earendil-works/pi-durable agent Harness connected to Flamingo /mcp
  const agent = await createPiFlamingoAgent({ baseUrl: url, oauthToken });

  // Client-side JS bundle served from the site's Git repository (`site/app.js`)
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
db.collection("flamingo:comments")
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

  const rulesSource = `function isOrgMember() {
  return request.auth != null && request.auth.token.flamingo.org_member == true;
}
// Org-member hosted site and live task board; only editors write tasks.
match /tasks/{taskId} {
  allow read: if isOrgMember();
  allow create, update: if isOrgMember() && 'editor' in request.auth.token.flamingo.roles;
}
// Org members' pages may call the installed echo API.
match /flamingo:apis/{api} {
  allow invoke: if isOrgMember();
}`;

  const submitSecret = async (secretUrl: string, value: string): Promise<void> => {
    const form = new FormData();
    form.set("value", value);
    const res = await fetch(secretUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${org.token}`,
        Origin: url,
      },
      body: form,
    });
    expect(res.status, await res.text()).toBe(200);
  };

  let siteId = "";

  try {
    // 4a. Pi Durable Turn 1: Provision site via MCP
    const turn1 = await agent.submitTurn("Create a Flamingo site for the live tasks app.", [
      fauxAssistantMessage(
        [
          fauxToolCall("flamingo_mcp", {
            tool: "site_manage",
            arguments: { action: "create", name: "pi-live-app" },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Created site."),
    ]);
    expect(turn1.status).toBe("done");
    siteId = (turn1.toolOutputs[0]?.result as { id: string }).id;
    expect(siteId.startsWith("site_")).toBe(true);

    // 4b. Deploy Security Rules, index config, outside API manifests, and site HTML/JS atomically via Git
    await deploySiteFiles(org, siteId, {
      "flamingo.rules": rulesSource,
      "flamingo.jsonc": JSON.stringify(
        {
          indexedFields: [{ match: "tasks/{taskId}", fields: ["status"] }],
          site: { spa: true },
        },
        null,
        2,
      ),
      "apis/echo.jsonc": JSON.stringify(
        {
          hosts: ["postman-echo.com"],
          paths: ["/get"],
          methods: ["GET"],
          auth: { type: "headers", headers: { "X-Api-Key": null } },
        },
        null,
        2,
      ),
      "apis/gh.jsonc": JSON.stringify(
        {
          hosts: ["api.github.com"],
          auth: {
            type: "oauth2",
            preset: "github",
            clientId: "Iv1.e2e",
            clientSecret: null,
            scopes: ["repo"],
            tokens: "installer",
          },
        },
        null,
        2,
      ),
      "site/index.html": indexHtml,
      "site/app.js": appJsSource,
    });

    // 4c. Pi Durable Turn 2: Request runtime API secrets and seed initial open task via MCP
    const turnSetup = await agent.submitTurn(
      "Mint secret links for the echo and GitHub APIs, and seed an initial open task.",
      [
        fauxAssistantMessage(
          [
            fauxToolCall("flamingo_mcp", {
              tool: "apis_manage",
              arguments: {
                action: "request_secret",
                siteId,
                path: "flamingo:apis/echo",
                field: "auth.headers.X-Api-Key",
              },
            }),
            fauxToolCall("flamingo_mcp", {
              tool: "apis_manage",
              arguments: {
                action: "request_secret",
                siteId,
                path: "flamingo:apis/gh",
                field: "auth.clientSecret",
              },
            }),
            fauxToolCall("flamingo_mcp", {
              tool: "records_mutate",
              arguments: {
                siteId,
                idempotencyKey: "deploy-site-v1",
                operations: [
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
        ),
        fauxAssistantMessage("Requested secrets and seeded initial task."),
      ],
    );
    expect(turnSetup.status).toBe("done");
    const echoSecretUrl = (turnSetup.toolOutputs[0]?.result as { url: string }).url;
    const ghSecretUrl = (turnSetup.toolOutputs[1]?.result as { url: string }).url;
    await submitSecret(echoSecretUrl, "e2e-key-4242");
    await submitSecret(ghSecretUrl, "e2e-gh-secret-1234");

    // 5a. Unauthenticated requests to the hosted site are always rejected (even with permissive rules).
    const unauthRes = await fetch(siteUrl(org, siteId));
    expect(unauthRes.status).toBe(401);

    // The addresses the page links to answer from here: only that they open is Flamingo's doing.
    await page.context().route(/^https:\/\/(example\.com|github\.com)\//, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Elsewhere</title>" }),
    );

    // 5b. A single-site org-member cookie, so Playwright opens the hosted site
    //     as a signed-in non-admin org member (real Bouncer login is covered in Worker integration tests).
    await signInToSite(page, org, siteId, 60_000);

    // 5c. Playwright opens the Git-deployed hosted site in real headless Chromium: Flamingo's
    //     shell frames the site in a sandbox, and the page reaches its database through the shell.
    await page.goto(siteUrl(org, siteId));
    const site = page.frameLocator("#flamingo-site");
    await expect(site.locator("h1")).toHaveText("Flamingo Live Tasks");
    await expect(site.locator("#status")).toHaveText("connected");
    await expect(site.locator("#tasks li")).toHaveText(["Ship Flamingo"]);
    await expect(site.locator("#isolation")).toHaveText("fetch blocked, cookies blocked");
    await expect(site.locator("#viewer")).toHaveText("user");
    await expect(site.locator("#write")).toHaveText("FORBIDDEN_SCOPE");
    // The Worker calls a public echo service. While that is down, this one check proves nothing.
    if (await reachable("https://postman-echo.com/get")) {
      await expect(site.locator("#api")).toHaveText("200 page e2e-key-4242");
    } else {
      test.info().annotations.push({ type: "skipped check", description: "postman-echo.com is down: site.fetch() was not checked" });
    }
    await expect(site.locator("#api-denied")).toHaveText("NOT_FOUND");
    await expect(page).toHaveURL(siteUrl(org, siteId, "/board?view=open"));
    await expect(page).toHaveTitle("Flamingo Live Tasks");

    // Deep links keep their fragment (client-side routes): the shell passes it to the page.
    await page.goto(siteUrl(org, siteId, "/board#done"));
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

    // 6. While browser stays open, Pi Durable executes Turn 3 to add a live task via MCP!
    const turn2 = await agent.submitTurn("Add a live task called 'Built by Pi Durable'.", [
      fauxAssistantMessage(
        [
          fauxToolCall("flamingo_mcp", {
            tool: "records_mutate",
            arguments: {
              siteId,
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

    // 8. Push a patched `site/app.js` via Git and Chromium sees the updated status label
    await deploySiteFiles(org, siteId, {
      "site/app.js": appJsSource.replace(`'connected'`, `'live-patched'`),
    });
    await page.reload();
    await expect(site.locator("#status")).toHaveText("live-patched");
    await expect(site.locator("#tasks li")).toContainText([
      "Ship Flamingo",
      "Built by Pi Durable",
    ]);

    // 9. Verify operation accounting recorded MCP tool calls in OrgDO
    const turn3 = await agent.submitTurn("Check org usage report.", [
      fauxAssistantMessage(
        [
          fauxToolCall("flamingo_mcp", {
            tool: "org_inspect",
            arguments: { section: "usage", siteId },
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
