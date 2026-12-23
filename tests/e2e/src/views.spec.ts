import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "./support/fixtures.ts";
import { bootstrapOrg, createDatabase } from "./support/flamingo.ts";
import { signInToSite } from "./support/site.ts";
import { REPO_DIR } from "./support/worker-process.ts";

test("single-use links connect only the intended tab and isolate views until stop or session close", async ({
  page, flamingo, stateRoot,
}) => {
  const org = await bootstrapOrg(flamingo.url);
  await org.mcp.call("org_manage", {
    action: "set_theme",
    theme: { appearance: "dark", guidelines: "Keep the background visible.", colors: { popover: "#152536" } },
  });
  const databaseId = await createDatabase(org, "Shared view walkthrough");
  const body = `<!doctype html><html><head><title>Details</title></head><body>
    <h1>Welcome</h1>
    <button id="add" onclick="this.textContent=Number(this.textContent)+1">0</button>
    <button disabled>Disabled</button>
    <div style="height:1700px"></div>
    <h2 id="costs">Costs</h2><p id="line">Projected annual total</p>
    <div contenteditable="true" id="edit">Private draft</div><div style="height:1500px"></div>
  </body></html>`;
  await org.mcp.call("records_mutate", {
    siteId: databaseId,
    operations: ["/details", "/other"].map((route) => ({
      op: "create", collection: "flamingo:pages", data: { route, contentType: "text/html", body },
    })),
  });
  const inThread = (thread: string) => async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, [join(REPO_DIR, "packages/cli/src/bin.ts"), ...args], {
      env: { FLAMINGO_CONFIG_DIR: stateRoot, FLAMINGO_TOKEN: org.token, FLAMINGO_URL: org.baseUrl,
        FLAMINGO_SITE_ID: databaseId, T3CODE_THREAD_ID: thread },
    });
    return args.includes("--tree") ? stdout.trimEnd() : JSON.parse(stdout);
  };
  const cli = inThread("review");
  const other = inThread("other");
  const session = await cli("session", "start", "--name", "Budget review");
  expect(session.pageAuthoring).toMatchObject({ appearance: "dark", guidelines: "Keep the background visible." });
  const link = await cli("view", "open", "--route", "/details", "--name", "Left", "--print");
  await signInToSite(page, org, databaseId);
  const otherRoute = new URL(link.url);
  otherRoute.pathname = otherRoute.pathname.replace(/details$/, "other");
  await page.goto(otherRoute.href);
  await expect(page.getByText(/intended page/)).toBeVisible();
  expect(await cli("view", "ls")).toEqual([]);
  await page.goto(link.url);
  await expect(page.getByRole("button", { name: "Stop sharing" })).toBeVisible();
  await expect(page.getByText("Sharing with Budget review · Left")).toBeVisible();
  await expect(page.getByRole("region", { name: "Page sharing" })).toHaveCSS("background-color", "rgb(21, 37, 54)");
  expect(page.url()).not.toContain("flamingo-view");
  const site = page.frameLocator("#flamingo-site");
  await expect(site.locator("#costs")).toHaveText("Costs");
  expect(await site.locator("body").evaluate(() => location.hash)).toBe("");
  expect(await cli("view", "ls")).toEqual([{ name: "Left", route: "/details" }]);
  expect(await cli("view", "read")).toMatchObject({ route: "/details", heading: "Welcome", top: 0, selection: null });
  // The title must stay readable next to the Comments control in a side panel and on mobile.
  const title = page.getByRole("link", { name: "Shared view walkthrough" });
  for (const width of [390, 539]) {
    await page.setViewportSize({ width, height: 857 });
    await expect(page.getByRole("button", { name: /Comments/ })).toBeVisible();
    await expect(title).toBeVisible();
    expect(await title.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  // The selection survives scrolling, but its actions should never cover unrelated text.
  const line = site.locator("#line");
  await line.click({ clickCount: 3 });
  const comment = site.getByRole("button", { name: "Comment", exact: true });
  await expect(comment).toBeVisible();
  await line.evaluate(() => window.scrollBy(0, 90));
  await expect(comment).toBeHidden();
  expect(await line.evaluate(() => window.getSelection()?.toString().trim())).toBe("Projected annual total");
  await line.click();
  await line.click({ clickCount: 3 });
  await expect(comment).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(comment).toBeHidden();
  await site.locator("h1").click();
  await site.locator("body").evaluate(() => window.scrollTo(0, 0));
  // The second view must work even when Comments (and eager page-bridge injection) are disabled on the page.
  const detailsPages = await org.mcp.call<{ records: Array<{ path: string }> }>("records_query", {
    databaseId,
    collection: "flamingo:pages",
    where: { route: "/details" },
  });
  await org.mcp.call("records_mutate", {
    siteId: databaseId,
    operations: [{ op: "update", path: detailsPages.records[0]!.path, data: { comments: false } }],
  });
  const second = await page.context().newPage();
  await second.goto(link.url);
  await expect(second.locator("flamingo-comments-control")).toHaveCount(0);
  await expect(second.getByText(/already opened/)).toBeVisible();
  const right = await cli("view", "open", "--route", "/details", "--name", "Right", "--control", "--print");
  await second.goto(right.url);
  // The CLI is acting as an independent agent, the viewer as an org member.
  const allow = second.getByRole("button", { name: "Allow page control" });
  await expect(allow).toBeVisible();
  await expect(cli("view", "eval", "--name", "Right", "1")).rejects.toThrow(/No matching/);
  await allow.click();
  await expect(second.getByRole("button", { name: "Stop sharing" })).toBeVisible();
  expect(await cli("view", "ls")).toHaveLength(2);
  await expect(cli("view", "read")).rejects.toThrow(/Several views/);
  await expect(second.getByText("Page control · Budget review · Right")).toBeVisible();
  const control = (...args: string[]) => cli("view", ...args, "--name", "Right");
  const tree = (await control("snapshot")).snapshot;
  const button = /button "0" .*?\[ref=(e\d+)\]/.exec(tree)![1]!;
  await expect(cli("view", "click", "--name", "Left", "--selector", "#add")).rejects.toThrow(/only allows/);
  await expect(cli("view", "eval", "--name", "Left", "document.title")).rejects.toThrow(/only allows/);
  await expect(control("click", "--selector", "button")).rejects.toThrow(/exactly one/);
  await expect(control("click", "--selector", "button:disabled")).rejects.toThrow(/disabled/);
  expect(await control("click", "--ref", button)).toMatchObject({ clicked: true });
  expect((await control("eval", "async el => ({ count: Number(el.textContent), title: document.title })", "--ref", button)).value)
    .toEqual({ count: 1, title: "Details" });
  expect((await control("eval", "--expression", "window === window.top")).value).toBe(false);
  expect((await control("eval", "await Promise.resolve(document.title)")).value).toBe("Details");
  expect((await control("eval", "async el => await Promise.resolve(el.id);", "--ref", button)).value).toBe("add");
  expect((await control("eval", `
    const pending = [1, 2].map(async n => n * 2);
    const values = await Promise.all(pending.map(p => p.then(n => n + 1)));
    try { await Promise.reject(new Error("caught")); } catch (err) { values.push(err.message); }
    ({ values, title: document.title }); // implicit result
  `)).value).toEqual({ values: [3, 5, "caught"], title: "Details" });
  // A pending page result can outlive the ordinary five-second view deadline.
  expect((await control("eval", "await new Promise(r => setTimeout(r, 5200)); return document.title;")).value)
    .toBe("Details");
  await expect(control("eval", "await Promise.reject(new Error('rejected'))"))
    .rejects.toThrow(/Page eval failed.*rejected[\s\S]*Handle rejected promises/);
  await expect(control("eval", "await Promise.resolve(")).rejects.toThrow(/Invalid page script[\s\S]*Check the JavaScript syntax/);
  await expect(control("eval", "new Promise(() => {})", "--timeout-ms", "100")).rejects.toThrow(/timed out after 100 ms/);
  expect((await control("eval", "location.hash")).value).toBe("");
  await expect(control("eval", "parent.document.title")).rejects.toThrow(/Page eval failed/);
  await expect(control("eval", "'x'.repeat(32769)")).rejects.toThrow(/smaller value/);
  await expect(control("eval", "null", "--ref", "e99999999")).rejects.toThrow(/stale/);
  await control("click", "--selector", "#add");
  await expect(second.frameLocator("#flamingo-site").locator("#add")).toHaveText("2");
  await expect(site.locator("#add")).toHaveText("0");
  await other("session", "start");
  expect(await other("view", "ls")).toEqual([]);
  await expect(other("view", "point", "--name", "Left", "--top", "500")).rejects.toThrow(/No matching/);
  await expect(other("view", "eval", "--name", "Right", "document.title")).rejects.toThrow(/No matching/);
  const pointed = await cli("view", "point", "--name", "Left", "--text", "annual total");
  expect(pointed.top).toBeGreaterThan(500);
  expect(pointed.heading).toBe("Costs");
  expect(await site.locator("#line").evaluate(() => CSS.highlights.has("flamingo-view"))).toBe(true);
  expect((await cli("view", "read", "--name", "Right")).top).toBe(0);
  await site.locator("#line").evaluate((el) => {
    window.scrollTo(0, 1420);
    window.getSelection()!.selectAllChildren(el);
  });
  expect(await cli("view", "read", "--name", "Left")).toMatchObject({ top: 1420, selection: "Projected annual total" });
  await site.locator("#edit").evaluate((el) => window.getSelection()!.selectAllChildren(el));
  expect((await cli("view", "read", "--name", "Left")).selection).toBeNull();
  const edit = (action: string, ...args: string[]) => cli("view", "edit", action, "--name", "Left", ...args);
  const snapshot = async (): Promise<string> => (await cli("view", "snapshot", "--name", "Left")).snapshot;
  const yaml = await snapshot();
  expect(yaml).toContain('heading "Costs"');
  expect(yaml).not.toContain("Private draft");
  expect(yaml).not.toContain("Comment");
  const ref = /paragraph .*?\[ref=(e\d+)\]:\s+- text: Projected annual total/.exec(yaml)![1]!;
  expect(await cli("view", "snapshot", "--name", "Left", "--tree")).toBe(yaml);
  const follow = page.getByRole("button", { name: "Follow edits" });
  const shimmer = site.locator(".view-edit");
  await follow.click();
  await expect(follow).toHaveAttribute("aria-pressed", "false");
  await cli("view", "point", "--name", "Left", "--top", "0");
  await expect(edit("start", "--selector", "#edit")).rejects.toThrow(/non-interactive/);
  expect(await edit("start", "--ref", ref)).toMatchObject({ editing: ref, top: 0, followingEdits: false });
  await expect(cli("view", "edit", "set", "--name", "Right", "--text", "wrong tab")).rejects.toThrow(/Start an edit/);
  await follow.click();
  await expect(shimmer).toBeVisible();
  await expect.poll(() => line.evaluate(() => window.scrollY)).toBeGreaterThan(500);
  const preview = "Here is the proposed budget for the next financial year.";
  await line.evaluate(el => {
    const observer = new MutationObserver(() => {
      if (el.textContent && el.textContent.length < 30) el.setAttribute("data-progress", "true");
    });
    observer.observe(el, { characterData: true, subtree: true });
  });
  await edit("set", "--text", preview, "--stream");
  await expect(line).toHaveText(preview);
  await expect(line).toHaveAttribute("data-progress", "true");
  await edit("append", "--text", " <b>Updated</b>");
  await expect(line).toHaveText(preview + " <b>Updated</b>");
  await expect(line.locator("b")).toHaveCount(0);
  await edit("cancel");
  await expect(line).toHaveText("Projected annual total");
  await expect(shimmer).toHaveCount(0);
  await edit("start", "--ref", ref);
  await edit("set", "--text", "Updated total");
  expect((await edit("finish")).editing).toBeNull();
  await expect(line).toHaveText("Updated total");
  await expect(shimmer).toHaveCount(0);
  await expect(second.frameLocator("#flamingo-site").locator("#line")).toHaveText("Projected annual total");
  await cli("view", "point", "--ref", ref, "--name", "Left");
  await edit("start", "--ref", ref);
  await line.evaluate(el => el.replaceWith(el.cloneNode(true)));
  await expect(edit("set", "--text", "Wrong target")).rejects.toThrow(/Start an edit|element changed/);
  await expect(line).toHaveText("Updated total");
  await expect(edit("start", "--ref", ref)).rejects.toThrow(/stale/);
  await edit("start", "--selector", "#line");
  await edit("set", "--text", "Unfinished");
  await site.locator("#costs").evaluate(() => history.pushState({}, "", "./totals?draft=1#subtotal"));
  await expect.poll(async () => (await cli("view", "ls")).find((v: { name: string }) => v.name === "Left")?.route).toBe("/totals");
  await expect(line).toHaveText("Updated total");
  await expect(shimmer).toHaveCount(0);
  await edit("start", "--selector", "#line");
  await edit("set", "--text", "Disconnect test");
  await page.getByRole("button", { name: "Stop sharing" }).click();
  await expect(line).toHaveText("Updated total");
  await expect(shimmer).toHaveCount(0);
  await expect.poll(() => site.locator("#line").evaluate(() => CSS.highlights.has("flamingo-view"))).toBe(false);
  await expect.poll(() => cli("view", "ls")).toEqual([{ name: "Right", route: "/details", control: true }]);
  expect((await cli("view", "point", "--selector", "#costs")).heading).toBe("Costs");
  expect((await cli("view", "point", "--top", "250")).top).toBe(250);
  await page.goto(link.url.split("#")[0]);
  await expect(page.frameLocator("#flamingo-site").locator("#costs")).toHaveText("Costs");
  await expect(page.locator("flamingo-shared-view")).toHaveCount(0);
  expect(await cli("view", "ls")).toEqual([{ name: "Right", route: "/details", control: true }]);
  await cli("session", "end");
  await expect(second.getByText("Page sharing ended")).toBeVisible();
  await second.close();
});
