import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";
import {
  INSPECTOR_ROUTE_TABS,
  SETTINGS_SECTIONS,
  WORKSPACE_VIEW_PATHS,
  isCanonicalSettingsSection,
  isInspectorRouteTab,
  resolveSettingsSection,
  resolveWorkspaceViewFromPath,
  sectionNeedsServerData,
  settingsSectionLoaderPlan,
  validateInspectorSearch,
  validateWorkspaceSearch,
} from "../src/components/console-ux-helpers.ts";
import { INSPECTOR_TABS } from "../src/components/inspector/inspector-types.ts";

describe("Console path routing — pure helpers", () => {
  it("maps workspace paths back to magic views cleanly", () => {
    for (const [view, path] of Object.entries(WORKSPACE_VIEW_PATHS)) {
      expect(resolveWorkspaceViewFromPath(path)).toBe(view);
      if (path !== "/") {
        expect(resolveWorkspaceViewFromPath(`${path}/`)).toBe(view);
      }
    }
    expect(resolveWorkspaceViewFromPath("/unknown")).toBe("databases");
    expect(validateWorkspaceSearch({ q: "  hello  ", view: "inbox" })).toEqual({ q: "  hello  " });
    expect(validateWorkspaceSearch({ q: "   " })).toEqual({});
  });

  it("recognizes canonical settings sections", () => {
    expect(resolveSettingsSection("organization")).toBe("general");
    expect(isCanonicalSettingsSection("organization")).toBe(false);
    expect(isCanonicalSettingsSection("general")).toBe(true);
    for (const section of SETTINGS_SECTIONS) {
      expect(isCanonicalSettingsSection(section)).toBe(true);
      expect(resolveSettingsSection(section)).toBe(section);
    }
  });

  it("scopes settings loaders so fast sections skip unrelated Bouncer and template fetches", () => {
    expect(settingsSectionLoaderPlan("connections")).toEqual({
      fetchBouncerOrgs: false,
      fetchOrgMembers: false,
      fetchOrgInvitations: false,
      fetchBouncerClients: false,
      fetchOrgTheme: false,
      fetchTemplates: false,
    });
    expect(sectionNeedsServerData("connections")).toBe(false);

    expect(settingsSectionLoaderPlan("appearance")).toEqual({
      fetchBouncerOrgs: false,
      fetchOrgMembers: false,
      fetchOrgInvitations: false,
      fetchBouncerClients: false,
      fetchOrgTheme: true,
      fetchTemplates: false,
    });
    expect(sectionNeedsServerData("appearance")).toBe(true);

    expect(settingsSectionLoaderPlan("agents")).toEqual({
      fetchBouncerOrgs: false,
      fetchOrgMembers: false,
      fetchOrgInvitations: false,
      fetchBouncerClients: true,
      fetchOrgTheme: false,
      fetchTemplates: false,
    });
    expect(sectionNeedsServerData("agents")).toBe(true);

    expect(settingsSectionLoaderPlan("general")).toEqual({
      fetchBouncerOrgs: true,
      fetchOrgMembers: true,
      fetchOrgInvitations: true,
      fetchBouncerClients: false,
      fetchOrgTheme: false,
      fetchTemplates: false,
    });

    for (const fastSection of ["connect", "connections", "keys", "audit", "account"] as const) {
      expect(sectionNeedsServerData(fastSection)).toBe(false);
      expect(settingsSectionLoaderPlan(fastSection).fetchTemplates).toBe(false);
    }
  });

  it("validates inspector route tabs and search params", () => {
    expect(isInspectorRouteTab("pages")).toBe(false);
    expect(isInspectorRouteTab("records")).toBe(true);
    expect(isInspectorRouteTab("comments")).toBe(true);
    expect(isInspectorRouteTab("rules")).toBe(true);
    expect(isInspectorRouteTab("bogus")).toBe(false);
    expect(validateInspectorSearch({ collection: "  posts  ", tab: "rules" })).toEqual({
      collection: "posts",
    });
  });

  it("keeps INSPECTOR_ROUTE_TABS in lockstep with INSPECTOR_TABS for every inspector tab", () => {
    expect(INSPECTOR_ROUTE_TABS).toBe(INSPECTOR_TABS);
    for (const tab of INSPECTOR_TABS) {
      expect(isInspectorRouteTab(tab), tab).toBe(true);
    }
  });
});

