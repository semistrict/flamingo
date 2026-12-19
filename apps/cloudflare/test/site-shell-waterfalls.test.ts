import { SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  doNames,
  FlamingoError,
  RESERVED_PAGES_COLLECTION,
  type AuthContext,
  type DatabaseTemplateInfo,
} from "@flamingo/protocol";
import type { Env } from "../src/env.ts";
import { handleSitePageRequest } from "../src/sites/pages.ts";
import { mintSitePreviewToken, SITE_PREVIEW_COOKIE } from "../src/sites/preview-token.ts";
import { SHELL_CONFIG_ELEMENT_ID, type ShellConfig } from "../src/sites/shell-config.ts";
import { isLikelyHtmlSiteRoute } from "../src/sites/pages/shell.ts";
import { mergeVisibleTemplates } from "../src/templates.ts";
import { BUILTIN_STARTER_TEMPLATES } from "../src/starters.ts";
import { env as realEnv } from "./env.ts";
import { setup } from "./code-setup.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";

function extractShellConfig(html: string): ShellConfig {
  const escapedId = SHELL_CONFIG_ELEMENT_ID.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<script[^>]*id="${escapedId}"[^>]*>([\\s\\S]*?)</script>`).exec(html);
  if (!match?.[1]) throw new Error("Missing embedded ShellConfig script in HTML");
  return JSON.parse(match[1]) as ShellConfig;
}

function makeFakeCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: vi.fn((p: Promise<unknown>) => {
      pending.push(p);
    }),
    passThroughOnException: vi.fn(),
  } as unknown as ExecutionContext;
  return { ctx, pending };
}

function createBearerShellFixture(opts: {
  contentType?: string;
  viewerIsOwner?: boolean;
  starred?: boolean;
  memberRoles?: string[];
  dbRoles?: string[];
} = {}) {
  const contentType = opts.contentType ?? "text/html; charset=utf-8";
  const page = {
    pageId: "pg_home",
    route: "/",
    databaseName: "Demo App",
    contentType,
    body: "<!doctype html><html><body>Hi</body></html>",
    etag: '"p-abc"',
    cacheControl: "no-store",
    ...(opts.viewerIsOwner !== undefined ? { viewerIsOwner: opts.viewerIsOwner } : {}),
  };

  const db = {
    resolveSitePage: vi.fn(async (): Promise<typeof page | null> => page),
    getPrincipalRoles: vi.fn(async () => opts.dbRoles ?? ["owner"]),
  };
  const org = {
    verifyApiKey: vi.fn(async () => ({
      orgId: "org_wave31",
      principalId: "usr_alice",
      principalType: "user" as const,
      scopes: ["*"],
    })),
    memberTeams: vi.fn(async () => []),
    getOrgThemeState: vi.fn(async () => ({ record: null, version: 5 })),
  };
  const member = {
    getMemberContext: vi.fn(async () => ({
      id: "mem_org_wave31:usr_alice",
      roles: opts.memberRoles ?? ["member"],
      dbGrants: ["*"],
      teams: [],
      isGuest: false,
    })),
    getDatabaseWorkspaceState: vi.fn(async () => ({
      databaseId: "db_1",
      starred: opts.starred ?? true,
      starredAt: opts.starred === false ? null : "2026-12-19T10:00:00.000Z",
      lastOpenedAt: null,
      lastOpenedSurface: null,
      openCount: 0,
      lastEditedAt: null,
      muted: false,
    })),
    recordDatabaseOpen: vi.fn(async () => ({
      databaseId: "db_1",
      starred: opts.starred ?? true,
      starredAt: opts.starred === false ? null : "2026-12-19T10:00:00.000Z",
      lastOpenedAt: "2026-12-19T12:00:00.000Z",
      lastOpenedSurface: "site" as const,
      openCount: 1,
      lastEditedAt: null,
      muted: false,
    })),
  };

  const env = {
    SESSION_SECRET: "wave31-test-session-secret",
    ORG_DO: { getByName: () => org },
    DATABASE_DO: { getByName: () => db },
    MEMBER_DO: { getByName: () => member },
    USER_DO: { getByName: () => ({ getUser: async () => ({ displayName: "Alice" }) }) },
  } as unknown as Env;

  const bearer = "flg_org_wave31_key_test1_0123456789abcdef0123456789abcdef";
  return { env, db, org, member, page, bearer };
}

describe("Wave 31A — Hosted site shell DO waterfalls & duplicate role RPC elimination", () => {
  it("classifies likely HTML vs non-HTML site routes via isLikelyHtmlSiteRoute", () => {
    expect(isLikelyHtmlSiteRoute("")).toBe(true);
    expect(isLikelyHtmlSiteRoute("/")).toBe(true);
    expect(isLikelyHtmlSiteRoute("index.html")).toBe(true);
    expect(isLikelyHtmlSiteRoute("/docs/GUIDE.HTM")).toBe(true);
    expect(isLikelyHtmlSiteRoute("/dashboard/settings")).toBe(true);
    expect(isLikelyHtmlSiteRoute("/v1.2/dashboard")).toBe(true);
    expect(isLikelyHtmlSiteRoute("app.js")).toBe(false);
    expect(isLikelyHtmlSiteRoute("assets/main.mjs")).toBe(false);
    expect(isLikelyHtmlSiteRoute("styles.css")).toBe(false);
    expect(isLikelyHtmlSiteRoute("logo.png")).toBe(false);
    expect(isLikelyHtmlSiteRoute("photo.JPG")).toBe(false);
    expect(isLikelyHtmlSiteRoute("hero.webp")).toBe(false);
    expect(isLikelyHtmlSiteRoute("favicon.ico")).toBe(false);
    expect(isLikelyHtmlSiteRoute("font.woff2")).toBe(false);
    expect(isLikelyHtmlSiteRoute("data.json")).toBe(false);
    expect(isLikelyHtmlSiteRoute("bundle.js.map")).toBe(false);
    expect(isLikelyHtmlSiteRoute("robots.txt")).toBe(false);
    expect(isLikelyHtmlSiteRoute("sitemap.xml")).toBe(false);
    expect(isLikelyHtmlSiteRoute("guide.pdf")).toBe(false);
    expect(isLikelyHtmlSiteRoute("/v1.2")).toBe(false);
  });

  it("invokes DATABASE_DO.getPrincipalRoles 0 times on normal HTML shell load (down from 2)", async () => {
    const { env, db, org, member, bearer } = createBearerShellFixture({ viewerIsOwner: true });
    const { ctx, pending } = makeFakeCtx();
    const url = new URL("https://flamingo.test/sites/org_wave31/db_1/");
    const res = await handleSitePageRequest(
      new Request(url, { headers: { Authorization: `Bearer ${bearer}` } }),
      env,
      url,
      ctx,
    );

    expect(res?.status).toBe(200);
    expect(db.getPrincipalRoles).toHaveBeenCalledTimes(0);
    expect(org.getOrgThemeState).toHaveBeenCalledTimes(1);
    const config = extractShellConfig(await res!.text());
    expect(config.viewerIsOwner).toBe(true);
    await Promise.all(pending);
    expect(member.recordDatabaseOpen).toHaveBeenCalledTimes(1);
  });

  it("starts ORG_DO.getOrgThemeState concurrently with DATABASE_DO.resolveSitePage on HTML routes and does not block response on recordDatabaseOpen", async () => {
    const { env, db, org, member, page, bearer } = createBearerShellFixture({ viewerIsOwner: true });
    const pageGate = Promise.withResolvers<typeof page>();
    db.resolveSitePage.mockReturnValueOnce(pageGate.promise);

    const openGate = Promise.withResolvers<Awaited<ReturnType<typeof member.recordDatabaseOpen>>>();
    member.recordDatabaseOpen.mockReturnValueOnce(openGate.promise);

    const { ctx } = makeFakeCtx();
    const url = new URL("https://flamingo.test/sites/org_wave31/db_1/dashboard");
    const responsePromise = handleSitePageRequest(
      new Request(url, { headers: { Authorization: `Bearer ${bearer}` } }),
      env,
      url,
      ctx,
    );

    await vi.waitFor(() => expect(db.resolveSitePage).toHaveBeenCalledTimes(1));
    // Theme MUST already be in flight concurrently with resolveSitePage (not sequentially after!)
    expect(org.getOrgThemeState).toHaveBeenCalledTimes(1);
    // Recents write MUST NOT fire before resolveSitePage succeeds!
    expect(member.recordDatabaseOpen).toHaveBeenCalledTimes(0);

    pageGate.resolve(page);
    // Response MUST resolve immediately without waiting for openGate (recordDatabaseOpen runs in waitUntil)
    const res = await responsePromise;
    expect(res?.status).toBe(200);
    expect(member.recordDatabaseOpen).toHaveBeenCalledTimes(1);
    expect(ctx.waitUntil).toHaveBeenCalled();

    openGate.resolve({
      databaseId: "db_1",
      starred: true,
      starredAt: null,
      lastOpenedAt: "2026-12-19T12:00:00.000Z",
      lastOpenedSurface: "site",
      openCount: 1,
      lastEditedAt: null,
      muted: false,
    });
  });

  it("never calls ORG_DO.getOrgThemeState on non-HTML asset routes like /app.js and still handles dotted SPA HTML fallback", async () => {
    const { env, db, org, member, bearer } = createBearerShellFixture({
      contentType: "application/javascript; charset=utf-8",
    });
    const url = new URL("https://flamingo.test/sites/org_wave31/db_1/app.js");
    const res = await handleSitePageRequest(
      new Request(url, { headers: { Authorization: `Bearer ${bearer}` } }),
      env,
      url,
    );
    expect(res?.status).toBe(302);
    expect(org.getOrgThemeState).toHaveBeenCalledTimes(0);
    expect(member.getDatabaseWorkspaceState).toHaveBeenCalledTimes(0);
    expect(member.recordDatabaseOpen).toHaveBeenCalledTimes(0);
    expect(db.getPrincipalRoles).toHaveBeenCalledTimes(0);

    // Dotted route like /v1.2 that resolves to HTML SPA fallback skips eager theme before resolveSitePage,
    // then fetches theme afterwards once HTML is confirmed.
    const htmlPage = {
      pageId: "pg_spa",
      route: "/",
      databaseName: "Demo App",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><html><body>SPA</body></html>",
      etag: '"p-spa"',
      cacheControl: "no-store",
      viewerIsOwner: false,
    };
    const gate = Promise.withResolvers<typeof htmlPage>();
    db.resolveSitePage.mockReturnValueOnce(gate.promise);
    const spaUrl = new URL("https://flamingo.test/sites/org_wave31/db_1/v1.2");
    const spaPending = handleSitePageRequest(
      new Request(spaUrl, { headers: { Authorization: `Bearer ${bearer}` } }),
      env,
      spaUrl,
    );
    await vi.waitFor(() => expect(db.resolveSitePage).toHaveBeenCalledTimes(2));
    expect(org.getOrgThemeState).toHaveBeenCalledTimes(0);
    gate.resolve(htmlPage);
    const spaRes = await spaPending;
    expect(spaRes?.status).toBe(200);
    expect(org.getOrgThemeState).toHaveBeenCalledTimes(1);
    expect(extractShellConfig(await spaRes!.text()).viewerIsOwner).toBe(false);
  });

  it("never invokes MEMBER_DO.recordDatabaseOpen on 404 or forbidden pages", async () => {
    const { env, db, member, bearer } = createBearerShellFixture();
    db.resolveSitePage.mockResolvedValueOnce(null);
    const url404 = new URL("https://flamingo.test/sites/org_wave31/db_1/missing");
    const res404 = await handleSitePageRequest(
      new Request(url404, { headers: { Authorization: `Bearer ${bearer}` } }),
      env,
      url404,
    );
    expect(res404?.status).toBe(404);
    expect(member.recordDatabaseOpen).toHaveBeenCalledTimes(0);

    db.resolveSitePage.mockRejectedValueOnce(new FlamingoError("RULE_DENIED", "Forbidden"));
    const urlForbidden = new URL("https://flamingo.test/sites/org_wave31/db_1/secret");
    await expect(
      handleSitePageRequest(
        new Request(urlForbidden, { headers: { Authorization: `Bearer ${bearer}` } }),
        env,
        urlForbidden,
      ),
    ).rejects.toMatchObject({ code: "RULE_DENIED" });
    expect(member.recordDatabaseOpen).toHaveBeenCalledTimes(0);
  });

  it("computes viewerIsOwner accurately inside DatabaseDO.resolveSitePage for owner, member, and roleSimulation and reflects MemberDO starred state", async () => {
    const t = await setup("site-shell-owner-sim");
    await t.dbStub.createRecord(t.owner, RESERVED_PAGES_COLLECTION, {
      route: "/",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><html><body>Hello</body></html>",
    });

    // 1. Real DatabaseDO.resolveSitePage returns viewerIsOwner=true for DB owner (even when auth.dbRoles is empty!)
    const ownerPage = await t.dbStub.resolveSitePage({ ...t.owner, dbRoles: [] }, "/");
    expect((ownerPage as { viewerIsOwner?: boolean } | null)?.viewerIsOwner).toBe(true);

    // 2. Real DatabaseDO.resolveSitePage returns viewerIsOwner=false for non-owner member
    const memberPage = await t.dbStub.resolveSitePage({ ...t.member, dbRoles: [] }, "/");
    expect((memberPage as { viewerIsOwner?: boolean } | null)?.viewerIsOwner).toBe(false);

    // 3. Real DatabaseDO.resolveSitePage returns viewerIsOwner=false under roleSimulation of ["member"]
    const simulatedAuth: AuthContext = {
      ...t.owner,
      member: { id: `mem_${t.owner.orgId}:${t.owner.uid}`, roles: [], dbGrants: [t.databaseId] },
      dbRoles: ["member"],
      roleSimulation: {
        roles: ["member"],
        authorizedByUid: t.owner.uid!,
        authorizedByPrincipalType: "user",
      },
    };
    const simPage = await t.dbStub.resolveSitePage(simulatedAuth, "/");
    expect((simPage as { viewerIsOwner?: boolean } | null)?.viewerIsOwner).toBe(false);

    // Verify preview cookie with roleSimulation produces viewerIsOwner=false in embedded ShellConfig
    const { env, db } = createBearerShellFixture({ viewerIsOwner: false, dbRoles: ["owner"] });
    const simToken = await mintSitePreviewToken(env, {
      auth: {
        orgId: "org_wave31",
        uid: "usr_alice",
        principalType: "user",
        issuer: null,
        member: { id: "mem_org_wave31:usr_alice", roles: [], dbGrants: ["db_1"] },
        dbRoles: ["member"],
        claims: {},
        scopes: ["*"],
        agent: null,
        session: null,
        roleSimulation: {
          roles: ["member"],
          authorizedByUid: "usr_alice",
          authorizedByPrincipalType: "user",
        },
      },
      orgId: "org_wave31",
      databaseId: "db_1",
      hideChrome: false,
    });
    const simUrl = new URL("https://flamingo.test/sites/org_wave31/db_1/");
    const simRes = await handleSitePageRequest(
      new Request(simUrl, { headers: { Cookie: `${SITE_PREVIEW_COOKIE}=${simToken}` } }),
      env,
      simUrl,
    );
    expect(simRes?.status).toBe(200);
    expect(extractShellConfig(await simRes!.text()).viewerIsOwner).toBe(false);
    expect(db.resolveSitePage).toHaveBeenCalledTimes(1);

    // End-to-end Bouncer cookie session via SELF.fetch verifies starred state reflects MemberDO
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const cookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "usr_shell_star",
          name: "Star Viewer",
          org_id: "org_shell_star",
          org_name: "Star Org",
          roles: ["admin"],
          permissions: ["db:manage"],
        }),
      });
      const createDbRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: APP_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Starred Site" }),
      });
      expect(createDbRes.status).toBe(201);
      const created = (await createDbRes.json()) as { id: string; orgId: string; ownerId: string };
      const realDb = realEnv.DATABASE_DO.getByName(doNames.database(created.orgId, created.id));
      await realDb.createRecord(
        {
          orgId: created.orgId,
          uid: created.ownerId,
          principalType: "user",
          issuer: null,
          member: { id: `mem_${created.orgId}:${created.ownerId}`, roles: ["admin"], dbGrants: ["*"] },
          dbRoles: ["owner"],
          claims: {},
          scopes: ["*"],
          agent: null,
          session: null,
        },
        RESERVED_PAGES_COLLECTION,
        { route: "/", contentType: "text/html; charset=utf-8", body: "<!doctype html><html><body>Hi</body></html>" },
      );

      const unstarredRes = await SELF.fetch(`${APP_ORIGIN}/sites/${created.orgId}/${created.id}/`, {
        headers: { Cookie: cookie },
      });
      expect(unstarredRes.status).toBe(200);
      const unstarredCfg = extractShellConfig(await unstarredRes.text());
      expect(unstarredCfg.viewerIsOwner).toBe(true);
      expect(unstarredCfg.starred).toBe(false);

      const realMember = realEnv.MEMBER_DO.getByName(doNames.member(created.orgId, created.ownerId));
      await realMember.setDatabaseStarred(created.id, true);

      const starredRes = await SELF.fetch(`${APP_ORIGIN}/sites/${created.orgId}/${created.id}/`, {
        headers: { Cookie: cookie },
      });
      expect(starredRes.status).toBe(200);
      const starredCfg = extractShellConfig(await starredRes.text());
      expect(starredCfg.viewerIsOwner).toBe(true);
      expect(starredCfg.starred).toBe(true);
    } finally {
      restore();
    }
  });
});

describe("Wave 31A — OrgDO.getOverview templates & mergeVisibleTemplates zero-RPC fast path", () => {
  it("returns org templates inside OrgDO.getOverview for non-guests and [] for guests", async () => {
    const t = await setup("overview-templates");
    const orgStub = realEnv.ORG_DO.getByName(doNames.org(t.owner.orgId));
    await orgStub.setDatabaseTemplate(t.databaseId, {
      title: "Team Tracker",
      description: "Starter template for the team",
      visibility: "org",
    });

    const memberOverview = await orgStub.getOverview(t.owner);
    expect((memberOverview as { templates?: DatabaseTemplateInfo[] }).templates).toEqual([
      expect.objectContaining({
        orgId: t.owner.orgId,
        databaseId: t.databaseId,
        title: "Team Tracker",
        visibility: "org",
      }),
    ]);

    const guestOverview = await orgStub.getOverview({
      ...t.member,
      isGuest: true,
      member: { ...t.member.member!, roles: ["guest"], isGuest: true },
    });
    expect((guestOverview as { templates?: DatabaseTemplateInfo[] }).templates).toEqual([]);
  });

  it("mergeVisibleTemplates makes 0 DO RPCs when FEATURED_TEMPLATES is unset", async () => {
    const getByName = vi.fn(() => {
      throw new Error("Should not call ORG_DO when FEATURED_TEMPLATES is unset");
    });
    const env = { ORG_DO: { getByName } } as unknown as Env;
    const own: DatabaseTemplateInfo[] = [
      {
        orgId: "org_1",
        databaseId: "db_tpl",
        title: "My Org Template",
        description: "Reusable app",
        visibility: "org",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
    ];
    const merged = await mergeVisibleTemplates(env, own);
    expect(getByName).not.toHaveBeenCalled();
    expect(merged).toEqual([...own, ...BUILTIN_STARTER_TEMPLATES]);
  });
});
