import type { ElementHandle, Frame } from "@cloudflare/puppeteer";
import type { SitePreviewAction } from "@flamingo/protocol";
import { finishFilling, startFilling } from "./preview-fill.ts";

/** Most of what `site_preview` waits for. */
const WAIT_MS = 5_000;

const HAS_TEXT = /:has-text\((?:"([^"]*)"|'([^']*)')\)/g;

/** A CSS selector for Puppeteer, which has another way to write `button:has-text("Save")` than what most people know. */
export function puppeteerSelector(selector: string): string {
  return selector.replace(HAS_TEXT, (_match, double: string | undefined, single: string | undefined) => `::-p-text(${double ?? single})`);
}

/** One step in the page, other than taking a screenshot of it. */
export async function runPreviewAction(frame: Frame, action: Exclude<SitePreviewAction, { op: "screenshot" }>): Promise<void> {
  if (action.op === "wait") {
    if (action.selector) await find(frame, action.selector, Math.min(action.ms ?? WAIT_MS, WAIT_MS));
    else await new Promise((resolve) => setTimeout(resolve, Math.min(action.ms ?? 250, WAIT_MS)));
    return;
  }
  const element = await find(frame, action.selector, WAIT_MS);
  if (action.op === "click") return element.click();
  // Typed by the browser itself: menus that open as someone types ignore events that a script made up.
  const typed = await element.evaluate(startFilling, action.value);
  if (typed) await frame.page().keyboard.sendCharacter(action.value);
  await element.evaluate(finishFilling);
}

async function find(frame: Frame, selector: string, timeout: number): Promise<ElementHandle<Element>> {
  const element = await frame.waitForSelector(puppeteerSelector(selector), { timeout });
  if (!element) throw new Error(`Nothing matches ${selector}`);
  return element as ElementHandle<Element>;
}
