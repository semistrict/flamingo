import { describe, expect, it, vi } from "vitest";
import { FlamingoError, type AuthContext } from "@flamingo/protocol";
import { syncBouncerIdentityToDos } from "../src/bouncer.ts";
import type { Env } from "../src/env.ts";
import { ServerTiming } from "../src/lib/server-timing.ts";
import { handleSitePageRequest } from "../src/sites/pages.ts";
import { mintSitePreviewToken, SITE_PREVIEW_COOKIE } from "../src/sites/preview-token.ts";
import { mintSandboxToken } from "../src/sites/sandbox-token.ts";

const auth: AuthContext = {
  orgId: "org", uid: "viewer", principalType: "user", issuer: null,
  member: { id: "member", roles: [], siteGrants: ["db"] },
  siteRoles: [], claims: {}, scopes: ["*"], agent: null, session: null,
};

function siteFixture(contentType: string) {
  const page = {
    databaseName: "Test", contentType, body: "test", etag: '"v1"', cacheControl: "no-store",
  };
  const db = {
    resolveSitePage: vi.fn(async () => page),
    getPrincipalRoles: vi.fn(async () => []),
  };
  const org = {
    memberTeams: vi.fn(async () => []),
    getOrgThemeState: vi.fn(async () => ({ record: null, version: 3 })),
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
  });

  it("redirects direct site assets without fetching shell metadata", async () => {
    const { org, env, serve } = siteFixture("application/javascript");
    const token = await mintSitePreviewToken(env, { auth, orgId: "org", databaseId: "db", hideChrome: false });
    const response = await serve("/sites/org/db/app.js", { Cookie: `${SITE_PREVIEW_COOKIE}=${token}` });
    expect(response.status).toBe(302);
    expect(org.getOrgThemeState).not.toHaveBeenCalled();
  });

  it("loads theme for HTML even at a script-like SPA route with zero extension RPCs", async () => {
    const { org, env, serve } = siteFixture("text/html");
    const theme = Promise.withResolvers<{ record: null; version: number }>();
    org.getOrgThemeState.mockReturnValueOnce(theme.promise);
    const pending = serve(`/sandbox/${await mintSandboxToken(env, auth, "db")}/fallback.js`);
    theme.resolve({ record: null, version: 3 });
    const response = await pending;
    expect(response.headers.get("ETag")).toContain("-t3-pb1");
    expect(response.headers.get("Server-Timing")).toContain("theme;dur=");
    expect(response.headers.get("Server-Timing")).not.toContain("extensions;");
    expect(response.headers.get("Content-Security-Policy")).toContain("connect-src 'none'");

    // Chrome-less preview tokens skip eager page-bridge.js injection and omit -pb1 from the ETag.
    const chromeless = await serve(`/sandbox/${await mintSandboxToken(env, auth, "db", { hideChrome: true })}/fallback.js`);
    expect(chromeless.headers.get("ETag")).toContain("-t3\"");
    expect(chromeless.headers.get("ETag")).not.toContain("-pb1");
    expect(await chromeless.text()).not.toContain('<script src="/__flamingo/page-bridge.js');
  });

  it("overlaps org theme on HTML routes, gates recents write on page authorization, and skips all extension/context RPCs", async () => {
    const { db, org, env, member, serve, page } = siteFixture("text/html");
    const token = await mintSitePreviewToken(env, { auth, orgId: "org", databaseId: "db", hideChrome: false });
    const headers = { Cookie: `${SITE_PREVIEW_COOKIE}=${token}` };
    db.resolveSitePage.mockRejectedValueOnce(new FlamingoError("RULE_DENIED", "Denied"));
    await expect(serve("/sites/org/db/", headers)).rejects.toMatchObject({ code: "RULE_DENIED" });
    expect(member.recordDatabaseOpen).not.toHaveBeenCalled();

    org.getOrgThemeState.mockClear();
    const gate = Promise.withResolvers<typeof page>();
    db.resolveSitePage.mockReturnValueOnce(gate.promise);
    const pending = serve("/sites/org/db/", headers);
    await vi.waitFor(() => expect(db.resolveSitePage).toHaveBeenCalledTimes(2));
    expect(org.getOrgThemeState).toHaveBeenCalledOnce();
    expect(member.recordDatabaseOpen).not.toHaveBeenCalled();
    gate.resolve(page);
    const response = await pending;
    expect(org.getOrgThemeState).toHaveBeenCalledOnce();
    expect(response.headers.get("Server-Timing")).toContain("theme;dur=");
    expect(response.headers.get("Server-Timing")).not.toContain("extensions;");
    expect(await response.text()).toContain('rel="preload" as="script"');
    expect(member.recordDatabaseOpen).toHaveBeenCalledOnce();
  });
});

describe("independent reads and writes", () => {
  it("overlaps what provisioning writes, puts the member last, and retries what failed without resetting grants", async () => {
    const init = Promise.withResolvers<{ slug: string }>();
    const initOrg = vi.fn(async () => ({ slug: "team" })).mockReturnValueOnce(init.promise);
    const upsertUser = vi.fn(async () => {}).mockRejectedValueOnce(new Error("offline"));
    const linkOrg = vi.fn(async () => {});
    const upsertMember = vi.fn(async () => {});
    // An object not yet on this version's code has no record to read: the member is provisioned as if new.
    const holdsIdentityFacts = vi.fn(async (): Promise<boolean> => {
      throw new TypeError("The RPC receiver does not implement the method");
    });
    const env = {
      ORG_DO: { getByName: () => ({ initOrg, recordMember: async () => {} }) },
      USER_DO: { getByName: () => ({ upsertUser, linkOrg }) },
      MEMBER_DO: { getByName: () => ({ upsertMember, holdsIdentityFacts }) },
    } as unknown as Env;
    const claims = { iss: "https://issuer.test", sub: crypto.randomUUID(), role: "member", aud: "app", exp: 1, iat: 0 };
    const pending = syncBouncerIdentityToDos(env, claims);
    const failed = expect(pending).rejects.toThrow("offline");
    await vi.waitFor(() => expect(initOrg).toHaveBeenCalledOnce());
    expect(upsertUser).toHaveBeenCalledOnce();
    expect(linkOrg).toHaveBeenCalledOnce();
    init.resolve({ slug: "team" });
    await failed;
    expect(upsertMember).not.toHaveBeenCalled();

    await syncBouncerIdentityToDos(env, claims);
    expect(upsertMember).toHaveBeenCalledOnce();
    expect(upsertMember).toHaveBeenCalledWith(expect.not.objectContaining({ siteGrants: expect.anything() }));
    // This isolate now knows the member: nothing is asked, let alone written.
    await syncBouncerIdentityToDos(env, claims);
    expect(holdsIdentityFacts).toHaveBeenCalledTimes(2);
    expect(upsertMember).toHaveBeenCalledOnce();
  });
});
