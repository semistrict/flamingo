import { createClient } from "@flamingo/client";
import { expect, test } from "./support/fixtures.ts";
import { bootstrapOrg, createDatabase } from "./support/flamingo.ts";
import { deploySiteFiles, signInToSite, siteUrl } from "./support/site.ts";

test("hosted pages support live cursors, cursor chat, reactions, selection highlights, follow mode, and SDK db.presence()", async ({
  browser,
  flamingo,
}) => {
  const org = await bootstrapOrg(flamingo.url, "Collab Org");
  const siteId = await createDatabase(org, "Collab Workspace");

  const homeHtml = `<!doctype html>
<html>
<head><meta charset="utf-8" /><title>Collab Home</title></head>
<body>
  <main style="padding: 40px; max-width: 720px; margin: 0 auto;">
    <h1 id="heading">Realtime Collaboration Canvas</h1>
    <p id="copy">Select this paragraph to verify live teammate selection highlights across tabs.</p>
    <input id="note-input" type="text" placeholder="Focus me" />
    <a id="go-second" href="/second">Go to second page</a>
    <div id="sdk-status" style="margin-top: 12px;">connecting</div>
    <div id="sdk-event" style="margin-top: 8px;"></div>
    <div style="height: 1800px;"></div>
    <h2 id="bottom-anchor">Bottom Section</h2>
    <div style="height: 600px;"></div>
  </main>
  <script type="module">
    import { createSiteClient } from "/__flamingo/client.js";
    const { db } = await createSiteClient();
    const room = db.presence("custom:board", {
      initialState: { tool: "select" },
      throttleMs: 0,
    });
    room.subscribe(({ status, others }) => {
      document.getElementById("sdk-status").textContent = status + ":" + others.length;
    });
    room.onEvent("ping", (msg) => {
      document.getElementById("sdk-event").textContent = msg.event + ":" + msg.payload?.note;
    });
    window.__flamingoRoom = room;
  </script>
</body>
</html>`;

  const secondHtml = `<!doctype html>
<html>
<head><meta charset="utf-8" /><title>Second Route</title></head>
<body>
  <main style="padding: 40px;">
    <h1 id="second-heading">Second Route Arrived</h1>
  </main>
</body>
</html>`;

  await deploySiteFiles(org, siteId, {
    "site/index.html": homeHtml,
    "site/second.html": secondHtml,
  });

  const ctxA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    await signInToSite(pageA, org, siteId, 5 * 60_000, { uid: org.ownerUserId, name: "Alice" });
    await signInToSite(pageB, org, siteId, 5 * 60_000, {
      uid: org.agentId,
      name: "Bob",
      principalType: "agent",
    });

    const url = siteUrl(org, siteId, "/");
    await Promise.all([pageA.goto(url), pageB.goto(url)]);

    const frameA = pageA.frameLocator("#flamingo-site");
    const frameB = pageB.frameLocator("#flamingo-site");
    await expect(frameA.locator("#heading")).toBeVisible();
    await expect(frameB.locator("#heading")).toBeVisible();

    // 1. Programmable SDK db.presence() room connects and exchanges broadcasts between pages
    await expect(frameA.locator("#sdk-status")).toHaveText("connected:1");
    await expect(frameB.locator("#sdk-status")).toHaveText("connected:1");
    await frameA.locator("body").evaluate(() => {
      (window as unknown as { __flamingoRoom: { broadcast: (ev: string, p: unknown) => void } }).__flamingoRoom.broadcast(
        "ping",
        { note: "hello-sdk" },
      );
    });
    await expect(frameB.locator("#sdk-event")).toHaveText("ping:hello-sdk");

    // 2. Live multiplayer cursor: moving pointer on A renders a labeled remote cursor in B's Page Bridge
    const headingBoxA = await frameA.locator("#heading").boundingBox();
    expect(headingBoxA).toBeTruthy();
    await pageA.mouse.move(headingBoxA!.x + 40, headingBoxA!.y + 12);
    await expect(frameB.locator("flamingo-page-bridge .collab-cursor-label")).toHaveText("Alice");

    // 3. Cursor chat ('/' shortcut) on A streams live speech bubble onto A's cursor in B
    await frameA.locator("#heading").click();
    await pageA.keyboard.press("/");
    const chatInputA = frameA.locator("flamingo-page-bridge .collab-chat-input");
    await expect(chatInputA).toBeVisible();
    await chatInputA.fill("Check this section!");
    await expect(frameB.locator("flamingo-page-bridge .collab-cursor-chat.visible")).toHaveText("Check this section!");
    await pageA.keyboard.press("Enter");

    // 4. Quick reaction ('E' shortcut) bursts an animated emoji on both A and B
    await pageA.keyboard.press("e");
    const fireBtn = frameA.locator("flamingo-page-bridge .collab-reaction-btn", { hasText: "🔥" });
    await expect(fireBtn).toBeVisible();
    await fireBtn.click();
    await expect(frameB.locator("flamingo-page-bridge .collab-reaction-emoji").first()).toHaveText("🔥");

    // 5. Live active focus highlight: focusing input on A renders focus ring on B
    await frameA.locator("#note-input").click();
    await expect(frameB.locator("flamingo-page-bridge .collab-focus-ring")).toBeVisible();

    // 6. Toggle Live cursors OFF in B's presence popover hides remote cursors & focus ring
    await pageB.locator("flamingo-chrome .presence-btn").click();
    const toggle = pageB.locator("flamingo-chrome .pop-collab-toggle");
    await expect(toggle).toBeVisible();
    await toggle.click();
    await expect(frameB.locator("flamingo-page-bridge .collab-cursor")).toHaveCount(0);
    await expect(frameB.locator("flamingo-page-bridge .collab-focus-ring")).toHaveCount(0);
    // Turn back on
    await toggle.click();
    await pageB.keyboard.press("Escape");

    // 7. Follow / Spotlight mode: B follows A, mirrors A's scroll and route navigation, and exits on a click
    await pageB.locator("flamingo-chrome .presence-btn").click();
    const followBtn = pageB.locator("flamingo-chrome .pop-follow-btn").first();
    await expect(followBtn).toBeVisible();
    await followBtn.click();
    await expect(pageB.locator("flamingo-chrome .following-pill.active")).toBeVisible();
    await expect(frameB.locator("flamingo-page-bridge .collab-follow-pill.active")).toContainText("Following Alice");

    // Scroll A down and verify B smoothly follows
    await frameA.locator("body").evaluate(() => window.scrollTo(0, 900));
    await expect
      .poll(async () => frameB.locator("body").evaluate(() => Math.round(window.scrollY)), { timeout: 5_000 })
      .toBeGreaterThan(500);

    // Scrolling down has slid the site bar away, though it is the page's first scroll and a single jump.
    const barA = pageA.locator("flamingo-chrome .bar");
    await expect(barA).toHaveClass(/collapsed/);
    // Scrolling back up slides it open again, which moves the page down. A clicks once the page is still.
    await frameA.locator("body").evaluate(() => window.scrollTo(0, 0));
    await expect(barA).not.toHaveClass(/collapsed/);
    await pageA.locator("#flamingo-site").evaluate((frame) => Promise.all(frame.getAnimations().map((slide) => slide.finished)));

    // Navigate A to /second and verify B follows route navigation
    await frameA.locator("#go-second").click();
    await expect(frameA.locator("#second-heading")).toBeVisible();
    await expect(frameB.locator("#second-heading")).toBeVisible();

    // Clicking in B's new page, once it knows that it follows A, exits Follow mode cleanly
    await expect(frameB.locator("flamingo-page-bridge .collab-follow-pill.active")).toBeVisible();
    await frameB.locator("#second-heading").click();
    await expect(pageB.locator("flamingo-chrome .following-pill.active")).toHaveCount(0);
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});