describe("Console path routing — SSR routes and route-scoped Settings loaders", () => {
  it("renders canonical path routes cleanly and scopes Bouncer calls per Settings route", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const id_token = fakeBouncer.signIdToken({
        sub: "usr_router_test",
        name: "Router Tester",
        org_id: "org_router_test",
        org_name: "Router Org",
        roles: ["admin"],
        permissions: ["db:manage"],
      });
      const cookie = await fakeBouncer.signIn({ id_token });
      const headers = { Cookie: cookie };

      // 1. Canonical workspace path routes render 200 directly
      for (const path of ["/", "/inbox", "/starred", "/templates"]) {
        const res = await SELF.fetch(`${APP_ORIGIN}${path}`, { headers });
        expect(res.status, path).toBe(200);
      }

      // 2. /settings/organization alias still redirects to /settings/general
      const orgAliasRes = await SELF.fetch(`${APP_ORIGIN}/settings/organization?setup=1`, {
        headers,
        redirect: "manual",
      });
      expect(orgAliasRes.status).toBe(307);
      expect(orgAliasRes.headers.get("Location")).toBe("/settings/general?setup=1");

      // 3. Route-scoped Settings loaders: /settings/connections and /settings/appearance make ZERO Bouncer API calls!
      fakeBouncer.apiCalls.length = 0;
      const connectionsRes = await SELF.fetch(`${APP_ORIGIN}/settings/connections`, { headers });
      expect(connectionsRes.status).toBe(200);
      expect(fakeBouncer.apiCalls).toEqual([]);

      const appearanceRes = await SELF.fetch(`${APP_ORIGIN}/settings/appearance`, { headers });
      expect(appearanceRes.status).toBe(200);
      expect(fakeBouncer.apiCalls).toEqual([]);

      // 4. /settings/agents fetches ONLY Bouncer clients (not orgs/members/invitations)
      fakeBouncer.onApi("GET", "/api/v1/orgs/org_router_test/clients", () =>
        Response.json({ object: "list", data: [] }),
      );
      fakeBouncer.apiCalls.length = 0;
      const agentsRes = await SELF.fetch(`${APP_ORIGIN}/settings/agents`, { headers });
      expect(agentsRes.status).toBe(200);
      expect(fakeBouncer.apiCalls.some((c) => c.path.includes("/clients"))).toBe(true);
      expect(fakeBouncer.apiCalls.some((c) => c.path.includes("/members"))).toBe(false);
      expect(fakeBouncer.apiCalls.some((c) => c.path.includes("/invitations"))).toBe(false);

      // 5. /settings/general fetches orgs/members/invitations (and NEVER Bouncer clients)
      fakeBouncer.onApi("GET", "/api/v1/orgs", () => Response.json({ object: "list", data: [] }));
      fakeBouncer.onApi("GET", "/api/v1/orgs/org_router_test/members", () =>
        Response.json({ object: "list", data: [] }),
      );
      fakeBouncer.onApi("GET", "/api/v1/orgs/org_router_test/invitations", () =>
        Response.json({ object: "list", data: [] }),
      );
      fakeBouncer.apiCalls.length = 0;
      const generalRes = await SELF.fetch(`${APP_ORIGIN}/settings/general`, { headers });
      expect(generalRes.status).toBe(200);
      expect(fakeBouncer.apiCalls.some((c) => c.path === "/api/v1/orgs")).toBe(true);
      expect(fakeBouncer.apiCalls.some((c) => c.path.includes("/members"))).toBe(true);
      expect(fakeBouncer.apiCalls.some((c) => c.path.includes("/invitations"))).toBe(true);
      expect(fakeBouncer.apiCalls.some((c) => c.path.includes("/clients"))).toBe(false);

      // 6. Signed-out deep links preserve clean path + query in return_to
      const anonRes = await SELF.fetch(`${APP_ORIGIN}/settings/connections?setup=github`);
      expect(anonRes.status).toBe(200);
      const anonHtml = await anonRes.text();
      expect(anonHtml).toContain(
        `/auth/login?return_to=${encodeURIComponent("/settings/connections?setup=github")}`,
      );
    } finally {
      restore();
    }
  });
});
