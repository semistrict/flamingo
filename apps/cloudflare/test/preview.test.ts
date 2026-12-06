import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { BrowserWorker, Frame, HTTPRequest, Page } from "@cloudflare/puppeteer";
import {
  createId,
  doNames,
  type AuthContext,
  type PagePreviewInput,
  type RecordEnvelope,
  type TenantOverview,
} from "@flamingo/protocol";
import {
  normalizePreviewRoute,
  previewPage,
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
    state: () => ({ viewports, userAgents, mediaFeatures, cookies, responded, continued, aborted, closed, visitedUrl }),
  };
}

function defaultInput(overrides: Partial<PagePreviewInput> = {}): PagePreviewInput {
  return {
    device: "desktop",
    fullPage: true,
    colorScheme: "dark",
    as: "caller",
    waitMs: 0,
    hideChrome: true,
    ...overrides,
  };
}

async function seedTenantDb() {
  const tenantId = createId("tenant");
  const ownerId = createId("user");
  const orgStub = env.ORG_DO.getByName(doNames.org(tenantId));
  await orgStub.initTenant({ tenantId, name: "Preview Org", opsLimit: 100_000 });
  const memberStub = env.MEMBER_DO.getByName(doNames.member(tenantId, ownerId));
  await memberStub.upsertMember({
    tenantId,
    principalId: ownerId,
    principalType: "user",
    roles: ["admin", "member"],
    dbGrants: ["*"],
  });
  const dbMeta = await orgStub.createDatabase({ name: "preview-db", ownerId });
  const dbStub = env.DATABASE_DO.getByName(doNames.database(tenantId, dbMeta.id));
  const auth: AuthContext = {
    tenantId,
    principalType: "user",
    uid: ownerId,
    issuer: null,
    member: { id: `mem_${tenantId}:${ownerId}`, roles: ["admin", "member"], dbGrants: ["*"] },
    dbRoles: ["owner"],
    agent: null,
    session: null,
    claims: {},
    scopes: ["*"],
  };
  return { tenantId, ownerId, databaseId: dbMeta.id, orgStub, dbStub, auth };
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
    const { auth } = await seedTenantDb();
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
    expect(docRes?.body).toContain('<style id="flamingo-theme">:root{color-scheme:dark;');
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
    const { tenantId, databaseId, auth } = await seedTenantDb();
    const fake = createFakeLauncher({ title: "Draft Board", contentHeight: 6500 });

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
    expect(st.visitedUrl).toBe(`https://flamingo.test/sites/${tenantId}/${databaseId}/board?tab=open`);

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
    const decoded = await readSitePreviewToken(env, String(st.cookies[0]!.value), { tenantId, databaseId });
    expect(decoded).toMatchObject({ tenantId, databaseId, hideChrome: true });
    expect(await readSitePreviewToken(env, String(st.cookies[0]!.value), { tenantId, databaseId: "db_other" })).toBeNull();

    // Shell and sandbox HTML were both synthesized with CSP and bootstrap injection.
    const shell = st.responded.get(`https://flamingo.test/sites/${tenantId}/${databaseId}/board?tab=open`);
    expect(shell?.body).toContain('sandbox="allow-scripts allow-forms allow-modals"');
    const sandboxEntry = [...st.responded.entries()].find(([u]) => u.includes("/sandbox/"));
    expect(sandboxEntry).toBeDefined();
    expect(sandboxEntry![1].body).toContain("flamingo:location");
    expect(sandboxEntry![1].body).toContain("<div id='app'></div>");

    // Full-page height clamped at 4000px and flagged as truncated.
    expect(result).toMatchObject({
      width: 1024,
      height: 4000,
      contentHeight: 6500,
      route: "/board?tab=open",
      as: "caller",
      truncated: { screenshotHeight: true },
    });
  });

  it("pre-checks saved routes before launching Chromium and closes the browser on errors", async () => {
    const { tenantId, databaseId, dbStub, auth } = await seedTenantDb();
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

    // Private org-only page previewed as anonymous fails with actionable RULE_DENIED before browser launch
    await expect(
      previewPage(
        { ...env, BROWSER: FAKE_BROWSER },
        "https://flamingo.test",
        auth,
        defaultInput({ databaseId, route: "/", as: "anonymous" }),
        neverLaunch,
      ),
    ).rejects.toThrow("Anonymous visitors cannot view '/'");
    expect(neverLaunch).not.toHaveBeenCalled();

    // Saved route launches Chromium against /sites/:tenant/:db/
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
    expect(res.siteUrl).toBe(`https://flamingo.test/sites/${tenantId}/${databaseId}/`);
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
    const { auth } = await seedTenantDb();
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
      '<style id="flamingo-theme">:root{color-scheme:light;',
    );
    expect(st.responded.get("https://flamingo.test/favicon.ico")?.status).toBe(204);
    expect(lightResult.colorScheme).toBe("light");
    expect(lightResult.failedRequests).toEqual([]);
  });

  it("emulates simulated device presets (mobile/tablet) and allows explicit viewport/UA overrides", async () => {
    const { auth } = await seedTenantDb();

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
});

describe("database catalog site tracking & R2-cached home previews", () => {
  it("tracks hasSite/siteRoute/sitePreviewVersion across page creates, updates, deletes, org theme changes, lazy backfill, and templates", async () => {
    const { tenantId, databaseId, auth, orgStub, dbStub } = await seedTenantDb();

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
    const overviewAfterReset = (await orgStub.getOverview()) as unknown as TenantOverview;
    expect(overviewAfterReset.databases.find((d) => d.id === databaseId)).toMatchObject({
      hasSite: true,
      siteRoute: "/",
      sitePreviewVersion: afterThemeChange?.sitePreviewVersion,
    });

    // 8. Instantiating a template database with pages immediately sets hasSite: true
    await setDatabaseTemplate(env, tenantId, databaseId, {
      title: "Site Template",
      description: "Includes a live site",
    });
    const copyMeta = await createDatabase(env, auth, {
      name: "Copied From Template",
      template: `${tenantId}/${databaseId}`,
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
    const { tenantId, databaseId, auth, orgStub, dbStub } = await seedTenantDb();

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
    const previewPayload = await readSitePreviewToken(env, cookieVal, { tenantId, databaseId });
    expect(previewPayload?.hideChrome).toBe(true);

    // OrgDO now reports sitePreviewCached: true and R2 holds the PNG
    const metaCached = await orgStub.getDatabaseMeta(databaseId);
    expect(metaCached?.sitePreviewCached).toBe(true);
    const r2Key = sitePreviewObjectKey(tenantId, databaseId);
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

    // An unauthorized caller is denied by Security Rules even when an R2 cache exists
    const outsiderAuth: AuthContext = {
      tenantId,
      principalType: "anonymous",
      uid: null,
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
    ).rejects.toMatchObject({ code: "RULE_DENIED" });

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
});
