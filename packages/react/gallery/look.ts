/**
 * Opens the gallery in Chrome, uses it by keyboard, and saves a picture of it in every theme at two
 * widths: `node gallery/look.ts <directory>`. Where there is no Chrome, `BROWSER_CHANNEL=chromium` takes
 * the browser that Playwright installed.
 */
import { chromium, type BrowserContext, type Frame, type Page } from "playwright-core";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { sortByFinger, sortByMouseAndKeyboard } from "./look-sorting.ts";
import { startGallery, type GalleryPage } from "./server.ts";
import { THEMES, type ThemeName } from "./themes.ts";

const outdir = process.argv[2];
if (!outdir) throw new Error("Name the directory for the pictures: node gallery/look.ts <directory>");
mkdirSync(outdir, { recursive: true });

const gallery = await startGallery();
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? "chrome" });
const problems: string[] = [];

interface Opened {
  page: Page;
  frame: Frame;
}

async function openPage(theme: ThemeName, size: { width: number; height: number }, name: GalleryPage, loaded: (frame: Frame) => Promise<void>, context?: BrowserContext): Promise<Opened> {
  const page = await (context ? context.newPage() : browser.newPage({ viewport: size }));
  const where = `${name || "gallery"} ${theme} ${size.width}`;
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (error) => problems.push(`${where}: ${error.message}`));
  page.on("console", (message) => {
    // The "Broken action" button fails on purpose.
    if (message.type() === "error" && !/printer|favicon|404/.test(message.text())) problems.push(`${where}: ${message.text()}`);
  });
  await page.goto(gallery.url(theme, name));
  const frame = page.frames()[1]!;
  await loaded(frame).catch((error: Error) => {
    throw new Error([`${where} does not open.`, ...problems, error.message].join("\n"));
  });
  return { page, frame };
}

const open = (theme: ThemeName, width: number, height: number, context?: BrowserContext) =>
  openPage(theme, { width, height }, "", (frame) => frame.getByText("Paint the fence", { exact: true }).waitFor(), context);

async function everything(theme: ThemeName, width: number): Promise<void> {
  const { page, frame } = await open(theme, width, 900);
  await frame.locator(".fl-diagram-drawing svg").nth(4).waitFor();
  await frame.locator(".hljs-keyword").first().waitFor();
  const overflow = await frame.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (overflow > 0) problems.push(`${theme} ${width}: the page is ${overflow} pixels wider than the window`);
  await emptyStates(frame, `${theme} ${width}`);
  const height = await frame.evaluate(() => document.documentElement.scrollHeight);
  await page.setViewportSize({ width, height });
  // Painted at its new height, which Chrome does a few frames later.
  await frame.waitForFunction((height) => innerHeight === height, height);
  await frame.evaluate(() => new Promise((painted) => requestAnimationFrame(() => setTimeout(painted, 200))));
  await page.screenshot({ path: join(outdir!, `${theme}-${width}.png`) });
  await page.close();
}

/** A key and a link stay in the sentence they are in, and an icon, a text and a button are below each other. */
async function emptyStates(frame: Frame, where: string): Promise<void> {
  const middles = (id: string, parts: string) =>
    frame.getByTestId(id).locator(parts).evaluateAll((parts) => parts.map((part) => part.getBoundingClientRect()).map(({ top, height }) => top + height / 2));
  const [key, link, clear] = await middles("empty-sentence", ":scope > *");
  if (Math.abs(key! - link!) > 4 || clear! < link! + 20) problems.push(`${where}: an empty state breaks its sentence apart`);
  const [icon, again] = await middles("empty-stack", ":scope > *");
  if (again! < icon! + 40) problems.push(`${where}: an empty state's icon, text and button are not below each other`);
}

