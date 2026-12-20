import { SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  doNames,
  type AuthContext,
  type DatabaseMeta,
  type DatabaseTemplateInfo,
  type MemberWorkspaceState,
  type OrgDefaultDbAccess,
  type OrgOverview,
} from "@flamingo/protocol";
import { readBouncerSession, type FlamingoSession } from "../src/bouncer.ts";
import type { Env } from "../src/env.ts";
import {
  buildConsoleOverview,
  loadConsoleOverviewBundle,
} from "../src/server/console-overview-loader.ts";
import { env as realEnv } from "./env.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";

function makeSession(overrides: Partial<FlamingoSession> = {}): FlamingoSession {
  return {
    userId: "usr_w39_alice",
    orgId: "org_w39_main",
    issuer: "https://bouncer.test",
    bouncerSub: "bsub_alice",
    name: "Alice",
    username: "alice",
    roles: ["member"],
    permissions: ["db:manage"],
    bouncerOrgId: "borg_w39_main",
    orgName: "Wave 39 Org",
    orgSlug: "wave-39-org",
    appAdmin: false,
    sessionId: "sess_w39_1",
    impersonating: null,
    temporary: false,
    temporaryExpiresAt: null,
    ...overrides,
  };
}

function makeAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    orgId: "org_w39_main",
    uid: "usr_w39_alice",
    principalType: "user",
    issuer: "https://bouncer.test",
    member: {
      id: "mem_org_w39_main:usr_w39_alice",
      roles: ["member"],
      dbGrants: ["*"],
    },
    dbRoles: [],
    claims: {},
    scopes: ["*"],
    agent: null,
    session: null,
    isGuest: false,
    ...overrides,
  };
}

function makeDatabaseMeta(id: string, name: string): DatabaseMeta {
  return {
    id,
    orgId: "org_w39_main",
    name,
    slug: id,
    ownerId: "usr_w39_owner",
    folderId: null,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    hasSite: false,
    siteRoute: null,
    siteUrl: null,
    siteUpdatedAt: null,
    sitePreviewVersion: null,
    sitePreviewCached: false,
  };
}

