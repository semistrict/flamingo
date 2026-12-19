import { SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

// `buildMagicNavItems` is a pure helper; avoid loading UI primitives that use `@/lib/utils` under workerd Vitest.
vi.mock("../src/components/home/folder-share-dialog", () => ({
  FolderShareDialog: () => null,
}));
import { doNames, type DatabaseFolder, type DatabaseTemplateInfo } from "@flamingo/protocol";
import type { ConsoleDatabaseItem } from "../src/server/console-fns.ts";
import { env as realEnv } from "./env.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";
import {
  buildWorkspaceSearch,
  DEFAULT_DATABASE_SORT,
  normalizeDatabaseSort,
  parseDatabaseFilters,
  serializeDatabaseFilters,
  toggleDatabaseFilter,
  validateWorkspaceSearch,
} from "../src/components/console-ux-helpers.ts";
import {
  computeFilterCounts,
  computeHomeCounts,
  databaseSitePath,
  filterDatabasesByChips,
  getViewHeader,
  HOME_MAGIC_VIEWS,
  resolveEffectiveFilters,
  selectViewDatabases,
  sortDatabases,
} from "../src/components/home/home-helpers.ts";
import { buildMagicNavItems } from "../src/components/home/home-sidebar.tsx";

const REF_NOW_MS = Date.parse("2026-12-19T12:00:00.000Z");

function makeDb(id: string, overrides: Partial<ConsoleDatabaseItem> = {}): ConsoleDatabaseItem {
  return {
    id,
    name: id,
    slug: id,
    ownerId: "usr_me",
    folderId: null,
    createdAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-10T10:00:00.000Z",
    lastEditedBy: null,
    lastEditSummary: null,
    hasSite: false,
    siteRoute: null,
    siteUrl: null,
    siteUpdatedAt: null,
    sitePreviewVersion: null,
    sitePreviewCached: false,
    starred: false,
    starredAt: null,
    lastOpenedAt: null,
    lastOpenedSurface: null,
    openCount: 0,
    lastEditedByMeAt: null,
    muted: false,
    ...overrides,
  };
}

describe("Console Home UX — collapsed sidebar views, Recently Opened default, & combinable filters", () => {
  it("collapses sidebar magic views to Databases, Starred, and Templates (plus Inbox)", () => {
    expect(HOME_MAGIC_VIEWS).toEqual(["inbox", "databases", "starred", "templates"]);

    const dbs = [
      makeDb("db_1", { hasSite: true, starred: true }),
      makeDb("db_2", { hasSite: false, starred: false }),
    ];
    const counts = computeHomeCounts({
      databases: dbs,
      ownTemplatesByDbId: new Map<string, DatabaseTemplateInfo>(),
      featuredTemplateCount: 4,
      folderById: new Map<string, DatabaseFolder>(),
      unreadInboxCount: 2,
    });
    const navItems = buildMagicNavItems(counts);

    expect(navItems.map((i) => i.view)).toEqual(["databases", "starred", "templates"]);
    expect(navItems.map((i) => i.label)).toEqual(["Databases", "Starred", "Templates"]);
    expect(navItems.map((i) => i.count)).toEqual([2, 1, 4]);
  });

  it("sorts the default `/` view by Recently opened with never-opened databases immediately after by latest activity", () => {
    const neverOpenedOlder = makeDb("db_old", {
      name: "Alpha Old",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-05T00:00:00.000Z",
      lastOpenedAt: null,
    });
    const neverOpenedNewer = makeDb("db_fresh", {
      name: "Zeta Fresh",
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-19T08:00:00.000Z",
      lastOpenedAt: null,
    });
    const openedEarlier = makeDb("db_open_1", {
      name: "Beta Opened Earlier",
      createdAt: "2026-12-02T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
      lastOpenedAt: "2026-12-19T09:00:00.000Z",
    });
    const openedLatest = makeDb("db_open_2", {
      name: "Gamma Opened Latest",
      createdAt: "2026-12-03T00:00:00.000Z",
      updatedAt: "2026-12-03T00:00:00.000Z",
      lastOpenedAt: "2026-12-19T11:30:00.000Z",
    });

    const all = [neverOpenedOlder, openedEarlier, neverOpenedNewer, openedLatest];

    // Default sort ("opened"): opened desc first, then never-opened by updatedAt desc
    expect(sortDatabases(all, DEFAULT_DATABASE_SORT).map((d) => d.id)).toEqual([
      "db_open_2",
      "db_open_1",
      "db_fresh",
      "db_old",
    ]);

    // When NO database has been opened yet, default view is still non-empty (ordered by updatedAt desc)
    expect(sortDatabases([neverOpenedOlder, neverOpenedNewer], "opened").map((d) => d.id)).toEqual([
      "db_fresh",
      "db_old",
    ]);

    // Other sort modes
    expect(sortDatabases(all, "edited").map((d) => d.id)).toEqual([
      "db_fresh",
      "db_old",
      "db_open_2",
      "db_open_1",
    ]);
    expect(sortDatabases(all, "newest").map((d) => d.id)).toEqual([
      "db_fresh",
      "db_open_2",
      "db_open_1",
      "db_old",
    ]);
    expect(sortDatabases(all, "name").map((d) => d.id)).toEqual([
      "db_old",
      "db_open_1",
      "db_open_2",
      "db_fresh",
    ]);
  });

  it("supports combinable filter chips (Has site, Created by me, New 24h, Unfiled) and URL search state", () => {
    const folder: DatabaseFolder = {
      id: "fld_ops",
      orgId: "tnt_test",
      name: "Ops",
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    const folderById = new Map([[folder.id, folder]]);
    const dbs = [
      makeDb("db_site_mine_recent", {
        hasSite: true,
        ownerId: "usr_me",
        createdAt: "2026-12-19T10:00:00.000Z",
        folderId: null,
      }),
      makeDb("db_site_other_filed", {
        hasSite: true,
        ownerId: "usr_other",
        createdAt: "2026-12-19T09:00:00.000Z",
        folderId: "fld_ops",
      }),
      makeDb("db_plain_mine_old", {
        hasSite: false,
        ownerId: "usr_me",
        createdAt: "2026-12-01T00:00:00.000Z",
        folderId: null,
      }),
    ];

    const ctx = { currentUserId: "usr_me", referenceNowMs: REF_NOW_MS, folderById };
    expect(computeFilterCounts(dbs, ctx)).toEqual({
      site: 2,
      mine: 2,
      recent: 2,
      unfiled: 2,
    });

    expect(filterDatabasesByChips(dbs, ["site"], ctx).map((d) => d.id)).toEqual([
      "db_site_mine_recent",
      "db_site_other_filed",
    ]);
    expect(filterDatabasesByChips(dbs, ["site", "mine"], ctx).map((d) => d.id)).toEqual([
      "db_site_mine_recent",
    ]);
    expect(filterDatabasesByChips(dbs, ["mine", "unfiled"], ctx).map((d) => d.id)).toEqual([
      "db_site_mine_recent",
      "db_plain_mine_old",
    ]);

    // Inside a folder, `unfiled` filter is ignored so folder view stays consistent
    const inFolder = selectViewDatabases({
      databases: dbs,
      selection: { kind: "folder", folderId: "fld_ops" },
      currentUserId: "usr_me",
      referenceNowMs: REF_NOW_MS,
      ownTemplatesByDbId: new Map(),
      folderById,
      sort: "opened",
      activeFilters: ["site", "unfiled"],
    });
    expect(inFolder.map((d) => d.id)).toEqual(["db_site_other_filed"]);

    // Search parameter parsing & canonical ordering
    expect(parseDatabaseFilters("unfiled,site,bogus,site")).toEqual(["site", "unfiled"]);
    expect(serializeDatabaseFilters(["unfiled", "mine"])).toBe("mine,unfiled");
    expect(toggleDatabaseFilter(["site"], "mine")).toEqual(["site", "mine"]);
    expect(toggleDatabaseFilter(["site", "mine"], "site")).toEqual(["mine"]);
    expect(normalizeDatabaseSort("edited")).toBe("edited");
    expect(normalizeDatabaseSort("bogus")).toBe("opened");
    expect(buildWorkspaceSearch({ q: "crm", sort: "opened", filters: [] })).toEqual({ q: "crm" });
    expect(buildWorkspaceSearch({ sort: "edited", filters: ["mine", "site"] })).toEqual({
      sort: "edited",
      filter: "site,mine",
    });
    expect(validateWorkspaceSearch({ sort: "opened", filter: "recent,site" })).toEqual({
      filter: "site,recent",
    });
  });

  it("renders crisp Databases header copy (never Sites) and normalizes root /index.html in databaseSitePath", () => {
    const defaultHeader = getViewHeader({
      selection: { kind: "magic", view: "databases" },
      activeFolder: null,
      viewDatabaseCount: 4,
      scopeDatabaseCount: 4,
      totalDatabaseCount: 4,
      orgName: "Acme",
      unreadInboxCount: 0,
      featuredTemplateCount: 0,
      sort: "opened",
      activeFilters: [],
    });
    expect(defaultHeader.title).toBe("Databases");
    expect(defaultHeader.subtitle).toBe("4 databases · sorted by recently opened");

    const filteredHeader = getViewHeader({
      selection: { kind: "magic", view: "databases" },
      activeFolder: null,
      viewDatabaseCount: 1,
      scopeDatabaseCount: 4,
      totalDatabaseCount: 4,
      orgName: "Acme",
      unreadInboxCount: 0,
      featuredTemplateCount: 0,
      sort: "edited",
      activeFilters: ["site", "mine"],
    });
    expect(filteredHeader.title).toBe("Databases");
    expect(filteredHeader.subtitle).toBe(
      "1 of 4 databases · Has site + Created by me · sorted by recently edited",
    );

    expect(databaseSitePath("tnt_1", "db_1", "/index.html", null)).toBe("/sites/tnt_1/db_1/");
    expect(databaseSitePath("tnt_1", "db_1", "/foo/index.html", null)).toBe("/sites/tnt_1/db_1/foo/");
    expect(databaseSitePath("tnt_1", "db_1", "/index.html", "https://acme.test/s/acme/app/")).toBe(
      "https://acme.test/s/acme/app/",
    );
  });

  it("computes effectiveFilters cleanly across views and empty-folder states (L6)", () => {
    // Outside databases and folder views, chip filters are cleared completely
    expect(resolveEffectiveFilters(["site", "mine"], { kind: "magic", view: "starred" }, 2)).toEqual([]);
    expect(resolveEffectiveFilters(["site", "unfiled"], { kind: "magic", view: "templates" }, 2)).toEqual([]);
    expect(resolveEffectiveFilters(["recent"], { kind: "magic", view: "inbox" }, 2)).toEqual([]);

    // Inside a folder view, `unfiled` is stripped while other filters stay active
    expect(
      resolveEffectiveFilters(["site", "mine", "unfiled"], { kind: "folder", folderId: "fld_1" }, 2),
    ).toEqual(["site", "mine"]);
    expect(resolveEffectiveFilters(["unfiled"], { kind: "folder", folderId: "fld_1" }, 2)).toEqual([]);

    // On Databases view: `unfiled` is stripped when folders.length === 0, kept when folders exist
    expect(
      resolveEffectiveFilters(["site", "unfiled"], { kind: "magic", view: "databases" }, 0),
    ).toEqual(["site"]);
    expect(resolveEffectiveFilters(["unfiled"], { kind: "magic", view: "databases" }, 0)).toEqual([]);
    expect(
      resolveEffectiveFilters(["site", "unfiled"], { kind: "magic", view: "databases" }, 1),
    ).toEqual(["site", "unfiled"]);
  });

  it("redirects legacy sidebar view paths (/opened, /edited, /databases, /mine, /recent, /unfiled) to `/` preserving q, sort, and filter (L4)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const cookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "usr_home_ux_redirect",
          name: "UX Tester",
          org_id: "org_home_ux_redirect",
          org_name: "UX Org",
          roles: ["admin"],
          permissions: ["db:manage"],
        }),
      });
      const headers = { Cookie: cookie };

      const legacyPaths: Array<[string, string]> = [
        ["/opened", "/"],
        ["/opened?sort=name&filter=site", "/?sort=name&filter=site"],
        ["/databases", "/"],
        ["/databases?q=ops&sort=edited&filter=mine", "/?q=ops&sort=edited&filter=mine"],
        ["/edited", "/?sort=edited"],
        ["/edited?q=crm", "/?q=crm&sort=edited"],
        ["/edited?q=crm&filter=site", "/?q=crm&sort=edited&filter=site"],
        ["/mine", "/?filter=mine"],
        ["/mine?sort=edited&filter=site", "/?sort=edited&filter=site%2Cmine"],
        ["/recent", "/?filter=recent"],
        ["/recent?q=app&sort=newest&filter=mine", "/?q=app&sort=newest&filter=mine%2Crecent"],
        ["/unfiled", "/?filter=unfiled"],
        ["/unfiled?sort=name&filter=site", "/?sort=name&filter=site%2Cunfiled"],
      ];
      for (const [from, expected] of legacyPaths) {
        const res = await SELF.fetch(`${APP_ORIGIN}${from}`, { headers, redirect: "manual" });
        expect(res.status, from).toBe(307);
        expect(res.headers.get("Location"), from).toBe(expected);
      }

      // `/` renders 200 directly with Databases header (not "Sites") and hides stale `unfiled` badge when no folders exist
      const homeRes = await SELF.fetch(`${APP_ORIGIN}/?filter=unfiled`, { headers });
      expect(homeRes.status).toBe(200);
      const html = await homeRes.text();
      expect(html).toContain("Databases");
      expect(html).not.toContain("Clear filters");

      // Create a folder and verify sidebar & mobile nav links preserve sort & filter (stripping `unfiled` on folder links) (L5)
      const folderRes = await SELF.fetch(`${APP_ORIGIN}/api/console/folders`, {
        method: "POST",
        headers: { ...headers, Origin: APP_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Operations" }),
      });
      expect(folderRes.status).toBe(201);
      const folder = (await folderRes.json()) as { id: string };

      const filteredHomeRes = await SELF.fetch(
        `${APP_ORIGIN}/?sort=edited&filter=site,unfiled`,
        { headers },
      );
      expect(filteredHomeRes.status).toBe(200);
      const filteredHtml = await filteredHomeRes.text();
      expect(filteredHtml).toContain(`/?sort=edited&amp;filter=site%2Cunfiled`);
      expect(filteredHtml).toContain(`/folders/${folder.id}?sort=edited&amp;filter=site`);

      // `/starred?filter=site` never renders stale filter empty-state copy or Clear filters button (L6)
      const starredRes = await SELF.fetch(`${APP_ORIGIN}/starred?filter=site`, { headers });
      expect(starredRes.status).toBe(200);
      const starredHtml = await starredRes.text();
      expect(starredHtml).not.toContain("match the selected filters");
      expect(starredHtml).not.toContain("Clear filters");

      // `/templates` renders inline inside ConsoleHome with the persistent left sidebar (no duplicate header or Back to workspace)
      const templatesRes = await SELF.fetch(`${APP_ORIGIN}/templates`, { headers });
      expect(templatesRes.status).toBe(200);
      const templatesHtml = await templatesRes.text();
      expect(templatesHtml).toContain("Templates — Flamingo Console");
      expect(templatesHtml).toContain('aria-label="Database organization"');
      expect(templatesHtml).toContain("Search starters");
      expect(templatesHtml).toContain("Install &amp; Open");
      expect(templatesHtml).toContain("Customize");
      expect(templatesHtml).not.toContain("Back to workspace");
      expect(templatesHtml).not.toContain("Your databases");
      expect(templatesHtml.match(/<header\b/g)?.length ?? 0).toBe(1);

      // `/settings/connections` places `← Databases` + `Settings` inside the left `<aside>` above the section nav
      const settingsRes = await SELF.fetch(`${APP_ORIGIN}/settings/connections`, { headers });
      expect(settingsRes.status).toBe(200);
      const settingsHtml = await settingsRes.text();
      expect(settingsHtml).toMatch(/<aside[^>]*>[\s\S]*Databases[\s\S]*<h1[^>]*>Settings<\/h1>[\s\S]*aria-label="Settings sections"[\s\S]*<\/aside>/);

      // `/inbox` preloads initial events via SSR so first paint renders real events with ZERO "Loading inbox…" spinner
      const createRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
        method: "POST",
        headers: { ...headers, Origin: APP_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Inbox Preload DB" }),
      });
      expect(createRes.status).toBe(201);
      const createdDb = (await createRes.json()) as { id: string; orgId: string; ownerId: string };
      const memberStub = realEnv.MEMBER_DO.getByName(doNames.member(createdDb.orgId, createdDb.ownerId));
      await memberStub.appendInboxEvent({
        kind: "comment.mention",
        databaseId: createdDb.id,
        databaseName: "Inbox Preload DB",
        title: "SSR Preloaded Mention Event",
        body: "Mentioned directly in first paint",
        markRead: false,
      });

      const inboxRes = await SELF.fetch(`${APP_ORIGIN}/inbox`, { headers });
      expect(inboxRes.status).toBe(200);
      const inboxHtml = await inboxRes.text();
      expect(inboxHtml).toContain("SSR Preloaded Mention Event");
      expect(inboxHtml).not.toContain("Loading inbox…");
    } finally {
      restore();
    }
  });
});