/** Each popup, opened, in one theme and width. */
async function popups(theme: ThemeName, width: number): Promise<void> {
  const { page, frame } = await open(theme, width, 700);
  const shot = async (name: string) => {
    const outside = await frame.evaluate(() => [...document.querySelectorAll(".fl-popup, .fl-dialog, .fl-toast")].some((popup) => {
      const { left, right } = popup.getBoundingClientRect();
      return left < 0 || right > document.documentElement.clientWidth;
    }));
    if (outside) problems.push(`${theme} ${width}: the ${name} is wider than the window`);
    const covered = await frame.evaluate(() => {
      const [header, footer] = ["header", "footer"].map((part) => document.querySelector(`.fl-dialog-content .fl-dialog-${part}`));
      const top = header?.nextElementSibling?.getBoundingClientRect().top ?? Infinity;
      const bottom = footer?.previousElementSibling?.getBoundingClientRect().bottom ?? 0;
      return header !== null && footer !== null && (top < header!.getBoundingClientRect().bottom + 10 || bottom > footer!.getBoundingClientRect().top - 10);
    });
    if (covered) problems.push(`${theme} ${width}: the header or the footer of the ${name} covers what is between them`);
    await page.screenshot({ path: join(outdir!, `${theme}-${width}-${name}.png`) });
  };
  const settled = () => frame.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running" || animation.effect?.getTiming().iterations === Infinity));
  const button = (name: string) => frame.getByRole("button", { name, exact: true });
  for (const name of ["Menu", "Popover", "Dialog", "Sheet", "Sheet left", "Sheet top", "Sheet bottom", "Confirm"]) {
    await button(name).click();
    await settled();
    await shot(name.toLowerCase().replace(" ", "-"));
    await page.keyboard.press("Escape");
  }
  await frame.getByRole("combobox", { name: "Assignee" }).click();
  await settled();
  await shot("select");
  await page.keyboard.press("Escape");
  await button("Command palette").click();
  await settled();
  await shot("command");
  await page.keyboard.press("Escape");
  await frame.getByRole("combobox", { name: "City" }).click();
  await settled();
  await shot("combobox");
  await page.keyboard.press("Escape");
  await frame.getByRole("combobox", { name: "Owner" }).click();
  await settled();
  await shot("people");
  await page.keyboard.press("Escape");
  await frame.getByRole("button", { name: /^Starts/ }).click();
  await settled();
  await shot("calendar");
  await page.keyboard.press("Escape");
  await button("With a tooltip").hover();
  await frame.getByRole("tooltip").waitFor();
  await button("Toast").click();
  await button("Broken action").click();
  await button("Slow action").click();
  await frame.locator(".fl-toast-success").waitFor();
  await settled();
  await shot("toasts");
  await page.close();
}