function makeOverview(overrides: Partial<OrgOverview> = {}): OrgOverview {
  return {
    orgId: "org_w39_main",
    name: "Wave 39 Org",
    orgSlug: "wave-39-org",
    siteSubdomainBase: null,
    plan: "team",
    defaultDbAccess: "viewer",
    databases: [
      makeDatabaseMeta("db_allowed", "Allowed DB"),
      makeDatabaseMeta("db_secret", "Secret DB"),
    ],
    folders: [],
    templates: [
      {
        orgId: "org_w39_main",
        databaseId: "db_tpl_own",
        title: "Org Template",
        description: "Org-internal starter",
        visibility: "org",
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
    ],
    agents: [],
    oidcProviders: [],
    quota: {
      opsUsed: 42,
      opsLimit: 1000,
      opsRemaining: 958,
      storageBytesUsed: 0,
      storageBytesLimit: 1_000_000,
      resetsAt: "2027-01-01T00:00:00.000Z",
    },
    eventsSeq: 7,
    eventsEpoch: "ep_w39",
    ...overrides,
  };
}

function proxyNamespace<T extends object>(
  ns: { getByName(name: string): T },
  handler: (name: string) => Partial<Record<PropertyKey, (...args: never[]) => unknown>>,
) {
  return {
    ...ns,
    getByName(name: string) {
      const stub = ns.getByName(name);
      const overrides = handler(name);
      return new Proxy(stub, {
        get(target, prop) {
          if (prop === "then") return undefined;
          if (prop in overrides && overrides[prop]) {
            return overrides[prop];
          }
          return (...args: unknown[]) =>
            (target as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>)[prop]!(
              ...args,
            );
        },
      });
    },
  };
}

describe("Wave 39A — Console Home & Settings single-RTT overview loader", () => {
  it("starts OrgDO.getOverview, MemberDO.getWorkspaceState, and featured template lookups BEFORE resolveAuth resolves (1 DO RTT, zero waterfall)", async () => {
    const session = makeSession({ roles: ["admin"] });
    const authGate = Promise.withResolvers<AuthContext>();
    const resolveAuth = vi.fn(() => authGate.promise);

    const featuredTpl: DatabaseTemplateInfo = {
      orgId: "org_featured",
      databaseId: "db_featured_crm",
      title: "Featured CRM",
      description: "Public featured template",
      visibility: "public",
      updatedAt: "2026-12-20T00:00:00.000Z",
    };

    const getOverview = vi.fn(async (_caller: Pick<AuthContext, "uid" | "member" | "isGuest">) =>
      makeOverview(),
    );
    const getDatabaseTemplate = vi.fn(async (dbId: string) =>
      dbId === "db_featured_crm" ? featuredTpl : null,
    );
    const getWorkspaceState = vi.fn(
      async (): Promise<MemberWorkspaceState> => ({
        databases: [],
        unreadCount: 3,
        inboxLastSeq: 12,
      }),
    );

    const fakeEnv: Env = {
      ...realEnv,
      FEATURED_TEMPLATES: JSON.stringify({ crm: "org_featured/db_featured_crm" }),
      ORG_DO: proxyNamespace(realEnv.ORG_DO, (name) => {
        if (name === doNames.org(session.orgId)) return { getOverview };
        if (name === doNames.org("org_featured")) return { getDatabaseTemplate };
        return {};
      }) as unknown as Env["ORG_DO"],
      MEMBER_DO: proxyNamespace(realEnv.MEMBER_DO, () => ({
        getWorkspaceState,
      })) as unknown as Env["MEMBER_DO"],
    };

    const req = new Request("https://app.test/");
    const pending = loadConsoleOverviewBundle({
      request: req,
      env: fakeEnv,
      session,
      includeTemplates: true,
      resolveAuth,
    });

    // All three RPC legs MUST already be in-flight BEFORE resolveAuth resolves!
    await vi.waitFor(() => expect(resolveAuth).toHaveBeenCalledTimes(1));
    expect(getOverview).toHaveBeenCalledTimes(1);
    expect(getOverview).toHaveBeenCalledWith({
      uid: session.userId,
      isGuest: false,
      member: null,
    });
    expect(getWorkspaceState).toHaveBeenCalledTimes(1);
    expect(getDatabaseTemplate).toHaveBeenCalledTimes(1);
    expect(getDatabaseTemplate).toHaveBeenCalledWith("db_featured_crm");

    // Resolve auth as an org admin -> no second getOverview call, featured template merged synchronously
    authGate.resolve(
      makeAuth({
        member: {
          id: `mem_${session.orgId}:${session.userId}`,
          roles: ["admin"],
          dbGrants: ["*"],
        },
        isGuest: false,
      }),
    );

    const bundle = await pending;
    expect(getOverview).toHaveBeenCalledTimes(1);
    expect(getDatabaseTemplate).toHaveBeenCalledTimes(1);
    expect(bundle.isGuest).toBe(false);
    expect(bundle.isOrgAdmin).toBe(true);
    expect(bundle.rawOverview?.databases.map((d) => d.id)).toEqual(["db_allowed", "db_secret"]);
    expect(bundle.workspace?.unreadCount).toBe(3);
    expect(bundle.templates.some((t) => t.databaseId === "db_tpl_own")).toBe(true);
    expect(bundle.templates.some((t) => t.databaseId === "db_featured_crm")).toBe(true);

    // Settings base path (`includeTemplates: false`) must skip featured template lookups completely
    getOverview.mockClear();
    getWorkspaceState.mockClear();
    getDatabaseTemplate.mockClear();
    const settingsAuthGate = Promise.withResolvers<AuthContext>();
    const settingsPending = loadConsoleOverviewBundle({
      request: new Request("https://app.test/settings/general"),
      env: fakeEnv,
      session,
      includeTemplates: false,
      resolveAuth: () => settingsAuthGate.promise,
    });

    expect(getOverview).toHaveBeenCalledTimes(1);
    expect(getWorkspaceState).toHaveBeenCalledTimes(1);
    expect(getDatabaseTemplate).toHaveBeenCalledTimes(0);

    settingsAuthGate.resolve(makeAuth({ isGuest: false }));
    const settingsBundle = await settingsPending;
    expect(settingsBundle.templates).toEqual([]);
    expect(getDatabaseTemplate).toHaveBeenCalledTimes(0);
  });

  it("fails closed when a stale non-guest cookie resolves to a guest in MemberDO: discards speculative overview & templates and re-fetches guest-scoped overview", async () => {
    const staleSession = makeSession({
      userId: "usr_w39_demoted",
      roles: ["member"], // Stale cookie omits "guest"
    });

    const guestCaller = makeAuth({
      uid: staleSession.userId,
      isGuest: true,
      member: {
        id: `mem_${staleSession.orgId}:${staleSession.userId}`,
        isGuest: true,
        dbGrants: ["db_allowed"],
        roles: ["guest"],
      },
    });

    const featuredTpl: DatabaseTemplateInfo = {
      orgId: "org_featured",
      databaseId: "db_featured_crm",
      title: "Featured CRM",
      description: "Public featured template",
      visibility: "public",
      updatedAt: "2026-12-20T00:00:00.000Z",
    };

    const getOverview = vi.fn(
      async (caller: Pick<AuthContext, "uid" | "member" | "isGuest">): Promise<OrgOverview> => {
        const isGuest = Boolean(
          caller.isGuest || caller.member?.isGuest || caller.member?.roles.includes("guest"),
        );
        if (isGuest) {
          const grants = new Set(caller.member?.dbGrants ?? []);
          return makeOverview({
            databases: [
              makeDatabaseMeta("db_allowed", "Allowed DB"),
              makeDatabaseMeta("db_secret", "Secret DB"),
            ].filter((db) => grants.has(db.id)),
            templates: [],
          });
        }
        return makeOverview();
      },
    );
    const getDatabaseTemplate = vi.fn(async () => featuredTpl);
    const getWorkspaceState = vi.fn(
      async (): Promise<MemberWorkspaceState> => ({
        databases: [],
        unreadCount: 1,
        inboxLastSeq: 2,
      }),
    );

    const fakeEnv: Env = {
      ...realEnv,
      FEATURED_TEMPLATES: JSON.stringify({ crm: "org_featured/db_featured_crm" }),
      ORG_DO: proxyNamespace(realEnv.ORG_DO, (name) => {
        if (name === doNames.org(staleSession.orgId)) return { getOverview };
        if (name === doNames.org("org_featured")) return { getDatabaseTemplate };
        return {};
      }) as unknown as Env["ORG_DO"],
      MEMBER_DO: proxyNamespace(realEnv.MEMBER_DO, () => ({
        getWorkspaceState,
      })) as unknown as Env["MEMBER_DO"],
    };

    const bundle = await loadConsoleOverviewBundle({
      request: new Request("https://app.test/"),
      env: fakeEnv,
      session: staleSession,
      includeTemplates: true,
      resolveAuth: async () => guestCaller,
    });

    // Must have re-called getOverview with the authoritative guest caller
    expect(getOverview).toHaveBeenCalledTimes(2);
    expect(getOverview.mock.calls[0]?.[0]).toEqual({
      uid: staleSession.userId,
      isGuest: false,
      member: null,
    });
    expect(getOverview.mock.calls[1]?.[0]).toBe(guestCaller);

    // Must leak ZERO ungranted databases and ZERO templates (no org, featured, or built-in starters)
    expect(bundle.isGuest).toBe(true);
    expect(bundle.isOrgAdmin).toBe(false);
    expect(bundle.rawOverview?.databases.map((d) => d.id)).toEqual(["db_allowed"]);
    expect(bundle.templates).toEqual([]);
  });

  it("never calls OrgDO.getOverview speculatively for known guest sessions (session.roles includes 'guest')", async () => {
    const guestSession = makeSession({
      userId: "usr_w39_known_guest",
      roles: ["guest"],
    });
    const authGate = Promise.withResolvers<AuthContext>();
    const resolveAuth = vi.fn(() => authGate.promise);

    const guestCaller = makeAuth({
      uid: guestSession.userId,
      isGuest: true,
      member: {
        id: `mem_${guestSession.orgId}:${guestSession.userId}`,
        isGuest: true,
        dbGrants: ["db_allowed"],
        roles: ["guest"],
      },
    });

    const getOverview = vi.fn(
      async (caller: Pick<AuthContext, "uid" | "member" | "isGuest">): Promise<OrgOverview> => {
        const grants = new Set(caller.member?.dbGrants ?? []);
        return makeOverview({
          databases: [
            makeDatabaseMeta("db_allowed", "Allowed DB"),
            makeDatabaseMeta("db_secret", "Secret DB"),
          ].filter((db) => grants.has(db.id)),
          templates: [],
        });
      },
    );
    const getDatabaseTemplate = vi.fn(async () => null);
    const getWorkspaceState = vi.fn(
      async (): Promise<MemberWorkspaceState> => ({
        databases: [],
        unreadCount: 0,
        inboxLastSeq: 0,
      }),
    );

    const fakeEnv: Env = {
      ...realEnv,
      FEATURED_TEMPLATES: JSON.stringify({ crm: "org_featured/db_featured_crm" }),
      ORG_DO: proxyNamespace(realEnv.ORG_DO, (name) => {
        if (name === doNames.org(guestSession.orgId)) return { getOverview };
        if (name === doNames.org("org_featured")) return { getDatabaseTemplate };
        return {};
      }) as unknown as Env["ORG_DO"],
      MEMBER_DO: proxyNamespace(realEnv.MEMBER_DO, () => ({
        getWorkspaceState,
      })) as unknown as Env["MEMBER_DO"],
    };

    const pending = loadConsoleOverviewBundle({
      request: new Request("https://app.test/"),
      env: fakeEnv,
      session: guestSession,
      includeTemplates: true,
      resolveAuth,
    });

    // While resolveAuth is pending: workspace state starts in parallel, but getOverview & templates do NOT!
    await vi.waitFor(() => expect(resolveAuth).toHaveBeenCalledTimes(1));
    expect(getWorkspaceState).toHaveBeenCalledTimes(1);
    expect(getOverview).toHaveBeenCalledTimes(0);
    expect(getDatabaseTemplate).toHaveBeenCalledTimes(0);

    authGate.resolve(guestCaller);
    const bundle = await pending;

    // After resolveAuth settles: getOverview called exactly ONCE with the guest caller
    expect(getOverview).toHaveBeenCalledTimes(1);
    expect(getOverview).toHaveBeenCalledWith(guestCaller);
    expect(getDatabaseTemplate).toHaveBeenCalledTimes(0);
    expect(bundle.isGuest).toBe(true);
    expect(bundle.isOrgAdmin).toBe(false);
    expect(bundle.rawOverview?.databases.map((d) => d.id)).toEqual(["db_allowed"]);
    expect(bundle.templates).toEqual([]);
  });

  it("propagates defaultDbAccess ('none' | 'viewer' | 'editor') through buildConsoleOverview", () => {
    const levels: ReadonlyArray<OrgDefaultDbAccess> = ["none", "viewer", "editor"];
    for (const level of levels) {
      const overview = buildConsoleOverview(
        makeOverview({ defaultDbAccess: level }),
        [],
        null,
        { env: { SITE_SUBDOMAIN_BASE: undefined, PUBLIC_ORIGIN: undefined }, origin: "https://app.test" },
        { isOrgAdmin: true, isGuest: false },
      );
      expect(overview).not.toBeNull();
      expect(overview?.defaultDbAccess).toBe(level);
    }

    const withoutDefault = buildConsoleOverview(
      makeOverview({ defaultDbAccess: undefined }),
      [],
      null,
      { env: { SITE_SUBDOMAIN_BASE: undefined, PUBLIC_ORIGIN: undefined }, origin: "https://app.test" },
      { isOrgAdmin: false, isGuest: false },
    );
    expect(withoutDefault?.defaultDbAccess).toBeUndefined();
  });

  it("renders SSR /settings/general with org defaultDbAccess pre-populated (no Loading… fallback)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const orgId = "org_w39_ssr_access";
      const cookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "usr_w39_ssr_member",
          name: "SSR Member",
          org_id: orgId,
          org_name: "SSR Access Org",
          roles: ["member"],
          permissions: [],
        }),
      });
      fakeBouncer.onApi("GET", "/api/v1/orgs", () => Response.json({ object: "list", data: [] }));
      fakeBouncer.onApi("GET", `/api/v1/orgs/${orgId}/members`, () =>
        Response.json({ object: "list", data: [] }),
      );
      fakeBouncer.onApi("GET", `/api/v1/orgs/${orgId}/invitations`, () =>
        Response.json({ object: "list", data: [] }),
      );

      const sessionReq = new Request(`${APP_ORIGIN}/settings/general`, {
        headers: { Cookie: cookie },
      });
      const { session } = await readBouncerSession(sessionReq, realEnv, { refresh: false });
      expect(session).not.toBeNull();

      // Set org defaultDbAccess to "editor" in OrgDO
      await realEnv.ORG_DO.getByName(doNames.org(session!.orgId)).setDefaultDbAccess("editor");

      const res = await SELF.fetch(`${APP_ORIGIN}/settings/general`, {
        headers: { Cookie: cookie },
      });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Editor — grant &#x27;editor&#x27; role to all org members");
      expect(html).not.toContain(">Loading…<");
    } finally {
      restore();
    }
  });

  it("L2: omits defaultDbAccess from OrgDO.getOverview for guest callers while keeping it for full members", async () => {
    const orgId = "org_w39_guest_default_access";
    const orgStub = realEnv.ORG_DO.getByName(doNames.org(orgId));
    await orgStub.initOrg({ orgId, name: "Guest Access Org", opsLimit: 100_000 });
    await orgStub.setDefaultDbAccess("editor");

    const memberOverview = (await orgStub.getOverview({
      uid: "usr_member_l2",
      isGuest: false,
      member: { id: `mem_${orgId}:usr_member_l2`, roles: ["member"], dbGrants: ["*"] },
    })) as unknown as OrgOverview;
    expect(memberOverview.defaultDbAccess).toBe("editor");

    const guestOverview = (await orgStub.getOverview({
      uid: "usr_guest_l2",
      isGuest: true,
      member: { id: `mem_${orgId}:usr_guest_l2`, roles: ["guest"], isGuest: true, dbGrants: [] },
    })) as unknown as OrgOverview;
    expect(guestOverview.defaultDbAccess).toBeUndefined();
    expect("defaultDbAccess" in guestOverview).toBe(false);
  });
});
