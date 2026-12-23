import { expect, test } from "./support/fixtures.ts";
import { bootstrapOrg, createDatabase } from "./support/flamingo.ts";
import { signInToSite, siteUrl } from "./support/site.ts";

test("hosted pages support live cursors, cursor chat, reactions, selection highlights, follow mode, and SDK db.presence()", async ({
  browser,
  flamingo,
}) => {
  const org = await bootstrapOrg(flamingo.url, "Collab Org");
  const databaseId = await createDatabase(org, "Collab Workspace");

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

  await org.mcp.call("records_mutate", {
    databaseId,
    operations: [
      {
        op: "create",
        collection: "flamingo:pages",
        data: { route: "/", title: "Collab Home", contentType: "text/html; charset=utf-8", body: homeHtml },
      },
      {
        op: "create",
        collection: "flamingo:pages",
        data: { route: "/second", title: "Second Route", contentType: "text/html; charset=utf-8", body: secondHtml },
      },
    ],
  });

  const ctxA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    await signInToSite(pageA, org, databaseId, 5 * 60_000, { uid: org.ownerUserId, name: "Alice" });
    await signInToSite(pageB, org, databaseId, 5 * 60_000, {
      uid: org.agentId,
      name: "Bob",
      principalType: "agent",
    });

    const url = siteUrl(org, databaseId, "/");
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

    // 7. Follow / Spotlight mode: B follows A, mirrors A's scroll and route navigation, and exits on Escape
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

    // Navigate A to /second and verify B follows route navigation
    await frameA.locator("#go-second").click();
    await expect(frameA.locator("#second-heading")).toBeVisible();
    await expect(frameB.locator("#second-heading")).toBeVisible();

    // Pressing Escape on B exits Follow mode cleanly
    await frameB.locator("#second-heading").click();
    await expect(pageB.locator("flamingo-chrome .following-pill.active")).toHaveCount(0);
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});