async function keyboard(): Promise<void> {
  const { page, frame } = await open("light", 1200, 900);
  const press = async (...keys: string[]) => {
    for (const key of keys) await page.keyboard.press(key);
  };
  const expect = async (what: string, condition: () => Promise<boolean>) => {
    for (let tries = 0; tries < 50; tries++) {
      if (await condition()) return;
      await page.waitForTimeout(20);
    }
    problems.push(`keyboard: ${what}`);
  };
  const focused = (text: string) => async () => (await frame.evaluate(() => document.activeElement?.textContent || document.activeElement?.getAttribute("aria-label"))) === text;
  /** By its role too: what opened the popup may have the same text. */
  const focusedItem = (role: "option" | "menuitem", text: string) => () =>
    frame.evaluate(([role, text]) => document.activeElement?.getAttribute("role") === role && document.activeElement.textContent!.includes(text), [role, text] as const);
  const output = (id: string, text: string) => async () => (await frame.getByTestId(id).textContent())!.includes(text);
  const inField = () => frame.evaluate(() => document.activeElement?.tagName === "INPUT");
  const gone = (role: "dialog" | "alertdialog" | "menu") => async () => (await frame.getByRole(role).count()) === 0;

  await frame.getByRole("combobox", { name: "Assignee" }).focus();
  await press("Enter");
  await expect("the select opens at the chosen option", focusedItem("option", "Anyone"));
  await press("ArrowDown");
  await expect("the arrow keys move through the options", focusedItem("option", "Ada Lovelace"));
  await press("Enter");
  await expect("select chooses with the arrow keys", output("state", '"who":"ada"'));
  await frame.getByRole("combobox", { name: "Assignee" }).focus();
  await press("Enter");
  await expect("the select opens there again", focusedItem("option", "Ada Lovelace"));
  await page.keyboard.type("bo");
  await expect("typing finds an option", focusedItem("option", "Bob"));
  await press("Enter");
  await expect("select chooses by typing", output("state", '"who":"bob"'));

  await frame.getByRole("switch", { name: "Loud" }).focus();
  await press("Space");
  await expect("space switches the switch", output("state", '"loud":false'));
  await press("Tab", "Space");
  await expect("space ticks the checkbox", output("state", '"done":true'));
  await press("Space");
  await expect("space unticks the checkbox", output("state", '"done":false'));
  await frame.locator(".fl-label", { hasText: "Done" }).locator(".fl-checkbox").click();
  await expect("a click on the box ticks it once", output("state", '"done":true'));
  await frame.getByText("Loud", { exact: true }).click();
  await expect("a click on the text switches it once", output("state", '"loud":true'));

  const button = (name: string) => frame.getByRole("button", { name, exact: true });
  await button("Menu").focus();
  await press("Enter");
  await expect("the menu opens at its first item", focusedItem("menuitem", "Rename"));
  await press("ArrowDown", "ArrowDown");
  await expect("the arrow keys move through the menu", focusedItem("menuitem", "Delete"));
  await press("Enter");
  await expect("the menu's third item, past the disabled one", output("last", "delete"));
  await expect("the menu closes", gone("menu"));
  await expect("the focus is back on the menu's button", focused("Menu"));

  await button("Popover").focus();
  await press("Enter");
  await frame.getByRole("dialog", { name: "Filter" }).waitFor();
  await press("Escape");
  await expect("Escape closes the popover", gone("dialog"));
  await expect("the focus is back on the popover's button", focused("Popover"));

  await button("Dialog").focus();
  await press("Enter");
  await frame.getByRole("dialog", { name: "New task" }).waitFor();
  await expect("the dialog starts at its first field", inField);
  await page.keyboard.type("Paint");
  await press("Enter");
  await expect("Enter submits the dialog", output("last", "submitted Paint"));
  await expect("the dialog closes", gone("dialog"));
  await expect("the focus is back on the dialog's button", focused("Dialog"));
  await press("Enter");
  await frame.getByRole("dialog", { name: "New task" }).waitFor();
  await expect("the dialog starts there again", inField);
  await press("Tab", "Enter");
  await expect("the dialog's select opens", focusedItem("option", "Ada Lovelace"));
  await press("Escape");
  await expect("Escape in a select leaves the dialog open", async () => (await frame.getByRole("listbox").count()) === 0 && (await frame.getByRole("dialog").count()) === 1);
  await press("Escape");
  await expect("a second Escape closes it", gone("dialog"));

  await button("Confirm").focus();
  await press("Enter");
  await frame.getByRole("alertdialog").waitFor();
  await expect("a destructive question starts at Cancel", focused("Cancel"));
  await press("Tab", "Enter");
  await expect("Tab and Enter confirm", output("last", "confirmed: true"));

  await press("ControlOrMeta+k");
  await frame.getByRole("dialog", { name: "Command palette" }).waitFor();
  await expect("the command palette starts at its field", inField);
  await page.keyboard.type("lisb");
  await expect("the command palette finds by typing", async () => (await frame.getByRole("option").allTextContents()).join() === "Lisbon");
  await press("Enter");
  await expect("Enter does what was found, and the palette closes", gone("dialog"));

  await frame.getByRole("combobox", { name: "City" }).focus();
  await page.keyboard.type("ber");
  await press("ArrowDown", "Enter");
  await expect("the combobox chooses with the arrow keys", async () => (await frame.getByRole("combobox", { name: "City" }).inputValue()) === "Bern");

  await frame.getByRole("button", { name: /^Starts/ }).focus();
  await press("Enter");
  await expect("the date picker opens at its day", async () => (await frame.evaluate(() => document.activeElement?.getAttribute("aria-label")))?.includes("March 5th, 2026") ?? false);
  await press("ArrowRight", "Enter");
  await expect("the date picker chooses with the arrow keys", async () => (await frame.getByRole("button", { name: /^Starts/ }).textContent()) === "Mar 6, 2026");
  await expect("the focus is back on the date picker", focused("Mar 6, 2026"));

  await frame.getByRole("tab", { name: "List" }).focus();
  await press("ArrowRight");
  await expect("the arrow keys change the tab", async () => (await frame.getByRole("tabpanel").textContent()) === "The board");
  await button("With a tooltip").focus();
  await press("Shift+Tab", "Tab");
  await expect("focus shows the tooltip", async () => (await frame.getByRole("tooltip").count()) === 1);
  await press("Escape");
  await expect("Escape hides the tooltip", async () => (await frame.getByRole("tooltip").count()) === 0);
  await page.close();
}

/** The page of 3D, when both of its scenes are drawn. */
const open3d = (theme: ThemeName, width: number) =>
  openPage(theme, { width, height: 900 }, "3d", async (frame) => {
    await frame.locator("canvas").nth(1).waitFor();
    await frame.locator(".fl-badge").waitFor();
    await frame.waitForTimeout(500);
  });

async function scenesIn(theme: ThemeName, width: number): Promise<void> {
  const { page } = await open3d(theme, width);
  await page.screenshot({ path: join(outdir!, `${theme}-${width}-3d.png`) });
  await page.close();
}

