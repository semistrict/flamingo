import { INSPECTOR_TABS } from "@flamingo/protocol";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";
import {
  SETTINGS_SECTIONS,
  WORKSPACE_VIEW_PATHS,
  isCanonicalSettingsSection,
  isInspectorRouteTab,
  resolveInspectorTab,
  resolveSettingsSection,
  resolveWorkspaceViewFromPath,
  sectionNeedsServerData,
  settingsSectionLoaderPlan,
  validateInspectorSearch,
  validateWorkspaceSearch,
} from "../src/components/console-ux-helpers.ts";
import { resolveRouteContext } from "../src/components/command-palette/route-context.ts";
import {
  formatGitLocation,
  GIT_ROOT,
  parseGitLocation,
  revisionOptions,
  type GitLocation,
} from "../src/components/inspector/git/git-location.ts";
import { isAllowedSsrPath } from "../src/ssr-gate.ts";

describe("Console path routing — pure helpers", () => {
  it("maps workspace paths back to magic views cleanly", () => {
    for (const [view, path] of Object.entries(WORKSPACE_VIEW_PATHS)) {
      expect(resolveWorkspaceViewFromPath(path)).toBe(view);
      expect(resolveWorkspaceViewFromPath(`${path}/`)).toBe(view);
    }
    expect(resolveWorkspaceViewFromPath("/unknown")).toBe("databases");
    expect(validateWorkspaceSearch({ q: "  hello  ", view: "inbox" })).toEqual({ q: "  hello  " });
    expect(validateWorkspaceSearch({ q: "   " })).toEqual({});
  });

  it("allowlists only exact TanStack Start SSR routes", () => {
    for (const allowed of [
      "/",
      "/console",
      "/console/",
      "/console/inbox",
      "/console/starred",
      "/console/folders/fld_1",
      "/console/sites/db_1/rules",
      "/console/settings/connections",
      "/docs",
      "/docs/getting-started",
      "/oauth/authorize",
      "/device",
      "/privacy",
      "/_serverFn/abc",
    ]) {
      expect(isAllowedSsrPath(allowed), allowed).toBe(true);
    }

    for (const blocked of [
      "/inbox",
      "/starred",
      "/folders/fld_1",
      "/databases/db_1",
      "/settings",
      "/settings/connections",
      "/consoles",
      "/docs-extra",
      "/random/path",
    ]) {
      expect(isAllowedSsrPath(blocked), blocked).toBe(false);
    }
  });

  it("recognizes canonical settings sections", () => {
    expect(resolveSettingsSection("organization")).toBeNull();
    expect(isCanonicalSettingsSection("organization")).toBe(false);
    expect(isCanonicalSettingsSection("general")).toBe(true);
    for (const section of SETTINGS_SECTIONS) {
      expect(isCanonicalSettingsSection(section)).toBe(true);
      expect(resolveSettingsSection(section)).toBe(section);
    }
  });

  it("scopes settings loaders so fast sections skip unrelated Bouncer fetches", () => {
    expect(settingsSectionLoaderPlan("connections")).toEqual({
      fetchBouncerOrgs: false,
      fetchOrgMembers: false,
      fetchOrgInvitations: false,
      fetchBouncerClients: false,
      fetchOrgTheme: false,
    });
    expect(sectionNeedsServerData("connections")).toBe(false);

    expect(settingsSectionLoaderPlan("appearance")).toEqual({
      fetchBouncerOrgs: false,
      fetchOrgMembers: false,
      fetchOrgInvitations: false,
      fetchBouncerClients: false,
      fetchOrgTheme: true,
    });
    expect(sectionNeedsServerData("appearance")).toBe(true);

    expect(settingsSectionLoaderPlan("agents")).toEqual({
      fetchBouncerOrgs: false,
      fetchOrgMembers: false,
      fetchOrgInvitations: false,
      fetchBouncerClients: true,
      fetchOrgTheme: false,
    });
    expect(sectionNeedsServerData("agents")).toBe(true);

    expect(settingsSectionLoaderPlan("general")).toEqual({
      fetchBouncerOrgs: true,
      fetchOrgMembers: true,
      fetchOrgInvitations: true,
      fetchBouncerClients: false,
      fetchOrgTheme: false,
    });

    for (const fastSection of ["connect", "connections", "keys", "audit", "account"] as const) {
      expect(sectionNeedsServerData(fastSection)).toBe(false);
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
    expect(validateInspectorSearch({ ref: "refs/heads/main" })).toEqual({ ref: "refs/heads/main" });
    expect(validateInspectorSearch({ ref: 7, collection: "" })).toEqual({});
  });

  it("sends the audit log's old address to the logs", async () => {
    const res = await SELF.fetch(`${APP_ORIGIN}/console/sites/site_1/audit`, { redirect: "manual" });
    expect([302, 307]).toContain(res.status);
    expect(res.headers.get("Location")).toMatch(/\/console\/sites\/site_1\/logs$/);
  });

  it("has a route for every inspector tab", () => {
    for (const tab of INSPECTOR_TABS) {
      expect(isInspectorRouteTab(tab), tab).toBe(true);
    }
  });
});

describe("Source tab locations", () => {
  it("round-trips every view through its path, and knows no others", () => {
    const locations: Array<[string, GitLocation]> = [
      ["", GIT_ROOT],
      ["files/site/index.html", { view: "files", path: "site/index.html" }],
      ["files/commits", { view: "files", path: "commits" }],
      ["commits", { view: "commits" }],
      ["commits/abc", { view: "commit", oid: "abc" }],
    ];
    for (const [path, location] of locations) {
      expect(parseGitLocation(path), path).toEqual(location);
      expect(formatGitLocation(location)).toBe(path);
    }
    expect(parseGitLocation("files/")).toEqual(GIT_ROOT);
    expect(parseGitLocation("branches")).toBeNull();
    expect(parseGitLocation("commits/abc/def")).toBeNull();
  });

  it("lists branches, then tags, then other refs, and a commit being looked at first", () => {
    const refs = ["refs/notes/commits", "refs/heads/draft", "refs/heads/main", "refs/tags/v1"];
    const labels = (current: string | null) => revisionOptions(refs, current).map((option) => option.label);
    expect(labels("refs/heads/main")).toEqual(["draft", "main", "tag v1", "notes/commits"]);
    expect(labels("a".repeat(40))[0]).toBe("commit aaaaaaa");
  });

  it("opens a site on Source, and on Database when the address names a collection", () => {
    expect(resolveInspectorTab(undefined, {})).toBe("source");
    expect(resolveInspectorTab(undefined, { collection: "tasks" })).toBe("records");
    expect(resolveInspectorTab("rules", { collection: "tasks" })).toBe("rules");
    expect(resolveInspectorTab("source", { collection: "tasks" })).toBe("source");
  });

  it("gives the command palette the site and tab the page shows", () => {
    const contextOf = (pathname: string, searchStr = "") => resolveRouteContext({ pathname, searchStr });
    expect(contextOf("/console/sites/site_1/source/files/site/a.html")).toEqual({
      databaseId: "site_1",
      activeTab: "source",
    });
    expect(contextOf("/console/sites/site_1")).toEqual({ databaseId: "site_1", activeTab: "source" });
    expect(contextOf("/console/sites/site_1", "?collection=tasks")).toEqual({
      databaseId: "site_1",
      activeTab: "records",
    });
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
        permissions: ["site:manage"],
      });
      const cookie = await fakeBouncer.signIn({ id_token });
      const headers = { Cookie: cookie };

      // 0. Root `/` redirects signed-in users to `/console`, renders landing page for signed-out, and serves markdown for agents
      const signedInRoot = await SELF.fetch(`${APP_ORIGIN}/`, { headers, redirect: "manual" });
      expect([302, 307]).toContain(signedInRoot.status);
      expect(signedInRoot.headers.get("Location")).toBe("/console");

      const signedOutRoot = await SELF.fetch(`${APP_ORIGIN}/`, { redirect: "manual" });
      expect(signedOutRoot.status).toBe(200);
      expect(await signedOutRoot.text()).toContain("Sign in with Bouncer");

      const markdownRoot = await SELF.fetch(`${APP_ORIGIN}/`, {
        headers: { Accept: "text/markdown" },
      });
      expect(markdownRoot.status).toBe(200);
      expect(markdownRoot.headers.get("Content-Type")).toContain("text/markdown");

      // 1. Canonical workspace path routes under `/console` render 200 directly
      for (const path of ["/console", "/console/inbox", "/console/starred"]) {
        const res = await SELF.fetch(`${APP_ORIGIN}${path}`, { headers });
        expect(res.status, path).toBe(200);
      }

      // 1b. Retired apex Console paths and unknown paths return a fast lightweight edge 404 (not React SSR HTML)
      for (const retired of ["/inbox", "/starred", "/settings", "/databases/db_1", "/does-not-exist"]) {
        const res = await SELF.fetch(`${APP_ORIGIN}${retired}`, { headers, redirect: "manual" });
        expect(res.status, retired).toBe(404);
        expect(res.headers.get("Content-Type")).toContain("text/plain");
        expect(await res.text()).toBe("Not Found");
      }

      // 2. Removed /console/settings/organization alias returns 404
      const orgAliasRes = await SELF.fetch(`${APP_ORIGIN}/console/settings/organization?setup=1`, {
        headers,
        redirect: "manual",
      });
      expect(orgAliasRes.status).toBe(404);

      // 3. Route-scoped Settings loaders: /console/settings/connections and /console/settings/appearance make ZERO Bouncer API calls!
      fakeBouncer.apiCalls.length = 0;
      const connectionsRes = await SELF.fetch(`${APP_ORIGIN}/console/settings/connections`, { headers });
      expect(connectionsRes.status).toBe(200);
      expect(fakeBouncer.apiCalls).toEqual([]);

      const appearanceRes = await SELF.fetch(`${APP_ORIGIN}/console/settings/appearance`, { headers });
      expect(appearanceRes.status).toBe(200);
      expect(fakeBouncer.apiCalls).toEqual([]);

      // 4. /console/settings/agents fetches ONLY Bouncer clients (not orgs/members/invitations)
      fakeBouncer.onApi("GET", "/api/v1/orgs/org_router_test/clients", () =>
        Response.json({ object: "list", data: [] }),
      );
      fakeBouncer.apiCalls.length = 0;
      const agentsRes = await SELF.fetch(`${APP_ORIGIN}/console/settings/agents`, { headers });
      expect(agentsRes.status).toBe(200);
      expect(fakeBouncer.apiCalls.some((c) => c.path.includes("/clients"))).toBe(true);
      expect(fakeBouncer.apiCalls.some((c) => c.path.includes("/members"))).toBe(false);
      expect(fakeBouncer.apiCalls.some((c) => c.path.includes("/invitations"))).toBe(false);

      // 5. /console/settings/general fetches orgs/members/invitations (and NEVER Bouncer clients)
      fakeBouncer.onApi("GET", "/api/v1/orgs", () => Response.json({ object: "list", data: [] }));
      fakeBouncer.onApi("GET", "/api/v1/orgs/org_router_test/members", () =>
        Response.json({ object: "list", data: [] }),
      );
      fakeBouncer.onApi("GET", "/api/v1/orgs/org_router_test/invitations", () =>
        Response.json({ object: "list", data: [] }),
      );
      fakeBouncer.apiCalls.length = 0;
      const generalRes = await SELF.fetch(`${APP_ORIGIN}/console/settings/general`, { headers });
      expect(generalRes.status).toBe(200);
      expect(fakeBouncer.apiCalls.some((c) => c.path === "/api/v1/orgs")).toBe(true);
      expect(fakeBouncer.apiCalls.some((c) => c.path.includes("/members"))).toBe(true);
      expect(fakeBouncer.apiCalls.some((c) => c.path.includes("/invitations"))).toBe(true);
      expect(fakeBouncer.apiCalls.some((c) => c.path.includes("/clients"))).toBe(false);

      // 6. Signed-out deep links preserve clean path + query in return_to
      const anonRes = await SELF.fetch(`${APP_ORIGIN}/console/settings/connections?setup=github`);
      expect(anonRes.status).toBe(200);
      const anonHtml = await anonRes.text();
      expect(anonHtml).toContain(
        `/auth/login?return_to=${encodeURIComponent("/console/settings/connections?setup=github")}`,
      );
    } finally {
      restore();
    }
  });
});
