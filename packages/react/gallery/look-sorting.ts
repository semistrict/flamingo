/** Moves the items of the gallery's board and list by mouse, keyboard and finger. Only a browser lays them out, which dragging goes by. */
import type { CDPSession, Frame, Locator, Page } from "playwright-core";

interface Opened {
  page: Page;
  frame: Frame;
}

type Report = (problem: string) => void;

const card = (frame: Frame, text: string) => frame.locator(".fl-sortable-item", { hasText: text });
const column = (frame: Frame, name: string) => frame.getByRole("region", { name, exact: true });

async function middleOf(element: Locator): Promise<{ x: number; y: number }> {
  const { x, y, width, height } = (await element.boundingBox())!;
  return { x: x + width / 2, y: y + height / 2 };
}

async function expectText(page: Page, element: Locator, expected: string, what: string, report: Report): Promise<void> {
  const is = async () => (await element.allTextContents()).join(" ");
  for (let tries = 0; tries < 60 && (await is()) !== expected; tries += 1) await page.waitForTimeout(25);
  if ((await is()) !== expected) report(`sortable: ${what} gives ${JSON.stringify(await is())}, not ${JSON.stringify(expected)}`);
}

/** Until what was dropped has come to rest. */
const settled = (frame: Frame) => frame.waitForFunction(() => !document.querySelector("[data-dragging], [data-dnd-dragging], [data-dnd-dropping]"));

export async function sortByMouseAndKeyboard({ page, frame }: Opened, report: Report): Promise<void> {
  const moved = frame.getByTestId("moved");
  const drag = async (from: Locator, to: { x: number; y: number }) => {
    const start = await middleOf(from);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    for (let step = 1; step <= 12; step += 1) {
      await page.mouse.move(start.x + ((to.x - start.x) * step) / 12, start.y + ((to.y - start.y) * step) / 12);
      await page.waitForTimeout(16);
    }
    await page.waitForTimeout(100);
    await page.mouse.up();
    await settled(frame);
  };
  await card(frame, "Sand").scrollIntoViewIfNeeded();
  await page.evaluate(() => scrollBy(0, 200));

  const below = await middleOf(card(frame, "Measure"));
  await drag(card(frame, "Sand").getByText("Sand the boards"), { x: below.x, y: below.y + 60 });
  await expectText(page, moved, "Sand Measure - done", "dragging to the end of another column", report);
  // The pointer decides: the card itself is still half over the column that it comes from.
  const [open, doing] = [card(frame, "Buy").getByRole("button", { name: "Open" }), (await column(frame, "Doing").boundingBox())!];
  await drag(open, { x: doing.x + 30, y: (await middleOf(open)).y });
  await expectText(page, moved, "Buy - - doing", "dragging by a button into an empty column", report);
  await expectText(page, frame.getByTestId("opened"), "0", "a drag by a button", report);
  await card(frame, "Buy").getByRole("button", { name: "Open" }).click();
  await expectText(page, frame.getByTestId("opened"), "1", "a click on a button", report);

  const press = async (...keys: string[]) => {
    for (const key of keys) {
      await page.keyboard.press(key);
      await page.waitForTimeout(150);
    }
    await settled(frame);
  };
  await card(frame, "Choose").getByRole("button", { name: "Move" }).focus();
  await press("Space", "ArrowRight", "Escape");
  await expectText(page, moved, "Buy - - doing", "Escape", report);
  await expectText(page, column(frame, "To do").locator(".fl-sortable-content > :first-child > :first-child"), "Choose a color", "Escape, for the card,", report);
  await press("Space", "ArrowRight", "Space");
  if (!(await moved.textContent())!.endsWith("doing")) report(`sortable: the arrow keys give ${await moved.textContent()}`);
  if (!/^Dropped\. Doing, [12] of 2$/.test((await frame.locator(".fl-sortable-status").first().textContent())!)) report(`sortable: a screen reader hears ${await frame.locator(".fl-sortable-status").first().textContent()}`);

  for (const [name, key] of [["Buy", "ArrowLeft"], ["Choose", "ArrowRight"], ["Sand", "ArrowLeft"]] as const) {
    await card(frame, name).getByRole("button", { name: "Move" }).focus();
    await press("Space", key, "Space");
  }
  await expectText(page, moved, "Sand - - doing", "an arrow key towards an empty column between full ones", report);
  await press("Space", "ArrowLeft", "ArrowRight", "ArrowRight", "ArrowDown", "Space");
  if (!(await moved.textContent())!.endsWith("done")) report(`sortable: arrow keys to and fro give ${await moved.textContent()}`);

  const steps = frame.getByRole("list", { name: "Steps" }).getByRole("listitem");
  await card(frame, "One").getByRole("button", { name: "Move" }).focus();
  await press("Space", "ArrowDown", "Space");
  await expectText(page, steps, "Two One Three", "one place down by keyboard", report);
  await page.waitForTimeout(1200);
  await expectText(page, steps, "Two One Three", "one place down, once it is stored,", report);
  await card(frame, "Three").getByRole("button", { name: "Move" }).focus();
  await press("Space", "ArrowUp", "Space");
  await expectText(page, steps, "Two Three One", "a move that is being stored", report);
  // Shown, and read out.
  await frame.getByText("Three stays the last").first().waitFor().catch(() => report("sortable: nothing says that a move failed"));
  await expectText(page, steps, "Two One Three", "a move that failed", report);
}

export async function sortByFinger({ page, frame }: Opened, finger: CDPSession, report: Report): Promise<void> {
  const steps = frame.getByRole("list", { name: "Steps" });
  await steps.scrollIntoViewIfNeeded();
  const drag = async (from: Locator, to: Locator, wait: number) => {
    const [start, end] = [await middleOf(from), await middleOf(to)];
    const send = (type: "touchStart" | "touchMove" | "touchEnd", y?: number) => finger.send("Input.dispatchTouchEvent", { type, touchPoints: y === undefined ? [] : [{ x: start.x, y }] });
    await send("touchStart", start.y);
    await page.waitForTimeout(wait);
    for (let step = 1; step <= 10; step += 1) {
      await send("touchMove", start.y + ((end.y - start.y + 8) * step) / 10);
      await page.waitForTimeout(16);
    }
    await page.waitForTimeout(100);
    await send("touchEnd");
    await settled(frame);
  };
  await drag(card(frame, "One").getByRole("button", { name: "Move" }), card(frame, "Two"), 0);
  await expectText(page, steps.getByRole("listitem"), "Two One Three", "a finger on the handle", report);
  await page.waitForTimeout(1200);
  await drag(card(frame, "Two").getByText("Two"), card(frame, "One"), 350);
  await expectText(page, steps.getByRole("listitem"), "One Two Three", "a finger that rests on an item", report);
}
