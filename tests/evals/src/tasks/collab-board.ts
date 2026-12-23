import { expect } from "@playwright/test";
import assert from "node:assert/strict";
import type { EvalTask } from "../task.ts";

const PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Collab Board</title>
  <link rel="stylesheet" href="/__flamingo/ui.css" />
  <style>
    .peer-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
    .peer-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 12px; border-radius: var(--radius); background: var(--card); border: 1px solid var(--border); }
    .peer-badge { font-size: 11px; font-weight: 700; text-transform: uppercase; padding: 2px 6px; border-radius: 999px; background: var(--accent-surface); color: var(--foreground); }
    .peer-sub { font-size: 12px; color: var(--muted-foreground); }
    .wave-feed { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; }
  </style>
</head>
<body>
  <main class="fl-page fl-stack">
    <h1>Collab Board</h1>
    <form id="status-form" class="fl-row">
      <label class="fl-field">
        <span class="fl-label">Status</span>
        <input class="fl-input" id="status-input" placeholder="What are you working on?" />
      </label>
      <button class="fl-btn fl-btn-primary" type="submit">Update</button>
      <button class="fl-btn" id="wave-btn" type="button">Wave</button>
    </form>
    <section class="fl-stack fl-stack-sm">
      <h2>In the room</h2>
      <ul id="peers" class="peer-list"></ul>
    </section>
    <section class="fl-stack fl-stack-sm">
      <h2>Waves</h2>
      <ul id="waves" class="wave-feed"></ul>
    </section>
  </main>
  <script type="module">
    import { createSiteClient } from "/__flamingo/client.js";
    const { db } = await createSiteClient();
    const room = db.presence("lobby", { initialState: { status: "" }, throttleMs: 0 });
    const peersEl = document.getElementById("peers");
    const wavesEl = document.getElementById("waves");
    const statusInput = document.getElementById("status-input");

    function agentLabel(agent) {
      if (!agent) return "";
      return agent.controlledBy?.name ? "Controlled by " + agent.controlledBy.name : "Autonomous agent";
    }

    room.subscribe(({ peers }) => {
      peersEl.replaceChildren(
        ...peers.map((peer) => {
          const li = document.createElement("li");
          li.className = "peer-row";
          const left = document.createElement("div");
          const title = document.createElement("strong");
          title.textContent = peer.name;
          left.append(title);
          if (peer.agent) {
            const badge = document.createElement("span");
            badge.className = "peer-badge";
            badge.textContent = "Agent";
            const sub = document.createElement("div");
            sub.className = "peer-sub";
            sub.textContent = agentLabel(peer.agent);
            left.append(" ", badge, sub);
          }
          const right = document.createElement("span");
          right.className = "peer-sub";
          right.textContent = typeof peer.state?.status === "string" ? peer.state.status : "";
          li.append(left, right);
          return li;
        }),
      );
    });

    room.onEvent("wave", (msg) => {
      const li = document.createElement("li");
      const suffix = msg.agent ? " (Agent · " + agentLabel(msg.agent) + ")" : "";
      li.textContent = "👋 " + msg.name + suffix + " waved";
      wavesEl.prepend(li);
    });

    document.getElementById("status-form").addEventListener("submit", (event) => {
      event.preventDefault();
      room.update({ status: statusInput.value.trim() });
    });

    document.getElementById("wave-btn").addEventListener("click", () => {
      room.broadcast("wave", {});
    });
  </script>
