import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";
import {
  INSPECTOR_ROUTE_TABS,
  SETTINGS_SECTIONS,
  WORKSPACE_VIEW_PATHS,
  canonicalizeConsoleHref,
  isCanonicalSettingsSection,
  isInspectorRouteTab,
  mergeWorkspaceRedirectSearch,
  resolveLegacyInspectorRedirect,
  resolveLegacySettingsRedirect,
  resolveLegacyWorkspaceRedirect,
  resolveSettingsSection,
  resolveWorkspaceViewFromPath,
  sectionNeedsServerData,
  settingsSectionLoaderPlan,
  validateInspectorSearch,
  validateWorkspaceSearch,
} from "../src/components/console-ux-helpers.ts";
import { INSPECTOR_TABS } from "../src/components/inspector/inspector-types.ts";

describe("Console path routing — pure helpers", () => {
  it("resolves all legacy /?view=... and /?folder=... workspace redirects while preserving ?q=", () => {
    expect(resolveLegacyWorkspaceRedirect({ view: "inbox" })).toEqual({
      to: "/inbox",
      search: {},
    });
    expect(resolveLegacyWorkspaceRedirect({ view: "starred", q: "prod" })).toEqual({
      to: "/starred",
      search: { q: "prod" },
    });
    expect(resolveLegacyWorkspaceRedirect({ view: "recent" })).toEqual({
      to: "/",
      search: { filter: "recent" },
    });
    expect(resolveLegacyWorkspaceRedirect({ view: "edited" })).toEqual({
      to: "/",
      search: { sort: "edited" },
    });
    expect(resolveLegacyWorkspaceRedirect({ view: "opened" })).toEqual({
      to: "/",
      search: {},
    });
    expect(resolveLegacyWorkspaceRedirect({ view: "all" })).toEqual({
      to: "/",
      search: {},
    });
    expect(resolveLegacyWorkspaceRedirect({ view: "mine" })).toEqual({
      to: "/",
      search: { filter: "mine" },
    });
    expect(resolveLegacyWorkspaceRedirect({ view: "templates" })).toEqual({
      to: "/templates",
      search: {},
    });
    expect(resolveLegacyWorkspaceRedirect({ view: "unfiled" })).toEqual({
      to: "/",
      search: { filter: "unfiled" },
    });
    expect(resolveLegacyWorkspaceRedirect({ view: "sites", q: "app" })).toEqual({
      to: "/",
      search: { q: "app", filter: "site" },
    });
    expect(resolveLegacyWorkspaceRedirect({ folder: "fld_42", q: "crm" })).toEqual({
      to: "/folders/$folderId",
      params: { folderId: "fld_42" },
      search: { q: "crm" },
    });
    // Preserves & merges incoming q, sort, and filter across redirects (L4)
    expect(
      resolveLegacyWorkspaceRedirect({ view: "edited", q: "crm", filter: "site" }),
    ).toEqual({
      to: "/",
      search: { q: "crm", sort: "edited", filter: "site" },
    });
    expect(
      resolveLegacyWorkspaceRedirect({ view: "mine", sort: "edited", filter: "site" }),
    ).toEqual({
      to: "/",
      search: { sort: "edited", filter: "site,mine" },
    });
    expect(
      resolveLegacyWorkspaceRedirect({ view: "all", sort: "name", filter: "recent" }),
    ).toEqual({
      to: "/",
      search: { sort: "name", filter: "recent" },
    });
    expect(
      resolveLegacyWorkspaceRedirect({ folder: "fld_42", q: "crm", sort: "edited", filter: "site,unfiled" }),
    ).toEqual({
      to: "/folders/$folderId",
      params: { folderId: "fld_42" },
      search: { q: "crm", sort: "edited", filter: "site" },
    });
    expect(
      mergeWorkspaceRedirectSearch({ q: "ops", sort: "newest", filter: "site" }, { filters: ["mine"] }),
    ).toEqual({ q: "ops", sort: "newest", filter: "site,mine" });
    expect(resolveLegacyWorkspaceRedirect({ view: "not-a-view" })).toBeNull();
    expect(resolveLegacyWorkspaceRedirect({ q: "only-filter" })).toBeNull();
  });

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

  it("resolves legacy /settings?tab=... redirects while preserving extra params and hashes", () => {
    expect(resolveLegacySettingsRedirect("?tab=connections&setup=github", "#draft=tok_1")).toEqual({
      to: "/settings/$section",
      params: { section: "connections" },
      search: { setup: "github" },
      hash: "draft=tok_1",
    });
    expect(resolveLegacySettingsRedirect("?tab=appearance")).toEqual({
      to: "/settings/$section",
      params: { section: "appearance" },
      search: {},
      hash: undefined,
    });
    expect(resolveLegacySettingsRedirect("?tab=agents")).toEqual({
      to: "/settings/$section",
      params: { section: "agents" },
      search: {},
      hash: undefined,
    });
    expect(resolveLegacySettingsRedirect("?tab=keys")).toEqual({
      to: "/settings/$section",
      params: { section: "keys" },
      search: {},
      hash: undefined,
    });
    expect(resolveLegacySettingsRedirect("?tab=organization&foo=bar")).toEqual({
      to: "/settings/$section",
      params: { section: "general" },
      search: { foo: "bar" },
      hash: undefined,
    });
    expect(resolveLegacySettingsRedirect("?tab=unknown")).toBeNull();
    expect(resolveLegacySettingsRedirect("?setup=only")).toBeNull();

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

  it("resolves legacy /databases/$databaseId?tab=... redirects while preserving ?collection=", () => {
    expect(
      resolveLegacyInspectorRedirect("db_1", "?tab=rules&collection=users/u_1/posts"),
    ).toEqual({
      to: "/databases/$databaseId/$tab",
      params: { databaseId: "db_1", tab: "rules" },
      search: { collection: "users/u_1/posts" },
      hash: undefined,
    });
    expect(resolveLegacyInspectorRedirect("db_1", "?tab=pages")).toEqual({
      to: "/databases/$databaseId/$tab",
      params: { databaseId: "db_1", tab: "pages" },
      search: {},
      hash: undefined,
    });
    expect(resolveLegacyInspectorRedirect("db_1", "?tab=comments")).toEqual({
      to: "/databases/$databaseId/$tab",
      params: { databaseId: "db_1", tab: "comments" },
      search: {},
      hash: undefined,
    });
    expect(resolveLegacyInspectorRedirect("db_1", "?tab=checkpoints")).toEqual({
      to: "/databases/$databaseId/$tab",
      params: { databaseId: "db_1", tab: "checkpoints" },
      search: {},
      hash: undefined,
    });
    expect(resolveLegacyInspectorRedirect("db_1", "?tab=logs")).toEqual({
      to: "/databases/$databaseId/$tab",
      params: { databaseId: "db_1", tab: "logs" },
      search: {},
      hash: undefined,
    });
    expect(resolveLegacyInspectorRedirect("db_1", "?tab=internals")).toEqual({
      to: "/databases/$databaseId/$tab",
      params: { databaseId: "db_1", tab: "internals" },
      search: {},
      hash: undefined,
    });
    expect(resolveLegacyInspectorRedirect("db_1", "?tab=records&collection=items")).toEqual({
      to: "/databases/$databaseId",
      params: { databaseId: "db_1" },
      search: { collection: "items" },
      hash: undefined,
    });
    expect(resolveLegacyInspectorRedirect("db_1", "?tab=unknown")).toBeNull();
    expect(resolveLegacyInspectorRedirect("db_1", "?collection=items")).toBeNull();

    expect(isInspectorRouteTab("pages")).toBe(true);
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
      const redirect = resolveLegacyInspectorRedirect("db_demo", `?tab=${tab}`);
      if (tab === "records") {
        expect(redirect, tab).toEqual({
          to: "/databases/$databaseId",
          params: { databaseId: "db_demo" },
          search: {},
          hash: undefined,
        });
        expect(canonicalizeConsoleHref(`/databases/db_demo?tab=${tab}`), tab).toBe("/databases/db_demo");
      } else {
        expect(redirect, tab).toEqual({
          to: "/databases/$databaseId/$tab",
          params: { databaseId: "db_demo", tab },
          search: {},
          hash: undefined,
        });
        expect(canonicalizeConsoleHref(`/databases/db_demo?tab=${tab}`), tab).toBe(
          `/databases/db_demo/${tab}`,
        );
      }
    }
  });

  it("canonicalizes both legacy and modern console hrefs for Inbox navigation without altering hosted site URLs", () => {
    expect(canonicalizeConsoleHref("/?view=all")).toBe("/");
    expect(canonicalizeConsoleHref("/?view=edited")).toBe("/?sort=edited");
    expect(canonicalizeConsoleHref("/?view=mine")).toBe("/?filter=mine");
    expect(canonicalizeConsoleHref("/?view=sites")).toBe("/?filter=site");
    expect(canonicalizeConsoleHref("/?view=inbox&q=alert")).toBe("/inbox?q=alert");
    expect(canonicalizeConsoleHref("/?folder=fld_1")).toBe("/folders/fld_1");
    expect(canonicalizeConsoleHref("/databases/db_1?tab=pages")).toBe("/databases/db_1/pages");
    expect(canonicalizeConsoleHref("/databases/db_1/pages")).toBe("/databases/db_1/pages");
    expect(canonicalizeConsoleHref("/databases/db_1?tab=comments")).toBe("/databases/db_1/comments");
    expect(canonicalizeConsoleHref("/databases/db_1/comments")).toBe("/databases/db_1/comments");
    expect(canonicalizeConsoleHref("/databases/db_1?tab=rules")).toBe("/databases/db_1/rules");
    expect(canonicalizeConsoleHref("/databases/db_1?tab=checkpoints&collection=tasks")).toBe(
      "/databases/db_1/checkpoints?collection=tasks",
    );
    expect(canonicalizeConsoleHref("/databases/db_1/rules")).toBe("/databases/db_1/rules");
    expect(canonicalizeConsoleHref("/settings?tab=connections&setup=github#draft=abc")).toBe(
      "/settings/connections?setup=github#draft=abc",
    );
    expect(canonicalizeConsoleHref("/settings/organization")).toBe("/settings/general");
    expect(canonicalizeConsoleHref("/sites/org_1/db_1/board?view=open")).toBe(
      "/sites/org_1/db_1/board?view=open",
    );
    expect(canonicalizeConsoleHref("https://example.com/?view=all")).toBe(
      "https://example.com/?view=all",
    );
  });
});

describe("Console path routing — SSR redirects and route-scoped Settings loaders", () => {
  it("redirects legacy workspace, settings, and inspector query URLs cleanly and scopes Bouncer calls per Settings route", async () => {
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

      // 1. Legacy workspace query redirects
      const workspaceCases: Array<[string, string]> = [
        ["/?view=inbox", "/inbox"],
        ["/?view=starred&q=prod", "/starred?q=prod"],
        ["/?view=recent", "/?filter=recent"],
        ["/?view=edited", "/?sort=edited"],
        ["/?view=edited&filter=site", "/?sort=edited&filter=site"],
        ["/?view=mine&sort=edited&filter=site", "/?sort=edited&filter=site%2Cmine"],
        ["/?view=all", "/"],
        ["/?view=sites", "/?filter=site"],
        ["/?folder=fld_alpha", "/folders/fld_alpha"],
        ["/?folder=fld_alpha&sort=edited&filter=site,unfiled", "/folders/fld_alpha?sort=edited&filter=site"],
      ];
      for (const [from, expectedLocation] of workspaceCases) {
        const res = await SELF.fetch(`${APP_ORIGIN}${from}`, { headers, redirect: "manual" });
        expect(res.status, from).toBe(307);
        expect(res.headers.get("Location"), from).toBe(expectedLocation);
      }

      // 2. Legacy settings query & alias redirects (preserving extra params like ?setup=...)
      const settingsCases: Array<[string, string]> = [
        ["/settings?tab=connections&setup=github", "/settings/connections?setup=github"],
        ["/settings?tab=appearance", "/settings/appearance"],
        ["/settings?tab=agents", "/settings/agents"],
        ["/settings?tab=keys", "/settings/keys"],
        ["/settings?tab=organization", "/settings/general"],
        ["/settings/organization?setup=1", "/settings/general?setup=1"],
      ];
      for (const [from, expectedLocation] of settingsCases) {
        const res = await SELF.fetch(`${APP_ORIGIN}${from}`, { headers, redirect: "manual" });
        expect(res.status, from).toBe(307);
        expect(res.headers.get("Location"), from).toBe(expectedLocation);
      }

      // 3. Legacy inspector query redirects (preserving ?collection=...)
      const inspectorCases: Array<[string, string]> = [
        ["/databases/db_demo?tab=pages", "/databases/db_demo/pages"],
        ["/databases/db_demo?tab=comments", "/databases/db_demo/comments"],
        ["/databases/db_demo?tab=rules&collection=users", "/databases/db_demo/rules?collection=users"],
        ["/databases/db_demo?tab=bindings", "/databases/db_demo/bindings"],
        ["/databases/db_demo?tab=checkpoints", "/databases/db_demo/checkpoints"],
        ["/databases/db_demo?tab=logs", "/databases/db_demo/logs"],
        ["/databases/db_demo?tab=internals", "/databases/db_demo/internals"],
      ];
      for (const [from, expectedLocation] of inspectorCases) {
        const res = await SELF.fetch(`${APP_ORIGIN}${from}`, { headers, redirect: "manual" });
        expect(res.status, from).toBe(307);
        expect(res.headers.get("Location"), from).toBe(expectedLocation);
      }

      // 4. Canonical workspace path routes render 200 directly
      for (const path of ["/", "/inbox", "/starred", "/templates"]) {
        const res = await SELF.fetch(`${APP_ORIGIN}${path}`, { headers });
        expect(res.status, path).toBe(200);
      }

      // 5. Route-scoped Settings loaders: /settings/connections and /settings/appearance make ZERO Bouncer API calls!
      fakeBouncer.apiCalls.length = 0;
      const connectionsRes = await SELF.fetch(`${APP_ORIGIN}/settings/connections`, { headers });
      expect(connectionsRes.status).toBe(200);
      expect(fakeBouncer.apiCalls).toEqual([]);

      const appearanceRes = await SELF.fetch(`${APP_ORIGIN}/settings/appearance`, { headers });
      expect(appearanceRes.status).toBe(200);
      expect(fakeBouncer.apiCalls).toEqual([]);

      // 6. /settings/agents fetches ONLY Bouncer clients (not orgs/members/invitations)
      fakeBouncer.onApi("GET", "/api/v1/orgs/org_router_test/clients", () =>
        Response.json({ object: "list", data: [] }),
      );
      fakeBouncer.apiCalls.length = 0;
      const agentsRes = await SELF.fetch(`${APP_ORIGIN}/settings/agents`, { headers });
      expect(agentsRes.status).toBe(200);
      expect(fakeBouncer.apiCalls.some((c) => c.path.includes("/clients"))).toBe(true);
      expect(fakeBouncer.apiCalls.some((c) => c.path.includes("/members"))).toBe(false);
      expect(fakeBouncer.apiCalls.some((c) => c.path.includes("/invitations"))).toBe(false);

      // 7. /settings/general fetches orgs/members/invitations (and NEVER Bouncer clients)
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

      // 8. Signed-out deep links preserve clean path + query in return_to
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
