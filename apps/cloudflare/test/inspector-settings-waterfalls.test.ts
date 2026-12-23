import { SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { doNames, type AuthContext } from "@flamingo/protocol";
import { deployTestSiteDo } from "./git-site-helper.ts";
import { resolveAuthFromBouncerSession } from "../src/auth.ts";
import { readBouncerSession, type FlamingoSession } from "../src/bouncer.ts";
import type { Env } from "../src/env.ts";
import { loadInspectorState } from "../src/server/inspector/load-state.ts";
import { loadSettingsSectionState } from "../src/server/settings-loader.ts";
import { env as realEnv } from "./env.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";

function proxyNamespace<T extends object>(
  ns: { getByName(name: string): T },
  overrides: Partial<Record<PropertyKey, (...args: never[]) => unknown>>,
) {
  return {
    ...ns,
    getByName(name: string) {
      const stub = ns.getByName(name);
      return new Proxy(stub, {
        get(target, prop) {
          if (prop === "then") return undefined;
          if (prop in overrides && overrides[prop]) {
            return overrides[prop];
          }
          return (...args: unknown[]) =>
            (target as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>)[prop]!(...args);
        },
      });
    },
  };
}

function ownerAuthFor(orgId: string, ownerId: string): AuthContext {
  return {
    orgId,
    uid: ownerId,
    principalType: "user",
    issuer: null,
    member: { id: `mem_${orgId}:${ownerId}`, roles: ["admin"], dbGrants: ["*"] },
    dbRoles: ["owner"],
    claims: {},
    scopes: ["*"],
    agent: null,
    session: null,
  };
}

function wrapDatabaseDoSpy(baseEnv: Env) {
  const counts = {
    getPrincipalRoles: 0,
    inspectOverview: 0,
    queryRecords: 0,
  };
  const spiedEnv: Env = {
    ...baseEnv,
    DATABASE_DO: {
      ...baseEnv.DATABASE_DO,
      getByName(name: string) {
        const stub = baseEnv.DATABASE_DO.getByName(name);
        return new Proxy(stub, {
          get(target, prop) {
            if (prop === "then") return undefined;
            if (prop === "getPrincipalRoles") {
              return (...args: Parameters<typeof stub.getPrincipalRoles>) => {
                counts.getPrincipalRoles++;
                return target.getPrincipalRoles(...args);
              };
            }
            if (prop === "inspectOverview") {
              return (...args: Parameters<typeof stub.inspectOverview>) => {
                counts.inspectOverview++;
                return target.inspectOverview(...args);
              };
            }
            if (prop === "queryRecords") {
              return (...args: Parameters<typeof stub.queryRecords>) => {
                counts.queryRecords++;
                return target.queryRecords(...args);
              };
            }
            return (...args: unknown[]) =>
              (target as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>)[prop]!(...args);
          },
        });
      },
    } as Env["DATABASE_DO"],
  };
  return { spiedEnv, counts };
}

async function sessionFromCookie(cookie: string, path = "/"): Promise<FlamingoSession> {
  const req = new Request(`${APP_ORIGIN}${path}`, { headers: { Cookie: cookie } });
  const { session } = await readBouncerSession(req, realEnv, { refresh: false });
  if (!session) throw new Error("Expected a verified Bouncer session from test cookie");
  return session;
}

async function seedInspectorDatabase(sub: string, orgId: string) {
  const cookie = await fakeBouncer.signIn({
    id_token: fakeBouncer.signIdToken({
      sub,
      name: "Inspector Owner",
      org_id: orgId,
      org_name: "Inspector Org",
      roles: ["admin"],
      permissions: ["db:manage"],
    }),
  });
  const createRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
    method: "POST",
    headers: { Cookie: cookie, Origin: APP_ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Wave 34A Inspector DB" }),
  });
  expect(createRes.status).toBe(201);
  const created = (await createRes.json()) as { id: string; orgId: string; ownerId: string };
  const auth = ownerAuthFor(created.orgId, created.ownerId);
  const dbStub = realEnv.DATABASE_DO.getByName(doNames.database(created.orgId, created.id));

  await deployTestSiteDo(dbStub, auth, {
    "index.html": "<!doctype html><html><body>Home</body></html>",
  });
  await dbStub.createRecord(auth, "items", { title: "Widget Alpha", sku: "W-1" }, { id: "item_1" });
  await dbStub.createRecord(
    auth,
    "articles",
    { title: "First Article", body: "Secret Inspector Payload" },
    { id: "art_1" },
  );

  return { cookie, created, dbStub, ownerAuth: auth };
}

