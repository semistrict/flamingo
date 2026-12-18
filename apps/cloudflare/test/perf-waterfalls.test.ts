import { describe, expect, it, vi } from "vitest";
import { FlamingoError, type AuthContext } from "@flamingo/protocol";
import { syncBouncerIdentityToDos } from "../src/bouncer.ts";
import type { Env } from "../src/env.ts";
import { ServerTiming } from "../src/lib/server-timing.ts";
import { handleSitePageRequest } from "../src/sites/pages.ts";
import { mintSitePreviewToken, SITE_PREVIEW_COOKIE } from "../src/sites/preview-token.ts";
import { mintSandboxToken } from "../src/sites/sandbox-token.ts";
import { BUILTIN_STARTER_TEMPLATES } from "../src/starters.ts";
import { listVisibleTemplates, resolveTemplateRef } from "../src/templates.ts";

const auth: AuthContext = {
  orgId: "org", uid: "viewer", principalType: "user", issuer: null,
  member: { id: "member", roles: [], dbGrants: ["db"] },
  dbRoles: [], claims: {}, scopes: ["*"], agent: null, session: null,
};

function siteFixture(contentType: string) {
  const page = {
    databaseName: "Test", contentType, body: "test", etag: '"v1"', cacheControl: "no-store",
  };
  const db = {
    resolveSitePage: vi.fn(async () => page),
    listInstalledExtensionsInternal: vi.fn(async () => []),
    getPrincipalRoles: vi.fn(async () => []),
    getSiteContext: vi.fn(async () => ({ currentUser: { handle: "ada" } })),
  };
  const org = {
    memberTeams: vi.fn(async () => []),
    getOrgThemeState: vi.fn(async () => ({ record: null, version: 3 })),
    listExtensions: vi.fn(async () => []),
    listExtensionsWithSeededDefaults: vi.fn(async () => ({ extensions: [], seededDefaults: ["comments"] })),
  };
  const member = {
    getMemberContext: vi.fn(async () => auth.member),
    recordDatabaseOpen: vi.fn(async () => ({})),
  };
  const env = {
    SESSION_SECRET: crypto.randomUUID(),
    ORG_DO: { getByName: () => org },
    DATABASE_DO: { getByName: () => db },
    MEMBER_DO: { getByName: () => member },
    USER_DO: { getByName: () => ({ getUser: async () => ({ displayName: "Ada" }) }) },
  } as unknown as Env;
  const serve = async (path: string, headers?: HeadersInit) => {
    const url = new URL(path, "https://flamingo.test");
    return (await handleSitePageRequest(new Request(url, { headers }), env, url))!;
  };
  return { db, org, env, member, serve, page };
}