</body>
</html>
`;

/** True if any compact item/card/row/toast element on the page matches every regex (newlines collapsed). */
async function hasItemMatching(
  page: Awaited<ReturnType<Parameters<EvalTask["grade"]>[0]["open"]>>["page"],
  patterns: readonly string[],
): Promise<boolean> {
  return page.locator("body").evaluate((body, rawPatterns) => {
    const regexes = rawPatterns.map((p) => new RegExp(p, "i"));
    const candidates = body.querySelectorAll("li, tr, article, [role='listitem'], [role='status'], [role='alert'], p, div");
    for (const el of candidates) {
      if (el.querySelector("form, input, button")) continue;
      if (el.querySelectorAll("li").length > 1) continue;
      const text = ((el as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim();
      if (!text || text.length > 300) continue;
      if (regexes.every((re) => re.test(text))) return true;
    }
    return false;
  }, patterns);
}

/** Find the closest card/list-item/row ancestor text for a named participant so checks don't depend on exact tags. */
async function participantBlockText(
  page: Awaited<ReturnType<Parameters<EvalTask["grade"]>[0]["open"]>>["page"],
  name: string,
): Promise<string> {
  return page.locator("body").evaluate((body, targetName) => {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const matches: Element[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if ((node.nodeValue ?? "").includes(targetName) && node.parentElement) {
        matches.push(node.parentElement);
      }
    }
    for (const el of matches) {
      const block = el.closest("li, tr, article, [role='listitem'], [data-peer], [class*='peer'], [class*='card'], [class*='row'], [class*='member'], [class*='participant'], div");
      if (block && block !== body) {
        const text = (block as HTMLElement).innerText.trim();
        if (text.length < 400) return text;
      }
    }
    return (body as HTMLElement).innerText;
  }, name);
}

/** Realtime ephemeral presence room with human + agent attribution, live status, and ephemeral waves. */
export const collabBoard: EvalTask = {
  id: "collab-board",
  covers:
    "Ephemeral presence rooms (`db.presence`), live status updates, fire-and-forget broadcasts, and verified human/agent controller attribution with zero database writes.",
  prompt:
    "Build a live collaboration page as the home page of our Flamingo site collab-board, which is empty so far. Use the `lobby` presence room so everyone on the page sees who else is currently here in real time—do not store presence, statuses, or waves in database collections. Show a live list of everyone currently in the room with their name and current status. If a participant is an agent, clearly mark them as an agent and show who controls them (or mark them as autonomous if nobody controls them). Include a text field labelled “Status” and a button “Update” so anyone can publish their live status to everyone else without reloading. Include a button “Wave” that sends an ephemeral `wave` event to everyone else currently in the room; show incoming waves live on the page with who waved (and if an agent waved, who controls them, or that they are autonomous). Put it live when you're done.",
  members: [
    { handle: "maya", name: "Maya Chen" },
    { handle: "jonas", name: "Jonas Weber" },
  ],

  async grade(world, checks) {
    const maya = await world.open("maya");
    const jonas = await world.open("jonas");

    await checks.check("human members see each other live in the room", async () => {
      await expect(jonas.page.getByText("Maya Chen").first()).toBeVisible();
      await expect(maya.page.getByText("Jonas Weber").first()).toBeVisible();
    });

    await checks.check("live status updates appear for others without reloading", async () => {
      await maya.page.getByRole("textbox", { name: /^status/i }).fill("Reviewing Q3 roadmap");
      await maya.page.getByRole("button", { name: /^update$/i }).click();
      await expect(jonas.page.getByText("Reviewing Q3 roadmap").first()).toBeVisible();
    });

    const atlasRoom = world.asAgent("maya", "Atlas").presence("lobby", {
      initialState: { status: "Checking copy" },
      throttleMs: 0,
    });
    const scoutClient = await world.createRuntimeAgent("Scout");
    const scoutRoom = scoutClient.presence("lobby", {
      initialState: { status: "Scanning links" },
      throttleMs: 0,
    });

    try {
      await checks.check("coding agent is marked as an agent with its human controller", async () => {
        await expect(jonas.page.getByText("Atlas").first()).toBeVisible();
        await expect(maya.page.getByText("Atlas").first()).toBeVisible();
        await expect
          .poll(async () => participantBlockText(jonas.page, "Atlas"))
          .toMatch(/\b(agent|ai)\b/i);
        await expect
          .poll(async () => participantBlockText(jonas.page, "Atlas"))
          .toMatch(/maya/i);
      });

      await checks.check("autonomous runtime agent is marked as an autonomous agent", async () => {
        await expect(jonas.page.getByText("Scout").first()).toBeVisible();
        await expect
          .poll(async () => participantBlockText(jonas.page, "Scout"))
          .toMatch(/\b(agent|ai)\b/i);
        await expect
          .poll(async () => participantBlockText(jonas.page, "Scout"))
          .toMatch(/autonomous/i);
      });

      await checks.check("Wave button broadcasts an ephemeral wave to others", async () => {
        await maya.page.getByRole("button", { name: /^wave$/i }).click();
        await expect
          .poll(() => hasItemMatching(jonas.page, ["maya", "waved|wave|👋"]))
          .toBe(true);
      });

      await checks.check("agent wave shows the agent and who controls it", async () => {
        atlasRoom.broadcast("wave", {});
        await expect
          .poll(() => hasItemMatching(jonas.page, ["atlas", "maya", "waved|wave|👋"]))
          .toBe(true);
      });

      await checks.check("leaving the room removes a participant live", async () => {
        scoutRoom.close();
        await expect(jonas.page.getByText("Scout")).toHaveCount(0);
      });

      await checks.check("presence, statuses, and waves are not persisted in the database", async () => {
        const collections = await world.collections();
        assert.deepEqual(collections, [], `expected no database collections, found: ${collections.join(", ")}`);
      });
    } finally {
      atlasRoom.close();
      scoutRoom.close();
    }
  },

  async solve(world) {
    await world.deploy("Collab board", {
      "flamingo.jsonc": JSON.stringify({
        schemaVersion: 1,
        name: "collab-board",
        site: { dir: "site" },
      }),
      "site/index.html": PAGE,
    });
    return "The collab board is live.";
  },
};
