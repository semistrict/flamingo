import { getEffectiveRoles, isDatabaseOwner } from "@flamingo/core";
import { currentSiteAuth } from "../src/sites/viewer.ts";
import { env } from "./env.ts";
import { describe, expect, it, vi } from "vitest";
import {
  createId,
  doNames,
  type AuthContext,
  type SitePreviewInput,
  type RecordEnvelope,
  type OrgOverview,
} from "@flamingo/protocol";
import {
  createCdpBrowserWorker,
  normalizeBoundCdpUrl,
  resolveCdpWebSocketHttpUrl,
  type PreviewBrowserLauncher,
} from "../src/sites/preview-browser.ts";
import { normalizePreviewRoute, previewPage, sanitizeDiagnosticUrl } from "../src/sites/preview.ts";
import { renderOrServeSitePreview } from "../src/sites/site-preview.ts";
import { submitSitePreview } from "../src/sites/submit-preview.ts";
import { createDatabase } from "../src/site-catalog.ts";
import { SITE_PREVIEW_COOKIE, readSitePreviewToken } from "../src/sites/preview-token.ts";
import { createFakeLauncher, FAKE_BROWSER, FAKE_PNG_B64 } from "./fake-browser.ts";
import { deployTestSiteDo } from "./git-site-helper.ts";


function defaultInput(overrides: Partial<SitePreviewInput> = {}): SitePreviewInput {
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
    siteGrants: ["*"],
  });
  const dbMeta = await orgStub.createDatabase({ name: "preview-db", ownerId });
  const dbStub = env.DATABASE_DO.getByName(doNames.site(orgId, dbMeta.id));
  const auth: AuthContext = {
    orgId,
    principalType: "user",
    uid: ownerId,
    issuer: null,
    member: { id: `mem_${orgId}:${ownerId}`, roles: ["admin", "member"], siteGrants: ["*"] },
    siteRoles: ["owner"],
    agent: null,
    session: null,
    claims: {},
    scopes: ["*"],
  };
  return { orgId, ownerId, databaseId: dbMeta.id, orgStub, dbStub, auth };
}