describe("hosted site request stages", () => {
  it("records failed stages as well as successful ones", async () => {
    const timing = new ServerTiming();
    await expect(timing.measure("read", async () => { throw new Error("offline"); })).rejects.toThrow("offline");
    timing.mark("total");
    expect(timing.header()).toMatch(/^read;dur=\d+\.\d, total;dur=\d+\.\d$/);
  });

  it("skips HTML metadata for assets, including conditional reads, and rechecks membership", async () => {
    const { db, org, member, env, serve } = siteFixture("application/javascript");
    const path = `/sandbox/${await mintSandboxToken(env, auth, "db")}/app.js`;
    const asset = await serve(path);
    expect(await asset.text()).toBe("test");
    expect(asset.headers.get("ETag")).toBe('"v1"');
    expect(asset.headers.get("Server-Timing")).toMatch(/auth;dur=.*page;dur=.*total;dur=/);
    const cached = await serve(path, { "If-None-Match": '"v1"' });
    expect(cached.status).toBe(304);
    member.getMemberContext.mockResolvedValueOnce(null);
    expect((await serve(path, { "If-None-Match": '"v1"' })).status).toBe(403);
    expect(db.resolveSitePage).toHaveBeenCalledTimes(2);
    expect(org.getOrgThemeState).not.toHaveBeenCalled();
    expect(org.listExtensions).not.toHaveBeenCalled();
    expect(db.listInstalledExtensionsInternal).not.toHaveBeenCalled();
  });

  it("redirects direct site assets without fetching shell metadata", async () => {
    const { db, org, env, serve } = siteFixture("application/javascript");
    const token = await mintSitePreviewToken(env, { auth, orgId: "org", databaseId: "db", hideChrome: false });
    const response = await serve("/sites/org/db/app", { Cookie: `${SITE_PREVIEW_COOKIE}=${token}` });
    expect(response.status).toBe(302);
    expect(org.getOrgThemeState).not.toHaveBeenCalled();
    expect(org.listExtensions).not.toHaveBeenCalled();
    expect(db.listInstalledExtensionsInternal).not.toHaveBeenCalled();
  });

  it("loads theme and extensions together for HTML even at a script-like SPA route", async () => {
    const { org, db, env, serve } = siteFixture("text/html");
    const theme = Promise.withResolvers<{ record: null; version: number }>();
    org.getOrgThemeState.mockReturnValueOnce(theme.promise);
    const pending = serve(`/sandbox/${await mintSandboxToken(env, auth, "db")}/fallback.js`);
    await vi.waitFor(() => expect(db.listInstalledExtensionsInternal).toHaveBeenCalled());
    expect(org.listExtensions).toHaveBeenCalled();
    theme.resolve({ record: null, version: 3 });
    const response = await pending;
    expect(response.headers.get("ETag")).toContain("-t3");
    expect(response.headers.get("Server-Timing")).toContain("theme;dur=");
    expect(response.headers.get("Content-Security-Policy")).toContain("connect-src 'none'");
  });

  it("gates default seeding on page access and overlaps it with the workspace and context reads", async () => {
    const { db, org, env, member, serve } = siteFixture("text/html");
    env.FEATURED_EXTENSIONS = JSON.stringify([
      { id: "comments", slug: "comments", name: "Comments", url: "https://example.test/comments", default: true },
    ]);
    const token = await mintSitePreviewToken(env, { auth, orgId: "org", databaseId: "db", hideChrome: false });
    const headers = { Cookie: `${SITE_PREVIEW_COOKIE}=${token}` };
    db.resolveSitePage.mockRejectedValueOnce(new FlamingoError("RULE_DENIED", "Denied"));
    await expect(serve("/sites/org/db/", headers)).rejects.toMatchObject({ code: "RULE_DENIED" });
    expect(org.listExtensionsWithSeededDefaults).not.toHaveBeenCalled();
    expect(member.recordDatabaseOpen).not.toHaveBeenCalled();

    const gate = Promise.withResolvers<{ extensions: never[]; seededDefaults: string[] }>();
    org.listExtensionsWithSeededDefaults.mockReturnValueOnce(gate.promise);
    const pending = serve("/sites/org/db/", headers);
    await vi.waitFor(() => expect(org.listExtensionsWithSeededDefaults).toHaveBeenCalledOnce());
    expect(db.getSiteContext).toHaveBeenCalledOnce();
    expect(member.recordDatabaseOpen).toHaveBeenCalledOnce();
    gate.resolve({ extensions: [], seededDefaults: ["comments"] });
    expect((await pending).status).toBe(200);
  });

  it("loads shell metadata only after authorizing HTML", async () => {
    const { db, org, env, member, serve, page } = siteFixture("text/html");
    const token = await mintSitePreviewToken(env, { auth, orgId: "org", databaseId: "db", hideChrome: false });
    const headers = { Cookie: `${SITE_PREVIEW_COOKIE}=${token}` };
    const gate = Promise.withResolvers<typeof page>();
    db.resolveSitePage.mockReturnValueOnce(gate.promise);
    const pending = serve("/sites/org/db/", headers);
    await vi.waitFor(() => expect(db.resolveSitePage).toHaveBeenCalled());
    expect(org.getOrgThemeState).not.toHaveBeenCalled();
    expect(org.listExtensions).not.toHaveBeenCalled();
    expect(member.recordDatabaseOpen).not.toHaveBeenCalled();
    gate.resolve(page);
    const response = await pending;
    expect(org.getOrgThemeState).toHaveBeenCalledOnce();
    expect(org.listExtensions).toHaveBeenCalledOnce();
    expect(response.headers.get("Server-Timing")).toContain("workspace;dur=");
    expect(await response.text()).toContain('rel="preload" as="script"');
    expect(member.recordDatabaseOpen).toHaveBeenCalledOnce();
  });
});