/** The page with a sidebar: beside the content, or as a panel where there is no room, which closes behind what one chooses. */
async function sidebar(theme: ThemeName, width: number): Promise<void> {
  const { page, frame } = await openPage(theme, { width, height: 800 }, "sidebar", (frame) => frame.getByRole("heading", { name: "Inbox" }).waitFor());
  const narrow = width < 768;
  const place = frame.getByRole("link", { name: "Archive" });
  const report = (problem: string) => void problems.push(`sidebar ${theme} ${width}: ${problem}`);
  if ((await place.count()) !== (narrow ? 0 : 1)) report("it is not there from the start only where there is room");
  if (narrow) {
    await frame.getByRole("button", { name: "Sidebar" }).click();
    await place.waitFor();
    await frame.waitForFunction(() => document.querySelector(".fl-dialog:not([data-starting-style])")?.getAnimations().length === 0);
  }
  await page.screenshot({ path: join(outdir!, `${theme}-${width}-sidebar.png`) });
  await place.click();
  await frame.getByRole("heading", { name: "Archive" }).waitFor().catch(() => report("a click does not go there"));
  if (narrow) await place.waitFor({ state: "detached" }).catch(() => report("it stays open"));
  else {
    await frame.getByRole("button", { name: "Sidebar" }).click();
    await place.waitFor({ state: "detached" }).catch(() => report("its button does not hide it"));
  }
  const overflow = await frame.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (overflow > 0) report(`the page is ${overflow} pixels wider than the window`);
  await page.close();
}

/** The editor, as people write: with Markdown's own marks, by paste, and with its buttons. */
async function writing(): Promise<void> {
  const { page, frame } = await open("light", 1200, 900);
  const note = async (what: string, expected: string) => {
    const is = () => frame.getByTestId("note").textContent();
    for (let tries = 0; tries < 50 && (await is()) !== expected; tries++) await page.waitForTimeout(20);
    if ((await is()) !== expected) problems.push(`editor: ${what} gives ${JSON.stringify(await is())}`);
  };
  const write = async (...lines: string[]) => {
    for (const [index, line] of lines.entries()) {
      if (index > 0) await page.keyboard.press("Enter");
      await page.keyboard.type(line);
    }
  };
  const clear = async () => {
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
  };
  // The third editor's bar shows only its last button.
  const button = (name: string) => frame.getByRole("button", { name, exact: true }).nth(1);
  if (await button("Bold").isDisabled()) problems.push("editor: its buttons do nothing before one writes");
  if ((await frame.getByRole("checkbox", { name: "Measure it" }).boundingBox())!.y + 20 < (await frame.getByText("Measure it").last().boundingBox())!.y) problems.push("editor: tasks are not beside their boxes");
  await frame.getByText("Note", { exact: true }).click();
  await write("## Fence", "It is **very** old and `flaky`", "- paint", "brush");
  await note("typing", "## Fence\n\nIt is **very** old and `flaky`\n\n- paint\n- brush");
  await clear();
  await write("[ ] one", "two");
  await note("typing tasks", "- [ ] one\n- [ ] two");
  await clear();

  const paste = (type: string, text: string) =>
    frame.getByRole("textbox", { name: "Note", exact: true }).evaluate((field, { type, text }) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData(type, text);
      field.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }, { type, text });
  await paste("text/plain", "# One\n\n- [x] *two*");
  await note("pasting Markdown", "# One\n\n- [x] *two*");
  await clear();
  await paste("text/html", '<h2 style="color: red">One</h2><p><span>two <b>three</b></span><script>4</script></p><a href="javascript:alert(1)">five</a>');
  await note("pasting from another program", "## One\n\ntwo **three**\n\nfive");
  await clear();

  await write("the shop");
  await page.keyboard.press("Shift+Home");
  await button("Link").click();
  await frame.getByRole("textbox", { name: "Address" }).fill("example.com/paint");
  await page.keyboard.press("Enter");
  await note("the link button", "[the shop](https://example.com/paint)");
  await frame.waitForFunction(() => document.activeElement?.matches(".fl-editor-text")).catch(() => problems.push("editor: the cursor does not come back from the link's form"));
  await page.keyboard.press("ArrowRight");
  await write(" now");
  await note("writing on after a link", "[the shop](https://example.com/paint) now");
  await button("Bold").focus();
  await page.keyboard.press("ArrowRight");
  if ((await frame.evaluate(() => document.activeElement?.getAttribute("aria-label"))) !== "Italic") problems.push("editor: the arrow keys do not go through the buttons");
  await page.close();
}