test("clearly marks participating coding agents and autonomous runtime agents with who controls them", async ({
  browser,
  flamingo,
}) => {
  const org = await bootstrapOrg(flamingo.url, "Agent Presence Org");
  const siteId = await createDatabase(org, "Agent Presence Workspace");

  const homeHtml = `<!doctype html>
<html>
<head><meta charset="utf-8" /><title>Agent Presence</title></head>
<body>
  <main style="padding: 40px; max-width: 720px; margin: 0 auto;">
    <h1 id="heading">Human + Agent Collaboration</h1>
    <div style="height: 1800px;"></div>
    <h2 id="agent-section">Agent Target Section</h2>
    <div style="height: 600px;"></div>
  </main>
</body>
</html>`;

  await deploySiteFiles(org, siteId, { "site/index.html": homeHtml });

  const ctxHuman = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const codingAgentClient = createClient({
    url: flamingo.url,
    orgId: org.orgId,
    siteId,
    getToken: () => org.ownerApiKey,
    agentName: "Claude",
    cache: false,
  });
  const runtimeAgentClient = createClient({
    url: flamingo.url,
    orgId: org.orgId,
    siteId,
    getToken: () => org.token,
    cache: false,
  });

  const codingRoom = codingAgentClient.presence("flamingo:shell", {
    initialState: {
      route: "/",
      pointer: { x: 340, y: 180, rx: 0.35, ry: 0.25 },
      chat: { text: "Auditing layout…", active: false, updatedAt: Date.now() },
      viewport: { scrollX: 0, scrollY: 880, scrollRatioY: 0.5, vw: 1280, vh: 800 },
    },
    throttleMs: 0,
  });
  const runtimeRoom = runtimeAgentClient.presence("flamingo:shell", {
    initialState: {
      route: "/",
      pointer: { x: 640, y: 260, rx: 0.55, ry: 0.35 },
    },
    throttleMs: 0,
  });

  try {
    const page = await ctxHuman.newPage();
    await signInToSite(page, org, siteId, 5 * 60_000, { uid: org.ownerUserId, name: "Owner" });
    await page.goto(siteUrl(org, siteId, "/"));

    const frame = page.frameLocator("#flamingo-site");
    await expect(frame.locator("#heading")).toBeVisible();

    // 1. Both agents appear in the Page Bridge as distinct agent cursors showing who controls them.
    const agentLabels = frame.locator("flamingo-page-bridge .collab-cursor-label.is-agent");
    await expect(agentLabels).toHaveCount(2);
    await expect(agentLabels.filter({ hasText: "Claude" })).toContainText("AGENT");
    await expect(agentLabels.filter({ hasText: "Claude" })).toContainText("by Owner");
    await expect(agentLabels.filter({ hasText: "e2e-agent" })).toContainText("AGENT");
    await expect(agentLabels.filter({ hasText: "e2e-agent" })).toContainText("Autonomous");
    await expect(frame.locator("flamingo-page-bridge .collab-cursor-chat.is-agent.visible")).toHaveText(
      "Auditing layout…",
    );

    // 2. Top bar shows distinct rounded-square agent avatars and Presence popover lists both agents + controller.
    await expect(page.locator("flamingo-chrome .avatars .avatar.is-agent")).toHaveCount(2);
    await page.locator("flamingo-chrome .presence-btn").click();
    await expect(page.locator("flamingo-chrome .pop-title")).toHaveText("On this page (3)");

    const claudeRow = page.locator("flamingo-chrome .pop-row.is-agent", { hasText: "Claude" });
    await expect(claudeRow.locator(".pop-agent-badge")).toHaveText("Agent");
    await expect(claudeRow.locator(".pop-controller")).toHaveText("Controlled by Owner");

    const runtimeRow = page.locator("flamingo-chrome .pop-row.is-agent", { hasText: "e2e-agent" });
    await expect(runtimeRow.locator(".pop-agent-badge")).toHaveText("Agent");
    await expect(runtimeRow.locator(".pop-controller")).toHaveText("Autonomous agent");

    // 3. Human can Follow a participating agent and see explicit agent + controller attribution while following.
    await claudeRow.locator(".pop-follow-btn").click();
    await expect(page.locator("flamingo-chrome .following-pill.active")).toContainText(
      "Following Claude (Agent · by Owner)",
    );
    await expect(frame.locator("flamingo-page-bridge .collab-follow-pill.active")).toContainText(
      "Following Claude (Agent · Controlled by Owner)",
    );
    await expect
      .poll(async () => frame.locator("body").evaluate(() => Math.round(window.scrollY)), { timeout: 5_000 })
      .toBeGreaterThan(500);
  } finally {
    codingRoom.close();
    runtimeRoom.close();
    await ctxHuman.close();
  }
});