describe("independent reads and writes", () => {
  it("starts featured reads before own templates resolve and preserves visibility and order", async () => {
    const own = { orgId: "org", databaseId: "a", visibility: "public" };
    const published = { orgId: "other", databaseId: "b", visibility: "public" };
    const gate = Promise.withResolvers<typeof own[]>();
    const getDatabaseTemplate = vi.fn(async (id: string) =>
      id === "a" ? own : id === "b" ? published : { ...published, databaseId: id, visibility: "org" },
    );
    const env = {
      FEATURED_TEMPLATES: JSON.stringify({ own: "org/a", first: "other/b", second: "other/b", hidden: "other/c" }),
      ORG_DO: { getByName: () => ({ listTemplates: () => gate.promise, getDatabaseTemplate }) },
    } as unknown as Env;
    const pending = listVisibleTemplates(env, "org");
    expect(getDatabaseTemplate).toHaveBeenCalledWith("b");
    gate.resolve([own]);
    expect(await pending).toEqual([own, published, ...BUILTIN_STARTER_TEMPLATES]);
  });

  it("lets a featured template win over a built-in starter with the same slug without duplicating it", async () => {
    const own = { orgId: "org", databaseId: "a", visibility: "public" };
    const featuredBoard = { orgId: "other", databaseId: "b", title: "Production Agent Board", visibility: "public" };
    const getDatabaseTemplate = vi.fn(async (id: string) => (id === "b" ? featuredBoard : null));
    const env = {
      FEATURED_TEMPLATES: JSON.stringify({ "agent-board": "other/b" }),
      ORG_DO: { getByName: () => ({ listTemplates: async () => [own], getDatabaseTemplate }) },
    } as unknown as Env;

    expect(resolveTemplateRef(env, "agent-board")).toEqual({ orgId: "other", databaseId: "b" });
    const visible = await listVisibleTemplates(env, "org");
    expect(visible).toEqual([
      own,
      featuredBoard,
      ...BUILTIN_STARTER_TEMPLATES.filter((t) => t.databaseId !== "agent-board"),
    ]);
  });

  it("overlaps writes after org initialization and retries an incomplete identity without resetting grants", async () => {
    const init = Promise.withResolvers<void>();
    const initOrg = vi.fn(() => init.promise);
    const user = Promise.withResolvers<void>();
    const upsertUser = vi.fn(async () => {}).mockReturnValueOnce(user.promise);
    const linkOrg = vi.fn(async () => {});
    const upsertMember = vi.fn(async () => {});
    const env = {
      ORG_DO: { getByName: () => ({ initOrg }) },
      USER_DO: { getByName: () => ({ upsertUser, linkOrg }) },
      MEMBER_DO: { getByName: () => ({ upsertMember }) },
    } as unknown as Env;
    const claims = { iss: "https://issuer.test", sub: crypto.randomUUID(), role: "member", aud: "app", exp: 1, iat: 0 };
    const pending = syncBouncerIdentityToDos(env, claims);
    await vi.waitFor(() => expect(initOrg).toHaveBeenCalledOnce());
    expect(upsertMember).not.toHaveBeenCalled();
    expect(upsertUser).not.toHaveBeenCalled();
    expect(linkOrg).not.toHaveBeenCalled();
    init.resolve();
    await vi.waitFor(() => expect(upsertUser).toHaveBeenCalledOnce());
    expect(linkOrg).toHaveBeenCalledOnce();
    expect(upsertMember).toHaveBeenCalledWith(expect.not.objectContaining({ dbGrants: expect.anything() }));
    user.reject(new Error("offline"));
    await expect(pending).rejects.toThrow("offline");
    await syncBouncerIdentityToDos(env, claims);
    await syncBouncerIdentityToDos(env, claims);
    expect(upsertMember).toHaveBeenCalledTimes(2);
  });
});
