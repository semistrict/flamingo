import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { BrowserWorker, Frame, HTTPRequest, Page } from "@cloudflare/puppeteer";
import {
  createId,
  doNames,
  type AuthContext,
  type PagePreviewInput,
  type RecordEnvelope,
  type OrgOverview,
} from "@flamingo/protocol";
import {
  createCdpBrowserWorker,
  normalizeBoundCdpUrl,
  normalizePreviewRoute,
  previewPage,
  resolveCdpWebSocketHttpUrl,
  sanitizeDiagnosticUrl,
  type PreviewBrowserLauncher,
} from "../src/sites/preview.ts";
import { renderOrServeSitePreview, sitePreviewObjectKey } from "../src/sites/site-preview.ts";
import { createDatabase, setDatabaseTemplate } from "../src/templates.ts";
import { SITE_PREVIEW_COOKIE, readSitePreviewToken } from "../src/sites/preview-token.ts";

const FAKE_BROWSER = {} as BrowserWorker;
const FAKE_PNG_B64 = btoa("fake-png-bytes");

interface FakeRequestSpec {
  url: string;
  method?: string;
  resourceType?: string;
}

interface FakeBrowserDriverOptions {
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

function createFakeLauncher(opts: FakeBrowserDriverOptions = {}) {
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
          return {};
        },
        click: async (selector: string) => {
          actionsRun.push(`click:${selector}`);
        },
        evaluate: async (fn: (...a: unknown[]) => unknown, ...args: unknown[]) => {
          const src = fn.toString();
          if (src.includes("Element not found for fill")) {
            actionsRun.push(`fill:${String(args[0])}=${String(args[1])}`);
            return undefined;
          }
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

function defaultInput(overrides: Partial<PagePreviewInput> = {}): PagePreviewInput {
  return {
    device: "desktop",
    fullPage: true,
    colorScheme: "dark",
    waitMs: 0,
    hideChrome: true,
    ...overrides,
  };
}

async function seedOrgDb() {
  const orgId = createId("org");
  const ownerId = createId("user");
  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  await orgStub.initOrg({ orgId, name: "Preview Org", opsLimit: 100_000 });
  const memberStub = env.MEMBER_DO.getByName(doNames.member(orgId, ownerId));
  await memberStub.upsertMember({
    orgId,
    principalId: ownerId,
    principalType: "user",
    roles: ["admin", "member"],
    dbGrants: ["*"],
  });
  const dbMeta = await orgStub.createDatabase({ name: "preview-db", ownerId });
  const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, dbMeta.id));
  const auth: AuthContext = {
    orgId,
    principalType: "user",
    uid: ownerId,
    issuer: null,
    member: { id: `mem_${orgId}:${ownerId}`, roles: ["admin", "member"], dbGrants: ["*"] },
    dbRoles: ["owner"],
    agent: null,
    session: null,
    claims: {},
    scopes: ["*"],
  };
  return { orgId, ownerId, databaseId: dbMeta.id, orgStub, dbStub, auth };
}