describe("Wave 34A — Inspector single-RTT DatabaseDO load & guest enforcement", () => {
  it("loads default /databases/:id/records in 1 DatabaseDO RPC (0 getPrincipalRoles, 1 inspectOverview, 0 extra queryRecords)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { cookie, created } = await seedInspectorDatabase("usr_w34_default", "org_w34_default");
      const session = await sessionFromCookie(cookie, `/console/databases/${created.id}`);
      const { spiedEnv, counts } = wrapDatabaseDoSpy(realEnv);

      const state = await loadInspectorState({
        env: spiedEnv,
        url: new URL(`${APP_ORIGIN}/console/databases/${created.id}`),
        session,
        databaseId: created.id,
      });

      expect(state.authenticated).toBe(true);
      expect(state.error).toBeNull();
      expect(state.overview?.database.id).toBe(created.id);
      expect(state.selectedCollection).toBe("articles");
      expect(state.recordsError).toBeNull();
      expect(state.records.records.map((r) => r.id)).toEqual(["art_1"]);
      expect(JSON.parse(state.records.records[0]!.dataJson)).toMatchObject({ title: "First Article" });
      expect(counts).toEqual({
        getPrincipalRoles: 0,
        inspectOverview: 1,
        queryRecords: 0,
      });

      // End-to-end SSR HTTP route renders the expected first collection and record
      const ssrRes = await SELF.fetch(`${APP_ORIGIN}/console/databases/${created.id}`, {
        headers: { Cookie: cookie },
      });
      expect(ssrRes.status).toBe(200);
      const html = await ssrRes.text();
      expect(html).toContain("First Article");
      expect(html).toContain("articles");
    } finally {
      restore();
    }
  });

  it("loads explicit ?collection=items in 1 DatabaseDO RPC (0 getPrincipalRoles, 1 inspectOverview, 0 extra queryRecords)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { cookie, created } = await seedInspectorDatabase("usr_w34_explicit", "org_w34_explicit");
      const session = await sessionFromCookie(cookie, `/console/databases/${created.id}?collection=items`);
      const { spiedEnv, counts } = wrapDatabaseDoSpy(realEnv);

      const state = await loadInspectorState({
        env: spiedEnv,
        url: new URL(`${APP_ORIGIN}/console/databases/${created.id}?collection=items`),
        session,
        databaseId: created.id,
        collection: "items",
      });

      expect(state.authenticated).toBe(true);
      expect(state.error).toBeNull();
      expect(state.selectedCollection).toBe("items");
      expect(state.recordsError).toBeNull();
      expect(state.records.records.map((r) => r.id)).toEqual(["item_1"]);
      expect(JSON.parse(state.records.records[0]!.dataJson)).toMatchObject({ title: "Widget Alpha" });
      expect(counts).toEqual({
        getPrincipalRoles: 0,
        inspectOverview: 1,
        queryRecords: 0,
      });

      const ssrRes = await SELF.fetch(`${APP_ORIGIN}/console/databases/${created.id}?collection=items`, {
        headers: { Cookie: cookie },
      });
      expect(ssrRes.status).toBe(200);
      expect(await ssrRes.text()).toContain("Widget Alpha");
    } finally {
      restore();
    }
  });

  it("denies a guest with no explicit database grant when skipDatabaseRoles is enabled (zero records or collections leaked) and allows an explicitly granted guest", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { created, dbStub, ownerAuth } = await seedInspectorDatabase("usr_w34_owner", "org_w34_guest_sec");
      const guestCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "usr_w34_guest_ungranted",
          name: "Ungranted Guest",
          org_id: "org_w34_guest_sec",
          org_name: "Inspector Org",
          roles: ["guest"],
          permissions: [],
        }),
      });
      const guestSession = await sessionFromCookie(guestCookie, `/console/databases/${created.id}`);
      const { spiedEnv, counts } = wrapDatabaseDoSpy(realEnv);

      const deniedState = await loadInspectorState({
        env: spiedEnv,
        url: new URL(`${APP_ORIGIN}/console/databases/${created.id}`),
        session: guestSession,
        databaseId: created.id,
      });

      expect(counts).toEqual({
        getPrincipalRoles: 0,
        inspectOverview: 1,
        queryRecords: 0,
      });
      expect(deniedState.authenticated).toBe(true);
      expect(deniedState.overview).toBeNull();
      expect(deniedState.selectedCollection).toBeNull();
      expect(deniedState.records.records).toEqual([]);
      expect(deniedState.error).toMatch(/Guests need an explicit grant/i);

      // SSR route fails closed with error card and leaks no record/collection data
      const ssrRes = await SELF.fetch(`${APP_ORIGIN}/console/databases/${created.id}`, {
        headers: { Cookie: guestCookie },
      });
      expect(ssrRes.status).toBe(200);
      const html = await ssrRes.text();
      expect(html).toContain("Unable to inspect database");
      expect(html).not.toContain("Secret Inspector Payload");
      expect(html).not.toContain("First Article");

      // Positive check: granting the guest an explicit database role allows inspection in 1 DatabaseDO RPC
      await dbStub.setPrincipalRoles(ownerAuth, guestSession.userId, ["viewer"]);
      const { spiedEnv: grantedEnv, counts: grantedCounts } = wrapDatabaseDoSpy(realEnv);
      const allowedState = await loadInspectorState({
        env: grantedEnv,
        url: new URL(`${APP_ORIGIN}/console/databases/${created.id}`),
        session: guestSession,
        databaseId: created.id,
      });
      expect(grantedCounts).toEqual({
        getPrincipalRoles: 0,
        inspectOverview: 1,
        queryRecords: 0,
      });
      expect(allowedState.error).toBeNull();
      expect(allowedState.overview?.database.id).toBe(created.id);
      expect(allowedState.overview?.isOwner).toBe(false);
    } finally {
      restore();
    }
  });
});