/** Things in 3D, by mouse: they can be chosen, turned, and scrolled past. */
async function scenes(): Promise<void> {
  const { page, frame } = await open3d("light", 1200);
  const building = frame.getByRole("figure", { name: "Our building, floor by floor" });
  const { x, y, width, height } = (await building.boundingBox())!;
  const picture = (scene = building) => scene.locator("canvas").screenshot();
  const [middle, low] = [x + width / 2, y + height * 0.72];
  await page.mouse.click(middle, low);
  await frame.locator("[data-testid=floor]", { hasText: "Lobby" }).waitFor().catch(() => problems.push("3D: a click does not choose a thing"));

  const before = await picture();
  await page.mouse.move(middle, low);
  await page.mouse.down();
  await page.mouse.move(middle + 120, low, { steps: 5 });
  await page.mouse.up();
  if (before.equals(await picture())) problems.push("3D: the mouse does not turn the scene");

  const scrolled = () => frame.evaluate(() => document.scrollingElement!.scrollTop);
  const start = await scrolled();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, 100);
  await page.keyboard.up("Control");
  await page.waitForTimeout(200);
  if ((await scrolled()) !== start) problems.push("3D: Ctrl and the wheel scroll the page");
  await page.mouse.wheel(0, 100);
  await frame.waitForFunction((start) => document.scrollingElement!.scrollTop > start, start).catch(() => problems.push("3D: the page cannot be scrolled past a scene"));

  const knot = frame.getByRole("figure", { name: "A knot" });
  const turn = async (name: string) => {
    await frame.getByRole("button", { name, exact: true }).click();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    const first = await picture(knot);
    await page.waitForTimeout(300);
    return !first.equals(await picture(knot));
  };
  if (!(await turn("Turn"))) problems.push("3D: useFrame does not animate");
  if (await turn("Stop")) problems.push("3D: a scene goes on drawing when nothing moves");
  await page.close();
}

async function sorting(): Promise<void> {
  const report = (problem: string) => void problems.push(problem);
  const desk = await open("light", 1200, 900);
  await sortByMouseAndKeyboard(desk, report);
  await desk.page.close();
  const context = await browser.newContext({ viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true });
  const phone = await open("light", 390, 780, context);
  await sortByFinger(phone, await context.newCDPSession(phone.page), report);
  await context.close();
}

/** On a phone, with a finger: what opens comes from the bottom, follows the finger, and goes when it is let go far enough down. */
async function touch(): Promise<void> {
  const context = await browser.newContext({ viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true });
  const { page, frame } = await open("light", 390, 780, context);
  const finger = await context.newCDPSession(page);
  const send = (type: "touchStart" | "touchMove" | "touchEnd", y?: number) => finger.send("Input.dispatchTouchEvent", { type, touchPoints: y === undefined ? [] : [{ x: 195, y }] });
  for (const name of ["Dialog", "Sheet"]) {
    await frame.getByRole("button", { name, exact: true }).tap();
    const panel = frame.locator(".fl-dialog");
    await panel.waitFor();
    await frame.waitForFunction(() => document.querySelector(".fl-dialog:not([data-starting-style])")?.getAnimations().length === 0);
    await page.screenshot({ path: join(outdir!, `touch-${name.toLowerCase()}.png`) });
    const { y, height } = (await panel.boundingBox())!;
    if (Math.round(y + height) !== 780) problems.push(`touch: the ${name} is not at the bottom edge`);
    if (await frame.evaluate(() => document.activeElement!.matches("input, textarea"))) problems.push(`touch: the ${name} opens the keyboard`);
    await send("touchStart", y + 12);
    for (let down = 0; down < height * 0.7; down += 20) {
      await send("touchMove", y + 12 + down);
      await page.waitForTimeout(16);
    }
    if ((await panel.boundingBox())!.y < y + 100) problems.push(`touch: the ${name} does not follow the finger`);
    await send("touchEnd");
    await panel.waitFor({ state: "detached" }).catch(() => problems.push(`touch: the ${name} does not go away`));
  }
  await context.close();
}

const themes = Object.keys(THEMES) as ThemeName[];
await scenes();
for (const theme of themes) await scenesIn(theme, theme.startsWith("custom") ? 390 : 1200);
await Promise.all([keyboard(), writing(), sorting(), touch(), popups("light", 390), popups("dark", 1200), popups("custom-light", 1200), popups("custom-dark", 390)]);
await Promise.all([sidebar("light", 1200), sidebar("dark", 700), sidebar("custom-light", 390), sidebar("custom-dark", 1200)]);
await Promise.all(themes.map((theme) => everything(theme, 390)));
await Promise.all(themes.map((theme) => everything(theme, 1200)));
await browser.close();
gallery.close();
console.log(problems.length ? `${problems.length} problems:\n${[...new Set(problems)].join("\n")}` : `No problems. The pictures are in ${outdir}`);
process.exitCode = problems.length ? 1 : 0;