describe("pages_preview (Cloudflare Browser Rendering)", () => {
  it("normalizes routes and rejects absolute or protocol-relative URLs", () => {
    expect(normalizePreviewRoute(undefined)).toEqual({
      routePath: "",
      pathname: "/",
      search: "",
      hash: "",
      display: "/",
    });
    expect(normalizePreviewRoute("tasks?status=open#top")).toEqual({
      routePath: "tasks",
      pathname: "/tasks",
      search: "?status=open",
      hash: "#top",
      display: "/tasks?status=open#top",
    });
    expect(() => normalizePreviewRoute("https://evil.example/")).toThrow("database-relative path");
    expect(() => normalizePreviewRoute("//evil.example/a")).toThrow("database-relative path");
    expect(sanitizeDiagnosticUrl("https://flamingo.test/sandbox/secret.token/app.js?x=1")).toBe(
      "https://flamingo.test/sandbox/<redacted>/app.js?x=1",
    );
  });

  it("renders standalone inline HTML in the Flamingo sandbox, blocks external origins, and captures diagnostics", async () => {
    const { auth } = await seedOrgDb();
    const fake = createFakeLauncher({
      title: "Standalone Chart",
      contentHeight: 520,
      requests: [
        { url: "https://flamingo.test/npm/preact@10.24.3/+esm", resourceType: "script" },
        { url: "https://flamingo.test/fonts/css2?family=Inter", resourceType: "stylesheet" },
        { url: "https://evil.example/tracker.js", resourceType: "script" },
      ],
      consoleMessages: [
        { type: "log", text: "rendered chart" },
        { type: "warning", text: "deprecated prop" },
      ],
      pageErrors: ["ReferenceError: foo is not defined"],
      httpErrorResponses: [
        {
          url: "https://flamingo.test/sandbox/sealed.secret/missing.css",
          method: "GET",
          status: 404,
          statusText: "Not Found",
        },
      ],
    });

    const result = await previewPage(
      { ...env, BROWSER: FAKE_BROWSER },
      "https://flamingo.test",
      auth,
      defaultInput({ html: "<!doctype html><h1>Hello</h1>", width: 728, height: 400, colorScheme: "dark" }),
      fake.launcher,
    );

    const st = fake.state();
    expect(st.closed).toBe(true);
    expect(st.cookies).toHaveLength(0);
    expect(st.mediaFeatures).toEqual([[{ name: "prefers-color-scheme", value: "dark" }]]);
    // Initial viewport 728x400 expanded to fit contentHeight 520.
    expect(st.viewports).toEqual([
      { width: 728, height: 400, deviceScaleFactor: 1, isMobile: false, hasTouch: false, isLandscape: true },
      { width: 728, height: 520, deviceScaleFactor: 1, isMobile: false, hasTouch: false, isLandscape: true },
    ]);
    // Standalone HTML served with sandbox CSP and Flamingo's dark/light theme variables.
    const docRes = st.responded.get("https://flamingo.test/__flamingo/preview");
    expect(docRes?.body).toContain('<style id="flamingo-theme">:where(:root){color-scheme:dark;');
    expect(docRes?.body).toContain("<h1>Hello</h1>");
    expect(docRes?.headers["Content-Security-Policy"]).toContain("sandbox allow-scripts allow-forms allow-modals");
    expect(docRes?.headers["Content-Security-Policy"]).toContain("connect-src 'none'");
    // Flamingo /npm/ and /fonts/ allowed; external host aborted once without duplicate failedRequest entry.
    expect(st.continued).toEqual([
      "https://flamingo.test/npm/preact@10.24.3/+esm",
      "https://flamingo.test/fonts/css2?family=Inter",
    ]);
    expect(st.aborted).toEqual([{ url: "https://evil.example/tracker.js", code: "blockedbyclient" }]);

    expect(result).toMatchObject({
      screenshotBase64: FAKE_PNG_B64,
      mimeType: "image/png",
      width: 728,
      height: 520,
      contentHeight: 520,
      title: "Standalone Chart",
      colorScheme: "dark",
      status: 200,
      console: [
        { type: "log", text: "rendered chart" },
        { type: "warning", text: "deprecated prop" },
      ],
      pageErrors: ["ReferenceError: foo is not defined"],
      failedRequests: [
        {
          url: "https://evil.example/tracker.js",
          method: "GET",
          reason: expect.stringContaining("Blocked by Flamingo sandbox"),
        },
        {
          url: "https://flamingo.test/sandbox/<redacted>/missing.css",
          method: "GET",
          status: 404,
          reason: "Not Found",
        },
      ],
    });
  });

  it("previews unsaved draft HTML inside a database's live Flamingo shell + sandbox with a scoped preview cookie", async () => {
    const { orgId, databaseId, auth } = await seedOrgDb();
    const fake = createFakeLauncher({ title: "Draft Board", contentHeight: 15_000 });

    const result = await previewPage(
      { ...env, BROWSER: FAKE_BROWSER },
      "https://flamingo.test",
      auth,
      defaultInput({
        databaseId,
        route: "/board?tab=open",
        html: "<!doctype html><html><head><title>Draft Board</title></head><body><div id='app'></div></body></html>",
        width: 1024,
        height: 800,
      }),
      fake.launcher,
    );

    const st = fake.state();
    expect(st.closed).toBe(true);
    expect(st.visitedUrl).toBe(`https://flamingo.test/sites/${orgId}/${databaseId}/board?tab=open`);

    // Preview cookie is HttpOnly, SameSite=Strict, and sealed strictly to this database.
    expect(st.cookies).toHaveLength(1);
    expect(st.cookies[0]).toMatchObject({
      name: SITE_PREVIEW_COOKIE,
      url: "https://flamingo.test",
      path: "/",
      httpOnly: true,
      sameSite: "Strict",
      secure: true,
    });
    const decoded = await readSitePreviewToken(env, String(st.cookies[0]!.value), { orgId, databaseId });
    expect(decoded).toMatchObject({ orgId, databaseId, hideChrome: true });
    expect(await readSitePreviewToken(env, String(st.cookies[0]!.value), { orgId, databaseId: "db_other" })).toBeNull();

    // Shell and sandbox HTML were both synthesized with CSP and bootstrap injection.
    const shell = st.responded.get(`https://flamingo.test/sites/${orgId}/${databaseId}/board?tab=open`);
    expect(shell?.body).toContain('sandbox="allow-scripts allow-forms allow-modals"');
    const sandboxEntry = [...st.responded.entries()].find(([u]) => u.includes("/sandbox/"));
    expect(sandboxEntry).toBeDefined();
    expect(sandboxEntry![1].body).toContain("flamingo:location");
    expect(sandboxEntry![1].body).toContain("<div id='app'></div>");

    // Full-page height clamped at 12000px and flagged as truncated.
    expect(result).toMatchObject({
      width: 1024,
      height: 12_000,
      contentHeight: 15_000,
      route: "/board?tab=open",
      truncated: { screenshotHeight: true },
    });
  });

  it("pre-checks saved routes before launching Chromium and closes the browser on errors", async () => {
    const { orgId, databaseId, dbStub, auth } = await seedOrgDb();
    await dbStub.createRecord(auth, "flamingo:pages", {
      route: "/",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><h1>Saved Site</h1>",
    });
    await dbStub.createRecord(auth, "flamingo:pages", {
      route: "/app.js",
      contentType: "application/javascript; charset=utf-8",
      body: "console.log(1);",
    });

    const neverLaunch = vi.fn<PreviewBrowserLauncher>();

    // Missing route fails before browser launch
    await expect(
      previewPage({ ...env, BROWSER: FAKE_BROWSER }, "https://flamingo.test", auth, defaultInput({ databaseId, route: "/nope" }), neverLaunch),
    ).rejects.toThrow("No page matches route '/nope'");

    // Non-HTML route fails before browser launch
    await expect(
      previewPage({ ...env, BROWSER: FAKE_BROWSER }, "https://flamingo.test", auth, defaultInput({ databaseId, route: "/app.js" }), neverLaunch),
    ).rejects.toThrow("not HTML");
    expect(neverLaunch).not.toHaveBeenCalled();

    // Saved route launches Chromium against /sites/:org/:db/
    const savedFake = createFakeLauncher({
      title: "Saved Site",
      contentHeight: 800,
      frameUrl: () => `https://flamingo.test/sandbox/tok/index.html`,
    });
    const res = await previewPage(
      { ...env, BROWSER: FAKE_BROWSER },
      "https://flamingo.test",
      auth,
      defaultInput({ databaseId, route: "/" }),
      savedFake.launcher,
    );
    expect(res.siteUrl).toBe(`https://flamingo.test/sites/${orgId}/${databaseId}/`);
    expect(savedFake.state().closed).toBe(true);

    // Rate-limit errors map to RATE_LIMITED and still close the browser
    const rateLimitedFake = createFakeLauncher({
      gotoError: new Error("429 Browser time limit exceeded"),
    });
    await expect(
      previewPage(
        { ...env, BROWSER: FAKE_BROWSER },
        "https://flamingo.test",
        auth,
        defaultInput({ html: "<p>x</p>" }),
        rateLimitedFake.launcher,
      ),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(rateLimitedFake.state().closed).toBe(true);
  });

  it("supports both dark (default) and light modes for standalone HTML and silences /favicon.ico 404 noise", async () => {
    const { auth } = await seedOrgDb();
    const lightFake = createFakeLauncher({
      title: "Light Card",
      contentHeight: 300,
      requests: [{ url: "https://flamingo.test/favicon.ico", resourceType: "image" }],
    });

    const lightResult = await previewPage(
      { ...env, BROWSER: FAKE_BROWSER },
      "https://flamingo.test",
      auth,
      defaultInput({ html: "<!doctype html><p>Light</p>", colorScheme: "light", height: 300 }),
      lightFake.launcher,
    );

    const st = lightFake.state();
    expect(st.mediaFeatures).toEqual([[{ name: "prefers-color-scheme", value: "light" }]]);
    expect(st.responded.get("https://flamingo.test/__flamingo/preview")?.body).toContain(
      '<style id="flamingo-theme">:where(:root){color-scheme:light;',
    );
    expect(st.responded.get("https://flamingo.test/favicon.ico")?.status).toBe(204);
    expect(lightResult.colorScheme).toBe("light");
    expect(lightResult.failedRequests).toEqual([]);
  });

  it("emulates simulated device presets (mobile/tablet) and allows explicit viewport/UA overrides", async () => {
    const { auth } = await seedOrgDb();

    // Mobile preset defaults to 390x844 @ 2x with mobile touch emulation + iPhone UA
    const mobileFake = createFakeLauncher({ title: "Mobile View", contentHeight: 1100 });
    const mobileRes = await previewPage(
      { ...env, BROWSER: FAKE_BROWSER },
      "https://flamingo.test",
      auth,
      defaultInput({ html: "<!doctype html><h1>Mobile</h1>", device: "mobile" }),
      mobileFake.launcher,
    );
    expect(mobileFake.state().userAgents[0]).toContain("iPhone");
    expect(mobileFake.state().viewports).toEqual([
      { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true, isLandscape: false },
      { width: 390, height: 1100, deviceScaleFactor: 2, isMobile: true, hasTouch: true, isLandscape: false },
    ]);
    expect(mobileRes).toMatchObject({
      device: "mobile",
      width: 390,
      height: 1100,
      contentHeight: 1100,
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });

    // Tablet preset with explicit overrides
    const customFake = createFakeLauncher({ title: "Custom Tablet", contentHeight: 700 });
    const customRes = await previewPage(
      { ...env, BROWSER: FAKE_BROWSER },
      "https://flamingo.test",
      auth,
      defaultInput({
        html: "<!doctype html><h1>Tablet</h1>",
        device: "tablet",
        width: 1024,
        height: 768,
        deviceScaleFactor: 1,
        userAgent: "CustomAgent/1.0",
      }),
      customFake.launcher,
    );
    expect(customFake.state().userAgents).toEqual(["CustomAgent/1.0"]);
    expect(customFake.state().viewports).toEqual([
      { width: 1024, height: 768, deviceScaleFactor: 1, isMobile: true, hasTouch: true, isLandscape: true },
    ]);
    expect(customRes).toMatchObject({
      device: "tablet",
      width: 1024,
      height: 768,
      deviceScaleFactor: 1,
      isMobile: true,
      hasTouch: true,
    });
  });

  it("resolves CDP endpoints (ws:// and http:// /json/version) and isolates BROWSER_CDP_URL previews in a BrowserContext without closing the daemon", async () => {
    // Direct ws:// URL (e.g. `agent-browser get cdp-url`)
    expect(await resolveCdpWebSocketHttpUrl("ws://127.0.0.1:9222/devtools/browser/abc-123")).toBe(
      "http://127.0.0.1:9222/devtools/browser/abc-123",
    );
    expect(await resolveCdpWebSocketHttpUrl("wss://cdp.example.com/devtools/browser/xyz")).toBe(
      "https://cdp.example.com/devtools/browser/xyz",
    );

    // Private/container HTTP hostnames normalize to 127.0.0.1 for bound external CDP services
    expect(normalizeBoundCdpUrl("http://host.docker.internal:52258/devtools/browser/abc")).toBe(
      "http://127.0.0.1:52258/devtools/browser/abc",
    );
    expect(normalizeBoundCdpUrl("http://proxy:9222/json/version")).toBe("http://127.0.0.1:9222/json/version");
    expect(normalizeBoundCdpUrl("https://chrome.browserless.io/devtools/browser/xyz")).toBe(
      "https://chrome.browserless.io/devtools/browser/xyz",
    );

    // HTTP base URL discovers webSocketDebuggerUrl via /json/version and preserves configured host/port
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "http://proxy:9222/json/version") {
        return Response.json({
          webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/remote-id",
        });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    expect(await resolveCdpWebSocketHttpUrl("http://proxy:9222", mockFetch)).toBe(
      "http://proxy:9222/devtools/browser/remote-id",
    );

    // createCdpBrowserWorker translates POST /v1/devtools/browser (acquire) and WS upgrade /v1/devtools/browser/:id
    const worker = createCdpBrowserWorker("http://proxy:9222", mockFetch);
    const acquireRes = await worker.fetch("https://fake.host/v1/devtools/browser?", { method: "POST" });
    expect(acquireRes.status).toBe(200);
    expect(await acquireRes.json()).toEqual({ sessionId: "cdp" });

    const wsCalls: Array<{ url: string; upgrade: string | null }> = [];
    const wsMockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const h = new Headers(init?.headers);
      wsCalls.push({ url, upgrade: h.get("upgrade") });
      if (url === "http://proxy:9222/json/version") {
        return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/remote-id" });
      }
      return new Response("upgraded", { status: 200 });
    }) as unknown as typeof fetch;
    const worker2 = createCdpBrowserWorker("http://proxy:9222", wsMockFetch);
    const acquire2 = await worker2.fetch("https://fake.host/v1/devtools/browser?", { method: "POST" });
    expect(acquire2.status).toBe(200);
    await worker2.fetch("https://fake.host/v1/devtools/browser/cdp", {
      headers: { Upgrade: "websocket", "cf-brapi-client": "@cloudflare/puppeteer@1.0" },
    });
    expect(wsCalls).toEqual([
      { url: "http://proxy:9222/json/version", upgrade: null },
      { url: "http://proxy:9222/devtools/browser/remote-id", upgrade: "websocket" },
    ]);

    // previewPage with BROWSER_CDP_URL uses createBrowserContext + context.close + browser.disconnect (never browser.close)
    const { auth } = await seedOrgDb();
    const innerFake = createFakeLauncher({ title: "CDP Preview", contentHeight: 600 });
    let contextCreated = false;
    let contextClosed = false;
    let disconnected = false;
    let browserClosed = false;

    const cdpLauncher: PreviewBrowserLauncher = async (binding) => {
      const inner = await innerFake.launcher(binding);
      return {
        newPage: () => {
          throw new Error("should use createBrowserContext().newPage() for external CDP");
        },
        createBrowserContext: async () => {
          contextCreated = true;
          return {
            newPage: () => inner.newPage(),
            close: async () => {
              contextClosed = true;
            },
          } as unknown as Awaited<ReturnType<import("@cloudflare/puppeteer").Browser["createBrowserContext"]>>;
        },
        disconnect: async () => {
          disconnected = true;
        },
        close: async () => {
          browserClosed = true;
        },
      };
    };

    const res = await previewPage(
      { ...env, BROWSER: undefined, BROWSER_CDP_URL: "ws://127.0.0.1:9222/devtools/browser/test" },
      "https://flamingo.test",
      auth,
      defaultInput({ html: "<!doctype html><h1>Hello CDP</h1>" }),
      cdpLauncher,
    );
    expect(res.title).toBe("CDP Preview");
    expect(contextCreated).toBe(true);
    expect(contextClosed).toBe(true);
    expect(disconnected).toBe(true);
    expect(browserClosed).toBe(false);
  });
});