describe("Wave 34A — Settings section parallelization & guest fail-closed", () => {
  const resolveAuth = (_req: Request, env: Env, session: FlamingoSession) =>
    resolveAuthFromBouncerSession(env, session);

  it("starts ORG_DO.getOrgTheme concurrently with MEMBER_DO.getMemberContext on /settings/appearance", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const cookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "usr_w34_settings_theme",
          name: "Settings User",
          org_id: "org_w34_settings",
          org_name: "Settings Org",
          roles: ["admin"],
          permissions: ["db:manage"],
        }),
      });
      const session = await sessionFromCookie(cookie, "/console/settings/appearance");

      const memberGate = Promise.withResolvers<{
        id: string;
        roles: string[];
        dbGrants: string[];
        teams: [];
        isGuest: boolean;
      }>();
      const getMemberContext = vi.fn(() => memberGate.promise);
      const memberTeams = vi.fn(async () => []);
      const getOrgTheme = vi.fn(async () => ({
        accent: "#e11d48",
        surface: null,
        fontDisplay: null,
        fontBody: null,
        fontMono: null,
        radius: "md" as const,
        updatedAt: "2026-12-20T00:00:00.000Z",
      }));

      const fakeEnv: Env = {
        ...realEnv,
        MEMBER_DO: proxyNamespace(realEnv.MEMBER_DO, { getMemberContext }) as unknown as Env["MEMBER_DO"],
        ORG_DO: proxyNamespace(realEnv.ORG_DO, { memberTeams, getOrgTheme }) as unknown as Env["ORG_DO"],
      };

      const url = new URL(`${APP_ORIGIN}/console/settings/appearance`);
      const req = new Request(url, { headers: { Cookie: cookie } });
      const pending = loadSettingsSectionState({
        request: req,
        env: fakeEnv,
        url,
        session,
        section: "appearance",
        resolveAuth,
      });

      await vi.waitFor(() => expect(getMemberContext).toHaveBeenCalledTimes(1));
      // Must already be in-flight before getMemberContext resolves (concurrent, not sequential!)
      expect(getOrgTheme).toHaveBeenCalledTimes(1);

      memberGate.resolve({
        id: `mem_${session.orgId}:${session.userId}`,
        roles: ["admin"],
        dbGrants: ["*"],
        teams: [],
        isGuest: false,
      });

      const state = await pending;
      expect(state.isGuest).toBeUndefined();
      expect(state.orgTheme).not.toBeNull();
    } finally {
      restore();
    }
  });

  it("starts Bouncer org fetches concurrently with MEMBER_DO.getMemberContext on /settings/general", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const cookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "usr_w34_settings_gen",
          name: "Settings General User",
          org_id: "org_w34_settings_gen",
          org_name: "Settings General Org",
          roles: ["admin"],
          permissions: ["db:manage"],
        }),
      });
      const session = await sessionFromCookie(cookie, "/console/settings/general");
      fakeBouncer.onApi("GET", "/api/v1/orgs", () =>
        Response.json({
          object: "list",
          data: [
            {
              organization: { id: "org_w34_settings_gen", name: "Settings General Org", slug: "settings-gen" },
              membership: { role: { slug: "admin" }, status: "active" },
            },
          ],
        }),
      );
      fakeBouncer.onApi("GET", "/api/v1/orgs/org_w34_settings_gen/members", () =>
        Response.json({ object: "list", data: [] }),
      );
      fakeBouncer.onApi("GET", "/api/v1/orgs/org_w34_settings_gen/invitations", () =>
        Response.json({ object: "list", data: [] }),
      );
      fakeBouncer.apiCalls.length = 0;

      const memberGate = Promise.withResolvers<{
        id: string;
        roles: string[];
        dbGrants: string[];
        teams: [];
        isGuest: boolean;
      }>();
      const getMemberContext = vi.fn(() => memberGate.promise);
      const memberTeams = vi.fn(async () => []);

      const fakeEnv: Env = {
        ...realEnv,
        MEMBER_DO: proxyNamespace(realEnv.MEMBER_DO, { getMemberContext }) as unknown as Env["MEMBER_DO"],
        ORG_DO: proxyNamespace(realEnv.ORG_DO, { memberTeams }) as unknown as Env["ORG_DO"],
      };

      const url = new URL(`${APP_ORIGIN}/console/settings/general`);
      const req = new Request(url, { headers: { Cookie: cookie } });
      const pending = loadSettingsSectionState({
        request: req,
        env: fakeEnv,
        url,
        session,
        section: "general",
        resolveAuth,
      });

      await vi.waitFor(() => expect(getMemberContext).toHaveBeenCalledTimes(1));
      await vi.waitFor(() =>
        expect(fakeBouncer.apiCalls.some((c) => c.path === "/api/v1/orgs")).toBe(true),
      );

      memberGate.resolve({
        id: `mem_${session.orgId}:${session.userId}`,
        roles: ["admin"],
        dbGrants: ["*"],
        teams: [],
        isGuest: false,
      });

      const state = await pending;
      expect(state.isGuest).toBeUndefined();
      expect(state.bouncerOrgs).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("starts ORG_DO.listTeams concurrently with MEMBER_DO.getMemberContext on /settings/teams", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const cookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "usr_w34_settings_teams",
          name: "Teams User",
          org_id: "org_w34_settings_teams",
          org_name: "Teams Org",
          roles: ["admin"],
          permissions: ["db:manage"],
        }),
      });
      const session = await sessionFromCookie(cookie, "/console/settings/teams");
      fakeBouncer.onApi("GET", "/api/v1/orgs/org_w34_settings_teams/members", () =>
        Response.json({ object: "list", data: [] }),
      );

      const memberGate = Promise.withResolvers<{
        id: string;
        roles: string[];
        dbGrants: string[];
        teams: [];
        isGuest: boolean;
      }>();
      const getMemberContext = vi.fn(() => memberGate.promise);
      const memberTeams = vi.fn(async () => []);
      const listTeams = vi.fn(async () => [
        {
          id: "tm_eng",
          orgId: "org_w34_settings_teams",
          name: "Engineering",
          slug: "engineering",
          description: null,
          memberIds: [],
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
      ]);

      const fakeEnv: Env = {
        ...realEnv,
        MEMBER_DO: proxyNamespace(realEnv.MEMBER_DO, { getMemberContext }) as unknown as Env["MEMBER_DO"],
        ORG_DO: proxyNamespace(realEnv.ORG_DO, { memberTeams, listTeams }) as unknown as Env["ORG_DO"],
      };

      const url = new URL(`${APP_ORIGIN}/console/settings/teams`);
      const req = new Request(url, { headers: { Cookie: cookie } });
      const pending = loadSettingsSectionState({
        request: req,
        env: fakeEnv,
        url,
        session,
        section: "teams",
        resolveAuth,
      });

      await vi.waitFor(() => expect(getMemberContext).toHaveBeenCalledTimes(1));
      expect(listTeams).toHaveBeenCalledTimes(1);

      memberGate.resolve({
        id: `mem_${session.orgId}:${session.userId}`,
        roles: ["admin"],
        dbGrants: ["*"],
        teams: [],
        isGuest: false,
      });

      const state = await pending;
      expect(state.isGuest).toBeUndefined();
      expect(state.teams).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("fails closed for guests marked in MemberDO (even without 'guest' in session.roles) and short-circuits known guest sessions with 0 RPCs", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      // Case A: Bouncer session roles omit "guest", but MemberDO marks isGuest: true
      const staleMemberCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "usr_w34_stale_guest",
          name: "Demoted Guest",
          org_id: "org_w34_guest_fc",
          org_name: "Guest FC Org",
          roles: ["member"],
          permissions: [],
        }),
      });
      const staleSession = await sessionFromCookie(staleMemberCookie, "/console/settings/general");
      fakeBouncer.onApi("GET", "/api/v1/orgs", () =>
        Response.json({
          object: "list",
          data: [
            {
              organization: { id: "org_w34_guest_fc", name: "Secret Org", slug: "secret-org" },
              membership: { role: { slug: "member" }, status: "active" },
            },
          ],
        }),
      );
      fakeBouncer.onApi("GET", "/api/v1/orgs/org_w34_guest_fc/members", () =>
        Response.json({
          object: "list",
          data: [{ id: "m1", user_sub: "u1", status: "active", role: { slug: "admin" }, created_at: "2026-01-01" }],
        }),
      );
      fakeBouncer.onApi("GET", "/api/v1/orgs/org_w34_guest_fc/invitations", () =>
        Response.json({ object: "list", data: [] }),
      );

      const getMemberContext = vi.fn(async () => ({
        id: `mem_${staleSession.orgId}:${staleSession.userId}`,
        roles: ["guest"],
        dbGrants: [],
        teams: [],
        isGuest: true,
      }));
      const memberTeams = vi.fn(async () => []);
      const getOrgTheme = vi.fn(async () => ({
        accent: "#16a34a",
        surface: null,
        fontDisplay: null,
        fontBody: null,
        fontMono: null,
        radius: "md" as const,
        updatedAt: "2026-12-20T00:00:00.000Z",
      }));
      const listTeams = vi.fn(async () => [
        {
          id: "tm_secret",
          orgId: "org_w34_guest_fc",
          name: "Secret Team",
          slug: "secret-team",
          description: null,
          memberIds: [],
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
      ]);

      const fakeEnv: Env = {
        ...realEnv,
        MEMBER_DO: proxyNamespace(realEnv.MEMBER_DO, { getMemberContext }) as unknown as Env["MEMBER_DO"],
        ORG_DO: proxyNamespace(realEnv.ORG_DO, { memberTeams, getOrgTheme, listTeams }) as unknown as Env["ORG_DO"],
      };

      for (const section of ["appearance", "general", "teams"] as const) {
        const url = new URL(`${APP_ORIGIN}/console/settings/${section}`);
        const req = new Request(url, { headers: { Cookie: staleMemberCookie } });
        const state = await loadSettingsSectionState({
          request: req,
          env: fakeEnv,
          url,
          session: staleSession,
          section,
          resolveAuth,
        });
        expect(state, section).toEqual({
          section,
          bouncerClients: [],
          bouncerOrgs: [],
          orgMembers: [],
          orgInvitations: [],
          orgTheme: null,
          teams: [],
          resolvedMembers: [],
          isGuest: true,
        });
      }

      // Case B: Known guest session (session.roles includes "guest") short-circuits with 0 DO/Bouncer RPCs
      const knownGuestCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "usr_w34_known_guest",
          name: "Known Guest",
          org_id: "org_w34_guest_fc",
          org_name: "Guest FC Org",
          roles: ["guest"],
          permissions: [],
        }),
      });
      const knownGuestSession = await sessionFromCookie(knownGuestCookie, "/console/settings/general");
      getMemberContext.mockClear();
      memberTeams.mockClear();
      getOrgTheme.mockClear();
      listTeams.mockClear();
      fakeBouncer.apiCalls.length = 0;

      for (const section of ["appearance", "general", "teams"] as const) {
        const url = new URL(`${APP_ORIGIN}/console/settings/${section}`);
        const req = new Request(url, { headers: { Cookie: knownGuestCookie } });
        const state = await loadSettingsSectionState({
          request: req,
          env: fakeEnv,
          url,
          session: knownGuestSession,
          section,
          resolveAuth,
        });
        expect(state.isGuest, section).toBe(true);
        expect(state.orgTheme, section).toBeNull();
        expect(state.bouncerOrgs, section).toEqual([]);
        expect(state.teams, section).toEqual([]);
      }
      expect(getMemberContext).toHaveBeenCalledTimes(0);
      expect(getOrgTheme).toHaveBeenCalledTimes(0);
      expect(listTeams).toHaveBeenCalledTimes(0);
      expect(fakeBouncer.apiCalls).toEqual([]);
    } finally {
      restore();
    }
  });
});