describe("site_preview (Cloudflare Browser Rendering)", () => {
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
        { url: "https://flamingo.test/__flamingo/client.js", resourceType: "script" },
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
    // Flamingo's own /__flamingo/ and /fonts/ allowed; external host aborted once without duplicate failedRequest entry.
    expect(st.continued).toEqual([
      "https://flamingo.test/__flamingo/client.js",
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
        siteId: databaseId,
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

    // Preview cookie is HttpOnly, SameSite=Strict, and sealed strictly to this site.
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
    expect(await readSitePreviewToken(env, String(st.cookies[0]!.value), { orgId, databaseId: "site_other" })).toBeNull();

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
    await deployTestSiteDo(
      dbStub,
      auth,
      {
        "index.html": "<!doctype html><h1>Saved Site</h1>",
        "app.js": "console.log(1);",
      },
      { settings: { spa: false } },
    );

    const neverLaunch = vi.fn<PreviewBrowserLauncher>();

    // Missing route fails before browser launch
    await expect(
      previewPage({ ...env, BROWSER: FAKE_BROWSER }, "https://flamingo.test", auth, defaultInput({ siteId: databaseId, route: "/nope" }), neverLaunch),
    ).rejects.toThrow("No page matches route '/nope'");

    // Non-HTML route fails before browser launch
    await expect(
      previewPage({ ...env, BROWSER: FAKE_BROWSER }, "https://flamingo.test", auth, defaultInput({ siteId: databaseId, route: "/app.js" }), neverLaunch),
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
      defaultInput({ siteId: databaseId, route: "/" }),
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

    // 2. Non-HTML assets alone in Git do not count as a hosted site
    await deployTestSiteDo(dbStub, auth, {
      "styles.css": "body { color: pink; }",
    });
    expect(await orgStub.getDatabaseMeta(databaseId)).toMatchObject({
      hasSite: false,
      siteRoute: null,
    });

    // 3. Adding a non-root HTML page sets hasSite: true (its route is content: the organization is not told it)
    await deployTestSiteDo(dbStub, auth, {
      "styles.css": "body { color: pink; }",
      "dashboard.html": "<!doctype html><title>Dashboard</title><h1>Dash</h1>",
    });
    const withDash = await orgStub.getDatabaseMeta(databaseId);
    expect(withDash).toMatchObject({
      hasSite: true,
      siteRoute: null,
      sitePreviewCached: false,
    });
    expect(await dbStub.siteEntryRoute()).toBe("/dashboard.html");
    expect(withDash?.sitePreviewVersion).toBeTruthy();

    // 4. Adding a root 'index.html' makes '/' the primary siteRoute and changes sitePreviewVersion
    await deployTestSiteDo(dbStub, auth, {
      "styles.css": "body { color: pink; }",
      "dashboard.html": "<!doctype html><title>Dashboard</title><h1>Dash</h1>",
      "index.html": "<!doctype html><title>Home</title><h1>Welcome</h1>",
    });
    const withHome = await orgStub.getDatabaseMeta(databaseId);
    expect(withHome).toMatchObject({
      hasSite: true,
      siteRoute: "/",
      sitePreviewCached: false,
    });
    expect(withHome?.sitePreviewVersion).not.toBe(withDash?.sitePreviewVersion);

    // 5. Updating a sibling CSS file in Git bumps sitePreviewVersion
    await deployTestSiteDo(dbStub, auth, {
      "styles.css": "body { color: hotpink; }",
      "dashboard.html": "<!doctype html><title>Dashboard</title><h1>Dash</h1>",
      "index.html": "<!doctype html><title>Home</title><h1>Welcome</h1>",
    });
    const afterCssUpdate = await orgStub.getDatabaseMeta(databaseId);
    expect(afterCssUpdate?.sitePreviewVersion).not.toBe(withHome?.sitePreviewVersion);

    // 6. Changing the org theme bumps the theme component of sitePreviewVersion
    await orgStub.setOrgTheme({ appearance: "light" }, auth.uid);
    const afterThemeChange = await orgStub.getDatabaseMeta(databaseId);
    expect(afterThemeChange?.sitePreviewVersion).toMatch(/-t1$/);
    expect(afterThemeChange?.sitePreviewVersion).not.toBe(afterCssUpdate?.sitePreviewVersion);

    // 7. Lazy backfill: resetting site metadata to NULL re-syncs from DatabaseDO on getOverview()
    await orgStub.resetDatabaseSiteInfo(databaseId);
    const overviewAfterReset = (await orgStub.getOverview(auth)) as unknown as OrgOverview;
    expect(overviewAfterReset.sites.find((d) => d.id === databaseId)).toMatchObject({
      hasSite: true,
      siteRoute: "/",
      sitePreviewVersion: afterThemeChange?.sitePreviewVersion,
    });

    // 8. Removing all HTML pages flips hasSite back to false
    await deployTestSiteDo(dbStub, auth, {
      "styles.css": "body { color: hotpink; }",
      "dashboard.html": "<!doctype html><title>Dashboard</title><h1>Dash</h1>",
    });
    expect(await orgStub.getDatabaseMeta(databaseId)).toMatchObject({
      hasSite: true,
      siteRoute: null,
    });
    await deployTestSiteDo(dbStub, auth, {
      "styles.css": "body { color: hotpink; }",
    });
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

    // Deploy a root HTML page via Git
    await deployTestSiteDo(dbStub, auth, {
      "index.html": "<!doctype html><title>App</title><main>Hello</main>",
    });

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

    const viewer = await currentSiteAuth(env, previewPayload!.auth, databaseId);
    expect(viewer.uid).toBe("flamingo:site-preview");
    expect(viewer.claims).toEqual({});
    expect(getEffectiveRoles(viewer)).toEqual(["member"]);
    expect(isDatabaseOwner(viewer)).toBe(false);
    expect(JSON.stringify(previewPayload!.auth)).not.toContain(auth.uid!);

    // OrgDO now reports sitePreviewCached: true and R2 holds the PNG
    const metaCached = await orgStub.getDatabaseMeta(databaseId);
    expect(metaCached?.sitePreviewCached).toBe(true);
    // Stored under a customer key derived from the database's data key (its id is in the name).
    const r2Key = ((await orgStub.getDatabaseSitePreviewState(databaseId)) as { sitePreviewKey: string }).sitePreviewKey;
    expect(r2Key).toMatch(new RegExp(`^site-previews/${orgId}/${databaseId}\\.dk_.*\\.png$`));
    expect(await env.ASSETS_BUCKET.head(r2Key)).not.toBeNull();

    // A guest with access to the HTML cannot reuse a member's rendering, even conditionally.
    await expect(renderOrServeSitePreview({
      env, origin: "https://flamingo.test", auth: { ...auth, isGuest: true }, databaseId,
      ifNoneMatch: etag1, launcher: launchSpy,
    })).rejects.toMatchObject({ code: "FORBIDDEN_SCOPE" });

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
      siteRoles: [],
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

    // Updating the site invalidates the cached preview version
    await deployTestSiteDo(dbStub, auth, {
      "index.html": "<!doctype html><title>App v2</title><main>Updated</main>",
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

    // An older thumbnail could contain a requester's private data. Never serve it on error.
    const stored = await orgStub.getDatabaseSitePreviewState(databaseId);
    await orgStub.setDatabaseSitePreview({
      databaseId, objectKey: r2Key, keyId: stored!.sitePreviewKeyId, previewVersion: "v1-t0", source: "rendered",
    });
    await expect(renderOrServeSitePreview({
      env: { ...env, BROWSER: FAKE_BROWSER }, origin: "https://flamingo.test",
      auth, databaseId, launcher: failingLauncher,
    })).rejects.toThrow();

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
    expect(await env.ASSETS_BUCKET.head(r2Key)).toBeNull();
  });

  describe("previews submitted by clients (site_manage set_preview)", () => {
    const ORIGIN = "https://flamingo.test";
    const withoutBrowser = { ...env, BROWSER: undefined };
    /** The start of a PNG of this size, told apart from others by `mark`. */
    const png = (width: number, height: number, mark = 0) => {
      const bytes = new Uint8Array(40);
      bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
      const view = new DataView(bytes.buffer);
      view.setUint32(16, width);
      view.setUint32(20, height);
      bytes[39] = mark;
      return btoa(String.fromCharCode(...bytes));
    };
    const deployed = async () => {
      const site = await seedOrgDb();
      const deploy = (text: string) => deployTestSiteDo(site.dbStub, site.auth, { "index.html": `<!doctype html><title>${text}</title>` });
      await deploy("One");
      const view = (options: Partial<Parameters<typeof renderOrServeSitePreview>[0]> = {}) =>
        renderOrServeSitePreview({ env: withoutBrowser, origin: ORIGIN, auth: site.auth, databaseId: site.databaseId, ...options });
      const submit = (contentBase64: string, auth: AuthContext = site.auth) =>
        submitSitePreview(env, auth, { siteId: site.databaseId, contentBase64 });
      return { ...site, deploy, view, submit };
    };
    const imageOf = async (response: Response) => btoa(String.fromCharCode(...new Uint8Array(await response.arrayBuffer())));

    it("shows a submitted image on a server without a browser, also once the site has changed", async () => {
      const { orgStub, databaseId, deploy, view, submit } = await deployed();
      await expect(view()).rejects.toMatchObject({ details: { missingFeature: "browser" } });

      const before = (await orgStub.getDatabaseMeta(databaseId))!.sitePreviewVersion;
      expect(await submit(png(1280, 800))).toMatchObject({ siteId: databaseId, width: 1280, height: 800, sizeBytes: 40 });
      const meta = (await orgStub.getDatabaseMeta(databaseId))!;
      expect(meta.sitePreviewCached).toBe(true);
      // The Console loads an image again when this changes, also after it failed to load one.
      expect(meta.sitePreviewVersion).not.toBe(before);

      const shown = await view();
      expect(shown.headers.get("X-Site-Preview-Cache")).toBe("HIT");
      expect(shown.headers.get("Content-Type")).toBe("image/png");
      expect(await imageOf(shown)).toBe(png(1280, 800));

      await deploy("Two");
      const stale = await view();
      expect(stale.headers.get("X-Site-Preview-Cache")).toBe("STALE");
      expect(await imageOf(stale)).toBe(png(1280, 800));
    });

    it("shows a submitted image instead of rendering, until the site changes", async () => {
      const { orgStub, databaseId, deploy, view, submit } = await deployed();
      const browser = { env: { ...env, BROWSER: FAKE_BROWSER }, launcher: createFakeLauncher({ title: "App", contentHeight: 800 }).launcher };
      const rendered = await view(browser);
      const renderedKey = (await orgStub.getDatabaseSitePreviewState(databaseId))!.sitePreviewKey!;

      await submit(png(1280, 800, 1));
      expect(await env.ASSETS_BUCKET.head(renderedKey)).toBeNull();
      // Whoever has the rendered image cached gets the submitted one.
      const first = await view({ ...browser, ifNoneMatch: rendered.headers.get("ETag") });
      expect(first.status).toBe(200);
      expect(await imageOf(first)).toBe(png(1280, 800, 1));
      expect((await view({ ...browser, ifNoneMatch: first.headers.get("ETag") })).status).toBe(304);
      expect(await imageOf(await view({ ...browser, forceRefresh: true }))).toBe(png(1280, 800, 1));

      const submittedKey = (await orgStub.getDatabaseSitePreviewState(databaseId))!.sitePreviewKey!;
      await deploy("Two");
      expect((await view(browser)).headers.get("X-Site-Preview-Cache")).toBe("MISS");
      expect(await env.ASSETS_BUCKET.head(submittedKey)).toBeNull();
    });

    it("keeps an image submitted while the server was rendering one", async () => {
      const { databaseId, orgStub, view, submit } = await deployed();
      const { launcher } = createFakeLauncher({ title: "App", contentHeight: 800 });
      await view({
        env: { ...env, BROWSER: FAKE_BROWSER },
        launcher: async (binding) => {
          await submit(png(1280, 800, 2));
          return launcher(binding);
        },
      });
      expect(await imageOf(await view())).toBe(png(1280, 800, 2));
      const { objects } = await env.ASSETS_BUCKET.list({ prefix: `site-previews/${(await orgStub.getDatabaseMeta(databaseId))!.orgId}/` });
      expect(objects.map(({ key }) => key)).toEqual([expect.stringContaining(`${databaseId}.submitted.`)]);
    });

    it("takes only PNGs of a sensible size, for a site with a page, from its owners", async () => {
      const { auth, submit } = await deployed();
      await expect(submit("not base64!")).rejects.toMatchObject({ code: "INVALID_QUERY" });
      await expect(submit(btoa("<svg onload=alert(1)>".padEnd(60)))).rejects.toMatchObject({ code: "INVALID_QUERY", message: expect.stringContaining("PNG") });
      await expect(submit(png(16, 16))).rejects.toMatchObject({ code: "INVALID_QUERY", details: { width: 16, height: 16 } });
      await expect(submit(png(100_000, 100_000))).rejects.toMatchObject({ code: "INVALID_QUERY" });
      await expect(submit(btoa("x".repeat(2 * 1024 * 1024 + 1)))).rejects.toMatchObject({ code: "ASSET_TOO_LARGE" });

      await expect(submit(png(1280, 800), { ...auth, scopes: ["data:read", "data:write"] })).rejects.toMatchObject({ code: "FORBIDDEN_SCOPE" });
      const memberId = createId("user");
      await env.MEMBER_DO.getByName(doNames.member(auth.orgId, memberId)).upsertMember({
        orgId: auth.orgId, principalId: memberId, principalType: "user", roles: ["member"], siteGrants: ["*"],
      });
      const member: AuthContext = {
        ...auth, uid: memberId, siteRoles: [], member: { id: `mem_${auth.orgId}:${memberId}`, roles: ["member"], siteGrants: ["*"] },
      };
      await expect(submit(png(1280, 800), member)).rejects.toThrow();

      const empty = await seedOrgDb();
      await expect(
        submitSitePreview(env, empty.auth, { siteId: empty.databaseId, contentBase64: png(1280, 800) }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", hint: expect.stringContaining("Deploy the site first") });
    });
  });

  it("executes click, fill, wait, and screenshot preview actions in order before capturing (#16585)", async () => {
    const fake = createFakeLauncher({ title: "Interactive Preview" });
    const result = await previewPage(
      { ...env, BROWSER: FAKE_BROWSER },
      "https://flamingo.test",
      {
        orgId: "org_preview_actions",
        principalType: "user",
        uid: "usr_preview_actions",
        issuer: null,
        member: { id: "mem_1", roles: ["admin"], siteGrants: ["*"] },
        siteRoles: ["owner"],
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
          { op: "screenshot" },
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
    expect(result.steps).toEqual([{ action: 2, height: 800, screenshotBase64: FAKE_PNG_B64 }]);
  });
});
