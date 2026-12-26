import type { BrowserWorker, Frame, HTTPRequest, Page } from "@cloudflare/puppeteer";
import type { PreviewBrowserLauncher } from "../src/sites/preview-browser.ts";

/** A fake Chromium (Cloudflare Browser Rendering) for preview and site-preview tests. */

export const FAKE_BROWSER = {} as BrowserWorker;
export const FAKE_PNG_B64 = btoa("fake-png-bytes");

export interface FakeRequestSpec {
  url: string;
  method?: string;
  resourceType?: string;
}

export interface FakeBrowserDriverOptions {
  status?: number;
  contentHeight?: number;
  title?: string;
  frameUrl?: (targetUrl: string, respondedHtmls: Map<string, string>) => string | null;
  requests?: FakeRequestSpec[];
  consoleMessages?: Array<{ type: string; text: string }>;
  pageErrors?: string[];
  failedRequests?: Array<{ url: string; method: string; errorText: string }>;
  httpErrorResponses?: Array<{ url: string; method: string; status: number; statusText: string }>;
  gotoError?: Error;
}

export function createFakeLauncher(opts: FakeBrowserDriverOptions = {}) {
  const viewports: Array<{
    width: number;
    height: number;
    deviceScaleFactor?: number;
    isMobile?: boolean;
    hasTouch?: boolean;
    isLandscape?: boolean;
  }> = [];
  const userAgents: string[] = [];
  const mediaFeatures: Array<Array<{ name: string; value: string }>> = [];
  const cookies: Array<Record<string, unknown>> = [];
  const responded = new Map<string, { status: number; headers: Record<string, string>; body: string }>();
  const continued: string[] = [];
  const aborted: Array<{ url: string; code?: string }> = [];
  const actionsRun: Array<string> = [];
  let closed = false;
  let visitedUrl: string | null = null;

  const launcher: PreviewBrowserLauncher = async () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const emit = (event: string, ...args: unknown[]) => {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    };

    const makeFrame = (url: string): Frame =>
      ({
        url: () => url,
        waitForSelector: async (selector: string) => {
          actionsRun.push(`waitForSelector:${selector}`);
          return {
            click: async () => {
              actionsRun.push(`click:${selector}`);
            },
            evaluate: async (fn: (...a: unknown[]) => unknown, value?: string) => {
              if (fn.name === "startFilling") actionsRun.push(`fill:${selector}=${value}`);
              return false;
            },
          };
        },
        evaluate: async (fn: (...a: unknown[]) => unknown) => {
          const src = fn.toString();
          if (src.includes("readyState")) return true;
          if (src.includes("scrollHeight")) {
            return { title: opts.title ?? "Preview Title", contentHeight: opts.contentHeight ?? 900 };
          }
          if (src.includes("requestAnimationFrame") || src.includes("fonts")) return undefined;
          return undefined;
        },
      }) as unknown as Frame;

    let childFrameUrl: string | null = null;

    const page = {
      setUserAgent: async (ua: string) => {
        userAgents.push(ua);
      },
      setViewport: async (vp: {
        width: number;
        height: number;
        deviceScaleFactor?: number;
        isMobile?: boolean;
        hasTouch?: boolean;
        isLandscape?: boolean;
      }) => {
        viewports.push(vp);
      },
      emulateMediaFeatures: async (features: Array<{ name: string; value: string }>) => {
        mediaFeatures.push(features);
      },
      evaluateOnNewDocument: async () => {},
      setCookie: async (...items: Array<Record<string, unknown>>) => {
        cookies.push(...items);
      },
      on: (event: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
        return page;
      },
      setRequestInterception: async () => {},
      goto: async (url: string) => {
        visitedUrl = url;
        if (opts.gotoError) throw opts.gotoError;

        const dispatchReq = (spec: FakeRequestSpec) => {
          let handled = false;
          const req = {
            url: () => spec.url,
            method: () => spec.method ?? "GET",
            resourceType: () => spec.resourceType ?? "document",
            isInterceptResolutionHandled: () => handled,
            respond: async (res: { status?: number; headers?: Record<string, string>; body?: string }) => {
              handled = true;
              responded.set(spec.url, {
                status: res.status ?? 200,
                headers: res.headers ?? {},
                body: typeof res.body === "string" ? res.body : "",
              });
            },
            continue: async () => {
              handled = true;
              continued.push(spec.url);
            },
            abort: async (code?: string) => {
              handled = true;
              aborted.push({ url: spec.url, code });
              // Simulate Chromium firing requestfailed when interceptor aborts a request.
              emit("requestfailed", {
                ...req,
                failure: () => ({ errorText: "net::ERR_BLOCKED_BY_CLIENT" }),
              });
            },
          } as unknown as HTTPRequest;
          emit("request", req);
        };

        // Main document request
        dispatchReq({ url, method: "GET", resourceType: "document" });

        // If the shell was synthesized, extract its sandbox data-src and dispatch the iframe document request too
        const shellRes = responded.get(url);
        const sandboxMatch = shellRes?.body.match(/data-src="([^"]+)"/);
        if (sandboxMatch) {
          const sandboxFullUrl = new URL(sandboxMatch[1]!, url).toString();
          childFrameUrl = sandboxFullUrl;
          dispatchReq({ url: sandboxFullUrl, method: "GET", resourceType: "document" });
        } else if (opts.frameUrl) {
          const respondedBodies = new Map([...responded.entries()].map(([k, v]) => [k, v.body]));
          childFrameUrl = opts.frameUrl(url, respondedBodies);
        }

        // Additional subresource requests
        for (const extra of opts.requests ?? []) dispatchReq(extra);

        for (const msg of opts.consoleMessages ?? []) {
          emit("console", { type: () => msg.type, text: () => msg.text });
        }
        for (const errText of opts.pageErrors ?? []) {
          emit("pageerror", new Error(errText));
        }
        for (const failed of opts.failedRequests ?? []) {
          emit("requestfailed", {
            url: () => failed.url,
            method: () => failed.method,
            failure: () => ({ errorText: failed.errorText }),
          });
        }
        for (const httpErr of opts.httpErrorResponses ?? []) {
          emit("response", {
            url: () => httpErr.url,
            status: () => httpErr.status,
            statusText: () => httpErr.statusText,
            request: () => ({ method: () => httpErr.method }),
          });
        }

        return { status: () => opts.status ?? 200 };
      },
      $: async () => {
        if (!childFrameUrl) return null;
        return { contentFrame: async () => makeFrame(childFrameUrl!) };
      },
      mainFrame: () => makeFrame(visitedUrl ?? "https://flamingo.test/__flamingo/preview"),
      evaluate: async () => 0,
      screenshot: async () => FAKE_PNG_B64,
    } as unknown as Page;

    return {
      newPage: async () => page,
      close: async () => {
        closed = true;
      },
    };
  };

  return {
    launcher,
    state: () => ({ viewports, userAgents, mediaFeatures, cookies, responded, continued, aborted, actionsRun, closed, visitedUrl }),
  };
}
