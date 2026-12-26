import { existsSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type FrameLocator } from "@playwright/test";
import type { EmulatorHandle } from "@flamingo/emulator";

/** A member looking at the site. */
export interface OpenSite {
  /** The hosted page itself, inside Flamingo's shell. */
  page: FrameLocator;
  /** The address the browser shows, without what is the site's own: `/` is the home page. */
  path(): string;
  /** Go to another address of the site, as someone who was sent it. */
  visit(path: string): Promise<void>;
  /** The browser's Back. */
  back(): Promise<void>;
  close(): Promise<void>;
}

export type Screen = "desktop" | "phone";

/**
 * `isMobile` makes Chromium lay out a page as a phone does, which shows one without a viewport tag at
 * desktop width. No `deviceScaleFactor`: with one, Chrome (which CI has instead of Playwright's
 * browser) gives every press on the page to the shell around it. On a real 2x screen it does not.
 */
const SCREENS: Record<Screen, BrowserContextOptions> = {
  desktop: {},
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
};

let browser: Promise<Browser> | undefined;

/** One Chromium for every trial (each member gets a context of their own): Playwright's, else the machine's Chrome. */
function sharedBrowser(): Promise<Browser> {
  browser ??= chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: "chrome" });
  return browser;
}

export async function closeBrowser(): Promise<void> {
  const open = browser;
  browser = undefined;
  await (await open)?.close();
}

export async function openSite(emulator: EmulatorHandle, handle: string, screen: Screen = "desktop"): Promise<OpenSite> {
  const context: BrowserContext = await (await sharedBrowser()).newContext(SCREENS[screen]);
  // A control that is not there within this is missing, not slow.
  context.setDefaultTimeout(5_000);
  const page = await context.newPage();
  // The first load compiles nothing and fetches from this machine, but on a busy one takes longer.
  await page.goto(emulator.asUser(handle).switchUrl, { timeout: 30_000, waitUntil: "networkidle" });
  const root = new URL(emulator.siteUrl).pathname.replace(/\/$/, "");
  return {
    page: page.frameLocator("#flamingo-site"),
    path: () => new URL(page.url()).pathname.slice(root.length).replace(/(?<=.)\/$/, "") || "/",
    visit: async (path) => void (await page.goto(new URL(root + path, emulator.url).href, { waitUntil: "networkidle" })),
    back: async () => void (await page.goBack()),
    close: () => context.close(),
  };
}