describe("database catalog site tracking & R2-cached home previews", () => {
  it("tracks hasSite/siteRoute/sitePreviewVersion across page creates, updates, deletes, org theme changes, lazy backfill, and templates", async () => {
    const { orgId, databaseId, auth, orgStub, dbStub } = await seedOrgDb();

    // 1. Fresh empty database reports hasSite: false
    const initial = await orgStub.getDatabaseMeta(databaseId);
    expect(initial).toMatchObject({
      id: databaseId,
      hasSite: false,
      siteRoute: null,
      siteUpdatedAt: null,
      sitePreviewVersion: null,
      sitePreviewCached: false,
    });

    // 2. Non-HTML assets alone in flamingo:pages do not count as a hosted site
    const cssRec = (await dbStub.createRecord(auth, "flamingo:pages", {
      route: "/styles.css",
      contentType: "text/css",
      body: "body { color: pink; }",
    })) as unknown as RecordEnvelope;
    expect(await orgStub.getDatabaseMeta(databaseId)).toMatchObject({
      hasSite: false,
      siteRoute: null,
    });

    // 3. Adding a non-root HTML page sets hasSite: true with that route
    const dashRec = (await dbStub.createRecord(auth, "flamingo:pages", {
      route: "/dashboard",
      contentType: "text/html",
      body: "<!doctype html><title>Dashboard</title><h1>Dash</h1>",
    })) as unknown as RecordEnvelope;
    const withDash = await orgStub.getDatabaseMeta(databaseId);
    expect(withDash).toMatchObject({
      hasSite: true,
      siteRoute: "/dashboard",
      sitePreviewCached: false,
    });
    expect(withDash?.sitePreviewVersion).toBeTruthy();

    // 4. Adding a root '/' page makes '/' the primary siteRoute and changes sitePreviewVersion
    const homeRec = (await dbStub.createRecord(auth, "flamingo:pages", {
      route: "/",
      contentType: "text/html",
      body: "<!doctype html><title>Home</title><h1>Welcome</h1>",
    })) as unknown as RecordEnvelope;
    const withHome = await orgStub.getDatabaseMeta(databaseId);
    expect(withHome).toMatchObject({
      hasSite: true,
      siteRoute: "/",
      sitePreviewCached: false,
    });
    expect(withHome?.sitePreviewVersion).not.toBe(withDash?.sitePreviewVersion);

    // 5. Updating a sibling CSS file in flamingo:pages bumps sitePreviewVersion
    await dbStub.updateRecord(auth, cssRec.path, { body: "body { color: hotpink; }" });
    const afterCssUpdate = await orgStub.getDatabaseMeta(databaseId);
    expect(afterCssUpdate?.sitePreviewVersion).not.toBe(withHome?.sitePreviewVersion);

    // 6. Changing the org theme bumps the theme component of sitePreviewVersion
    await orgStub.setOrgTheme({ appearance: "light" }, auth.uid);
    const afterThemeChange = await orgStub.getDatabaseMeta(databaseId);
    expect(afterThemeChange?.sitePreviewVersion).toMatch(/-t1$/);
    expect(afterThemeChange?.sitePreviewVersion).not.toBe(afterCssUpdate?.sitePreviewVersion);

    // 7. Lazy backfill: resetting site metadata to NULL re-syncs from DatabaseDO on getOverview()
    await orgStub.resetDatabaseSiteInfo(databaseId);
    const overviewAfterReset = (await orgStub.getOverview()) as unknown as OrgOverview;
    expect(overviewAfterReset.databases.find((d) => d.id === databaseId)).toMatchObject({
      hasSite: true,
      siteRoute: "/",
      sitePreviewVersion: afterThemeChange?.sitePreviewVersion,
    });

    // 8. Instantiating a template database with pages immediately sets hasSite: true
    await setDatabaseTemplate(env, orgId, databaseId, {
      title: "Site Template",
      description: "Includes a live site",
    });
    const copyMeta = await createDatabase(env, auth, {
      name: "Copied From Template",
      template: `${orgId}/${databaseId}`,
    });
    expect(copyMeta).toMatchObject({
      hasSite: true,
      siteRoute: "/",
      sitePreviewCached: false,
    });

    // 9. Deleting all HTML pages flips hasSite back to false
    await dbStub.deleteRecord(auth, homeRec.path);
    expect(await orgStub.getDatabaseMeta(databaseId)).toMatchObject({
      hasSite: true,
      siteRoute: "/dashboard",
    });
    await dbStub.deleteRecord(auth, dashRec.path);
    expect(await orgStub.getDatabaseMeta(databaseId)).toMatchObject({
      hasSite: false,
      siteRoute: null,
      siteUpdatedAt: null,
      sitePreviewVersion: null,
      sitePreviewCached: false,
    });
  });

  it("renders site previews on demand, caches in R2, honors ETag/invalidation, falls back to stale on browser error, and cleans up on delete", async () => {
    const { orgId, databaseId, auth, orgStub, dbStub } = await seedOrgDb();

    // No site yet -> NOT_FOUND
    await expect(
      renderOrServeSitePreview({
        env: { ...env, BROWSER: FAKE_BROWSER },
        origin: "https://flamingo.test",
        auth,
        databaseId,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Create a root HTML page
    const pageRec = (await dbStub.createRecord(auth, "flamingo:pages", {
      route: "/",
      contentType: "text/html",
      body: "<!doctype html><title>App</title><main>Hello</main>",
    })) as unknown as RecordEnvelope;

    const firstFake = createFakeLauncher({ title: "App", contentHeight: 800 });
    const launchSpy = vi.fn(firstFake.launcher);

    // First request: MISS -> launches Chromium (1280x800, hideChrome=true), writes R2, marks cached in OrgDO
    const res1 = await renderOrServeSitePreview({
      env: { ...env, BROWSER: FAKE_BROWSER },
      origin: "https://flamingo.test",
      auth,
      databaseId,
      launcher: launchSpy,
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get("Content-Type")).toBe("image/png");
    expect(res1.headers.get("X-Site-Preview-Cache")).toBe("MISS");
    expect(res1.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
    const etag1 = res1.headers.get("ETag");
    expect(etag1).toBeTruthy();
    expect(launchSpy).toHaveBeenCalledTimes(1);
    expect(firstFake.state().viewports).toEqual([
      { width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false, hasTouch: false, isLandscape: true },
    ]);
    const cookieVal = firstFake.state().cookies.find((c) => c.name === SITE_PREVIEW_COOKIE)?.value as string;
    const previewPayload = await readSitePreviewToken(env, cookieVal, { orgId, databaseId });
    expect(previewPayload?.hideChrome).toBe(true);

    // OrgDO now reports sitePreviewCached: true and R2 holds the PNG
    const metaCached = await orgStub.getDatabaseMeta(databaseId);
    expect(metaCached?.sitePreviewCached).toBe(true);
    const r2Key = sitePreviewObjectKey(orgId, databaseId);
    expect(await env.ASSETS_BUCKET.get(r2Key)).not.toBeNull();

    // Second request: HIT from R2 without launching Chromium
    const res2 = await renderOrServeSitePreview({
      env: { ...env, BROWSER: FAKE_BROWSER },
      origin: "https://flamingo.test",
      auth,
      databaseId,
      launcher: launchSpy,
    });
    expect(res2.status).toBe(200);
    expect(res2.headers.get("X-Site-Preview-Cache")).toBe("HIT");
    expect(launchSpy).toHaveBeenCalledTimes(1);

    // Conditional request with matching ETag -> 304 Not Modified
    const res304 = await renderOrServeSitePreview({
      env: { ...env, BROWSER: FAKE_BROWSER },
      origin: "https://flamingo.test",
      auth,
      databaseId,
      ifNoneMatch: etag1,
      launcher: launchSpy,
    });
    expect(res304.status).toBe(304);
    expect(launchSpy).toHaveBeenCalledTimes(1);

    // An unauthorized non-member caller is denied even when an R2 cache exists
    const outsiderAuth: AuthContext = {
      orgId,
      principalType: "user",
      uid: "usr_outsider",
      issuer: null,
      member: null,
      dbRoles: [],
      agent: null,
      session: null,
      claims: {},
      scopes: [],
    };
    await expect(
      renderOrServeSitePreview({
        env: { ...env, BROWSER: FAKE_BROWSER },
        origin: "https://flamingo.test",
        auth: outsiderAuth,
        databaseId,
        launcher: launchSpy,
      }),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });

    // Editing the page invalidates the cached preview version
    await dbStub.updateRecord(auth, pageRec.path, {
      body: "<!doctype html><title>App v2</title><main>Updated</main>",
    });
    expect((await orgStub.getDatabaseMeta(databaseId))?.sitePreviewCached).toBe(false);

    // If Browser Rendering fails transiently, stale R2 screenshot is served cleanly
    const failingLauncher: PreviewBrowserLauncher = async () => {
      throw new Error("429 Browser Rendering rate limit");
    };
    const staleRes = await renderOrServeSitePreview({
      env: { ...env, BROWSER: FAKE_BROWSER },
      origin: "https://flamingo.test",
      auth,
      databaseId,
      launcher: failingLauncher,
    });
    expect(staleRes.status).toBe(200);
    expect(staleRes.headers.get("X-Site-Preview-Cache")).toBe("STALE");

    // Once Browser Rendering recovers, a fresh MISS updates the cache
    const secondFake = createFakeLauncher({ title: "App v2", contentHeight: 800 });
    const resFresh = await renderOrServeSitePreview({
      env: { ...env, BROWSER: FAKE_BROWSER },
      origin: "https://flamingo.test",
      auth,
      databaseId,
      launcher: secondFake.launcher,
    });
    expect(resFresh.status).toBe(200);
    expect(resFresh.headers.get("X-Site-Preview-Cache")).toBe("MISS");
    expect(resFresh.headers.get("ETag")).not.toBe(etag1);
    expect((await orgStub.getDatabaseMeta(databaseId))?.sitePreviewCached).toBe(true);

    // Deleting the database cleans up the R2 preview object
    await orgStub.deleteDatabase({ databaseId, confirmDatabaseId: databaseId });
    expect(await env.ASSETS_BUCKET.get(r2Key)).toBeNull();
  });

  it("executes click, fill, and wait preview actions in order before capturing (#16585)", async () => {
    const fake = createFakeLauncher({ title: "Interactive Preview" });
    const result = await previewPage(
      { ...env, BROWSER: FAKE_BROWSER },
      "https://flamingo.test",
      {
        orgId: "org_preview_actions",
        principalType: "user",
        uid: "usr_preview_actions",
        issuer: null,
        member: { id: "mem_1", roles: ["admin"], dbGrants: ["*"] },
        dbRoles: ["owner"],
        agent: null,
        session: null,
        claims: {},
        scopes: [],
      },
      {
        html: "<!doctype html><input id='q'><button id='go'>Go</button>",
        device: "desktop",
        colorScheme: "dark",
        fullPage: false,
        hideChrome: false,
        waitMs: 0,
        actions: [
          { op: "fill", selector: "#q", value: "hello" },
          { op: "click", selector: "#go" },
          { op: "wait", ms: 10 },
        ],
      },
      fake.launcher,
    );
    expect(result.title).toBe("Interactive Preview");
    expect(fake.state().actionsRun).toEqual([
      "waitForSelector:#q",
      "fill:#q=hello",
      "waitForSelector:#go",
      "click:#go",
    ]);
  });
});
