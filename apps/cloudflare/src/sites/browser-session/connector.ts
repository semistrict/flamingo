import puppeteer, { type Browser, type BrowserWorker } from "@cloudflare/puppeteer";
import { doNames, FlamingoError, type AuthContext } from "@flamingo/protocol";
import type { Env } from "../../env.ts";

/** Keep remote Cloudflare Browser Rendering sessions alive for 10 minutes of inactivity. */
export const PREVIEW_SESSION_KEEP_ALIVE_MS = 10 * 60 * 1000;
export const ACTION_SETTLE_MS = 120;
export const FRAME_WAIT_TIMEOUT_MS = 10_000;
export const WAIT_FOR_TIMEOUT_MS = 15_000;
export const MAX_STORED_CONSOLE = 200;
export const MAX_STORED_PAGE_ERRORS = 100;
export const MAX_STORED_NETWORK = 200;
export const MAX_TAB_HISTORY = 16;
export const MAX_MESSAGE_CHARS = 1000;
export const EXPECTED_PREVIEW_RUNTIME_VERSION = 3;
export const TAB_NAME_PREFIX = "__flgp:";

/** Connector seam so tests can drive stateful preview sessions without live Chromium. */
export interface PreviewBrowserConnector {
  acquireAndConnect(
    binding: BrowserWorker,
    options: { keepAliveMs: number; isExternalCdp: boolean; allowedDomains?: string[] },
  ): Promise<{ browser: Browser; cdpSessionId?: string }>;
  reconnect(
    binding: BrowserWorker,
    options: { cdpSessionId?: string; isExternalCdp: boolean },
  ): Promise<Browser>;
}

export const defaultConnector: PreviewBrowserConnector = {
  async acquireAndConnect(binding, options) {
    if (options.isExternalCdp) {
      const browser = await puppeteer.launch(binding);
      return { browser };
    }
    const acquired = await puppeteer.acquire(binding, {
      keep_alive: options.keepAliveMs,
      ...(options.allowedDomains && options.allowedDomains.length > 0
        ? { guardrails: { allowedDomains: options.allowedDomains } }
        : {}),
    });
    const browser = await puppeteer.connect(binding, acquired.sessionId);
    return { browser, cdpSessionId: acquired.sessionId };
  },
  async reconnect(binding, options) {
    if (options.isExternalCdp) {
      return puppeteer.launch(binding);
    }
    if (!options.cdpSessionId) {
      throw new FlamingoError("NOT_FOUND", "Preview browser session has no remote session ID.", {
        hint: "Call browser_navigate to start a new preview browser session.",
      });
    }
    return puppeteer.connect(binding, options.cdpSessionId);
  },
};

export function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function memberStub(env: Env, auth: AuthContext) {
  if (!auth.uid) {
    throw new FlamingoError("UNAUTHENTICATED", "Sign in to use interactive preview browser tools.");
  }
  return env.MEMBER_DO.getByName(doNames.member(auth.orgId, auth.uid));
}

export function isPermanentSessionGoneError(err: unknown): boolean {
  if (err instanceof FlamingoError) {
    return err.code === "NOT_FOUND";
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b(429|409|502|503|504)\b|rate limit|too many|already connected|in use|timed out|timeout|econnrefused/i.test(msg)) {
    return false;
  }
  return /\b404\b|session.*not found|no such session|unknown session|invalid session|target closed|session closed|browser context.*closed|no longer active/i.test(
    msg,
  );
}

export async function disconnectBrowser(browser: Browser | undefined): Promise<void> {
  if (!browser) return;
  if (typeof browser.disconnect === "function") {
    await browser.disconnect().catch(() => {});
  }
}

export function noActiveSessionError(sessionId?: string): FlamingoError {
  return new FlamingoError(
    "NOT_FOUND",
    sessionId
      ? `Preview browser session '${sessionId}' was not found or has expired.`
      : "No active preview browser session.",
    { hint: "Call browser_navigate({ databaseId, route }) (or { html }) first to open a page." },
  );
}
