import type { Frame, Page } from "@cloudflare/puppeteer";
import {
  FlamingoError,
  type PreviewDeviceProfile,
  type SitePreviewAction,
  type SitePreviewStep,
} from "@flamingo/protocol";
import { SITE_FRAME_ELEMENT_ID } from "./shell-config.ts";

/** Waiting for, acting in, and photographing the page `site_preview` has open. */

export const MAX_CAPTURE_HEIGHT = 12_000;
const FRAME_WAIT_TIMEOUT_MS = 10_000;
const FONTS_WAIT_TIMEOUT_MS = 2_000;

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitForSiteFrame(page: Page, sandboxBase: string | null, origin: string): Promise<Frame> {
  const initialHandle = await page.$(`#${SITE_FRAME_ELEMENT_ID}`).catch(() => null);
  if (!initialHandle) return page.mainFrame();

  const deadline = Date.now() + FRAME_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const handle = await page.$(`#${SITE_FRAME_ELEMENT_ID}`).catch(() => null);
    const frame = handle ? await handle.contentFrame().catch(() => null) : null;
    if (frame) {
      const frameUrl = frame.url();
      const urlMatches = sandboxBase ? frameUrl.startsWith(`${origin}${sandboxBase}`) : frameUrl.startsWith(`${origin}/sandbox/`);
      if (urlMatches) {
        const ready = await frame
          .evaluate(() => document.readyState === "complete")
          .catch(() => false);
        if (ready) return frame;
      }
    }
    await sleep(50);
  }
  const handle = await page.$(`#${SITE_FRAME_ELEMENT_ID}`).catch(() => null);
  const frame = handle ? await handle.contentFrame().catch(() => null) : null;
  return frame ?? page.mainFrame();
}

export async function settleFrame(frame: Frame, waitMs: number): Promise<void> {
  await Promise.race([
    frame
      .evaluate(async () => {
        if ("fonts" in document && document.fonts?.ready) {
          await document.fonts.ready;
        }
      })
      .catch(() => {}),
    sleep(FONTS_WAIT_TIMEOUT_MS),
  ]);
  await sleep(waitMs);
  await twoFrames(frame);
}

export interface CaptureTarget {
  page: Page;
  /** The frame the site's page is in: its content decides how tall a full-page screenshot is. */
  frame: Frame;
  device: PreviewDeviceProfile;
  fullPage: boolean;
  /** Whether Flamingo's top bar is in the picture, above the frame. */
  withChrome: boolean;
}

export interface Capture {
  screenshotBase64: string;
  title: string;
  height: number;
  contentHeight: number;
  heightTruncated: boolean;
}

function viewportOf(device: PreviewDeviceProfile, height: number) {
  const { width, deviceScaleFactor, isMobile, hasTouch, isLandscape } = device;
  return { width, height, deviceScaleFactor, isMobile, hasTouch, isLandscape };
}

export function setPreviewViewport(page: Page, device: PreviewDeviceProfile): Promise<void> {
  return page.setViewport(viewportOf(device, device.height));
}

async function twoFrames(frame: Frame): Promise<void> {
  await frame
    .evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    .catch(() => {});
}

/** Photograph the page as it is now. A full-page picture leaves the viewport as tall as the page. */
export async function capturePage(target: CaptureTarget): Promise<Capture> {
  const { page, frame, device } = target;
  const metrics = await frame
    .evaluate(() => {
      const docEl = document.documentElement;
      const body = document.body;
      const h = Math.max(
        docEl?.scrollHeight ?? 0,
        body?.scrollHeight ?? 0,
        docEl?.offsetHeight ?? 0,
        body?.offsetHeight ?? 0,
      );
      return {
        title: typeof document.title === "string" ? document.title : "",
        contentHeight: Number.isFinite(h) ? Math.ceil(h) : 0,
      };
    })
    .catch(() => ({ title: "", contentHeight: device.height }));

  let chromeHeight = 0;
  if (target.withChrome) {
    chromeHeight = await page
      .evaluate(() => {
        const raw = getComputedStyle(document.documentElement).getPropertyValue("--flamingo-chrome-height");
        const px = Number.parseFloat(raw);
        return Number.isFinite(px) && px > 0 ? Math.ceil(px) : 0;
      })
      .catch(() => 0);
  }

  const wanted = target.fullPage ? Math.max(metrics.contentHeight + chromeHeight, device.height) : device.height;
  const height = target.fullPage ? Math.min(wanted, MAX_CAPTURE_HEIGHT) : wanted;
  const resized = height !== device.height;
  if (resized) {
    await page.setViewport(viewportOf(device, height));
    await twoFrames(frame);
  }
  const screenshotBase64 = await page.screenshot({ type: "png", encoding: "base64", fullPage: false });
  return { screenshotBase64, ...metrics, height, heightTruncated: height < wanted };
}

/** One step in the page, other than taking a screenshot of it. */
async function runPreviewAction(
  frame: Frame,
  action: Exclude<SitePreviewAction, { op: "screenshot" }>,
): Promise<void> {
  if (action.op === "wait") {
    if (action.selector) {
      await frame.waitForSelector(action.selector, { timeout: Math.min(action.ms ?? 5_000, 5_000) });
    } else {
      await sleep(Math.min(Math.max(action.ms ?? 250, 0), 5_000));
    }
    return;
  }
  await frame.waitForSelector(action.selector, { timeout: 5_000 });
  if (action.op === "click") {
    await frame.click(action.selector);
    return;
  }
  await frame.evaluate(
    (selector: string, value: string) => {
      const el = document.querySelector(selector) as
        | HTMLInputElement
        | HTMLTextAreaElement
        | HTMLSelectElement
        | null;
      if (!el) throw new Error(`Element not found for fill: ${selector}`);
      el.focus();
      el.value = value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    },
    action.selector,
    action.value,
  );
}

/** Run `actions` in the page, in order; the screenshots they ask for come back in order too. */
export async function runPreviewActions(
  target: CaptureTarget,
  actions: readonly SitePreviewAction[],
  settleMs: number,
): Promise<SitePreviewStep[]> {
  const { frame, page, device } = target;
  const steps: SitePreviewStep[] = [];
  for (const [index, action] of actions.entries()) {
    if (action.op === "screenshot") {
      await settleFrame(frame, settleMs);
      const { screenshotBase64, height } = await capturePage(target);
      steps.push({ action: index + 1, height, screenshotBase64 });
      if (height !== device.height) await setPreviewViewport(page, device);
      continue;
    }
    try {
      await runPreviewAction(frame, action);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new FlamingoError("INVALID_QUERY", `Action ${index + 1} (${action.op}) failed: ${reason}`, {
        details: { action: index + 1, ...action },
        hint: "Check the selector against the page's HTML, or wait for what it needs first with { op: 'wait', selector }. A preview without 'actions' shows the page as it loads.",
        cause: err,
      });
    }
  }
  return steps;
}
