import type {
  DatabaseFolder,
  DatabaseMeta,
  DatabaseTemplateInfo,
} from "@flamingo/protocol";
import type { ConsoleDatabaseItem } from "../../server/console-fns.ts";
import {
  DEFAULT_DATABASE_SORT,
  type DatabaseFilterKey,
  type DatabaseSortKey,
  type WorkspaceSearch,
} from "../console-ux-helpers.ts";

export const HOME_MAGIC_VIEWS = ["inbox", "databases", "starred", "templates"] as const;
export type MagicView = (typeof HOME_MAGIC_VIEWS)[number];

export type HomeSearch = WorkspaceSearch;

export type ActiveSelection =
  | { kind: "magic"; view: MagicView }
  | { kind: "folder"; folderId: string };

export interface HomeCounts {
  inbox: number;
  all: number;
  starred: number;
  templates: number;
  byFolder: Map<string, number>;
}

export interface FilterChipCounts {
  site: number;
  mine: number;
  recent: number;
  unfiled: number;
}

export interface ViewHeader {
  title: string;
  subtitle: string;
}

export const DATABASE_SORT_LABELS: Record<DatabaseSortKey, string> = {
  opened: "Recently opened",
  edited: "Recently edited",
  newest: "Newest",
  name: "Name (A–Z)",
};

export const DATABASE_FILTER_LABELS: Record<DatabaseFilterKey, string> = {
  site: "Has site",
  mine: "Created by me",
  recent: "New (24h)",
  unfiled: "Unfiled",
};

const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

export function templateId(t: DatabaseTemplateInfo): string {
  return `${t.orgId}/${t.databaseId}`;
}

export function sortFolders(list: DatabaseFolder[]): DatabaseFolder[] {
  return [...list].sort(
    (a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
      a.createdAt.localeCompare(b.createdAt),
  );
}

export function isCreatedWithin24h(createdAt: string, referenceNowMs: number): boolean {
  const ts = Date.parse(createdAt);
  if (Number.isNaN(ts)) return false;
  return referenceNowMs - ts <= RECENT_WINDOW_MS;
}

export function databaseSitePath(
  orgId: string,
  databaseId: string,
  siteRoute?: string | null,
  siteUrl?: string | null,
): string {
  const canonicalShort = siteUrl?.trim();
  if (canonicalShort) return canonicalShort;
  const base = `/sites/${encodeURIComponent(orgId)}/${encodeURIComponent(databaseId)}`;
  const rawRoute = (siteRoute ?? "").replace(/^\/+/, "");
  const cleanRoute = rawRoute.replace(/(^|\/)index\.html\/?$/, "$1");
  return `${base}/${cleanRoute}`;
}

export function formatApiError(data: unknown, status: number): string {
  if (data && typeof data === "object" && "error" in data) {
    const err = (data as { error?: { message?: string; hint?: string } }).error;
    if (err?.message) {
      return err.hint ? `${err.message} (${err.hint})` : err.message;
    }
  }
  return `Request failed (HTTP ${status})`;
}

export { buildSessionHeaders } from "../../lib/session-headers.ts";

export function buildFilterSearch(filter: string): WorkspaceSearch {
  return filter.trim() ? { q: filter } : {};
}

/** A database the API just created (`DatabaseMeta`) as a console list item. */
export function toConsoleItem(meta: DatabaseMeta): ConsoleDatabaseItem {
  return {
    id: meta.id,
    name: meta.name,
    slug: meta.slug ?? null,
    ownerId: meta.ownerId,
    folderId: meta.folderId ?? null,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt ?? meta.siteUpdatedAt ?? meta.createdAt,
    lastEditedBy: meta.lastEditedBy ?? null,
    lastEditSummary: meta.lastEditSummary ?? null,
    hasSite: Boolean(meta.hasSite),
    siteRoute: meta.siteRoute ?? null,
    siteUrl: meta.siteUrl ?? null,
    siteUpdatedAt: meta.siteUpdatedAt ?? null,
    sitePreviewVersion: meta.sitePreviewVersion ?? null,
    sitePreviewCached: Boolean(meta.sitePreviewCached),
    starred: false,
    starredAt: null,
    lastOpenedAt: null,
    lastOpenedSurface: null,
    openCount: 0,
    lastEditedByMeAt: meta.createdAt,
    muted: false,
  };
}

export function computeHomeCounts(params: {
  databases: ConsoleDatabaseItem[];
  ownTemplatesByDbId: Map<string, DatabaseTemplateInfo>;
  featuredTemplateCount: number;
  folderById: Map<string, DatabaseFolder>;
  unreadInboxCount: number;
}): HomeCounts {
  const {
    databases,
    ownTemplatesByDbId,
    featuredTemplateCount,
    folderById,
    unreadInboxCount,
  } = params;
  const byFolder = new Map<string, number>();
  let starred = 0;
  let ownTemplates = 0;

  for (const db of databases) {
    if (db.starred) starred++;
    if (ownTemplatesByDbId.has(db.id)) ownTemplates++;
    if (db.folderId && folderById.has(db.folderId)) {
      byFolder.set(db.folderId, (byFolder.get(db.folderId) ?? 0) + 1);
    }
  }

  return {
    inbox: unreadInboxCount,
    all: databases.length,
    starred,
    templates: ownTemplates + featuredTemplateCount,
    byFolder,
  };
}

export function computeFilterCounts(
  databases: readonly ConsoleDatabaseItem[],
  ctx: {
    currentUserId: string;
    referenceNowMs: number;
    folderById: Map<string, DatabaseFolder>;
  },
): FilterChipCounts {
  let site = 0;
  let mine = 0;
  let recent = 0;
  let unfiled = 0;

  for (const db of databases) {
    if (db.hasSite) site++;
    if (db.ownerId === ctx.currentUserId) mine++;
    if (isCreatedWithin24h(db.createdAt, ctx.referenceNowMs)) recent++;
    if (!db.folderId || !ctx.folderById.has(db.folderId)) unfiled++;
  }

  return { site, mine, recent, unfiled };
}

export function getStarredSidebarItems(databases: ConsoleDatabaseItem[]): ConsoleDatabaseItem[] {
  return databases
    .filter((db) => db.starred)
    .sort(
      (a, b) =>
        (b.starredAt ?? "").localeCompare(a.starredAt ?? "") || a.name.localeCompare(b.name),
    )
    .slice(0, 8);
}

function editTimestamp(db: ConsoleDatabaseItem): string {
  return db.updatedAt ?? db.siteUpdatedAt ?? db.createdAt;
}

/**
 * Sort databases cleanly according to the selected sort mode.
 *
 * `"opened"` (the default view) places recently opened databases first (`lastOpenedAt` desc),
 * followed immediately by never-opened databases ordered by latest activity (`updatedAt` /
 * `createdAt` desc) so the default `/` workspace is never empty on first visit.
 */
export function sortDatabases(
  databases: readonly ConsoleDatabaseItem[],
  sort: DatabaseSortKey = DEFAULT_DATABASE_SORT,
): ConsoleDatabaseItem[] {
  const list = [...databases];
  switch (sort) {
    case "opened":
      return list.sort((a, b) => {
        const aOpened = Boolean(a.lastOpenedAt);
        const bOpened = Boolean(b.lastOpenedAt);
        if (aOpened !== bOpened) return aOpened ? -1 : 1;
        if (aOpened && bOpened) {
          const cmp = (b.lastOpenedAt ?? "").localeCompare(a.lastOpenedAt ?? "");
          if (cmp !== 0) return cmp;
        }
        return (
          editTimestamp(b).localeCompare(editTimestamp(a)) ||
          b.createdAt.localeCompare(a.createdAt) ||
          a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
        );
      });
    case "edited":
      return list.sort(
        (a, b) =>
          editTimestamp(b).localeCompare(editTimestamp(a)) ||
          b.createdAt.localeCompare(a.createdAt) ||
          a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
      );
    case "newest":
      return list.sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) ||
          a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
      );
    case "name":
      return list.sort(
        (a, b) =>
          a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
          b.createdAt.localeCompare(a.createdAt),
      );
  }
}

export function filterDatabasesByChips(
  databases: readonly ConsoleDatabaseItem[],
  activeFilters: readonly DatabaseFilterKey[],
  ctx: {
    currentUserId: string;
    referenceNowMs: number;
    folderById: Map<string, DatabaseFolder>;
  },
): ConsoleDatabaseItem[] {
  if (activeFilters.length === 0) return [...databases];
  const filterSet = new Set(activeFilters);
  return databases.filter((db) => {
    if (filterSet.has("site") && !db.hasSite) return false;
    if (filterSet.has("mine") && db.ownerId !== ctx.currentUserId) return false;
    if (filterSet.has("recent") && !isCreatedWithin24h(db.createdAt, ctx.referenceNowMs)) {
      return false;
    }
    if (filterSet.has("unfiled") && db.folderId && ctx.folderById.has(db.folderId)) {
      return false;
    }
    return true;
  });
}

/**
 * Resolve the filters that actually apply to the current selection and folder state:
 * - Outside `databases` and `folder` views (`starred`, `templates`, `inbox`), no chip filters apply.
 * - Inside a folder or when no folders exist, `"unfiled"` is stripped so hidden chips never show
 *   stale badges or a stray "Clear filters" button.
 */
export function resolveEffectiveFilters(
  activeFilters: readonly DatabaseFilterKey[],
  selection: ActiveSelection,
  folderCount: number,
): DatabaseFilterKey[] {
  const isDatabasesView = selection.kind === "magic" && selection.view === "databases";
  if (!isDatabasesView && selection.kind !== "folder") {
    return [];
  }
  if (selection.kind === "folder" || folderCount === 0) {
    return activeFilters.filter((f) => f !== "unfiled");
  }
  return [...activeFilters];
}

export function selectScopeDatabases(
  databases: readonly ConsoleDatabaseItem[],
  selection: ActiveSelection,
): ConsoleDatabaseItem[] {
  if (selection.kind === "folder") {
    return databases.filter((db) => db.folderId === selection.folderId);
  }
  return [...databases];
}

export function selectViewDatabases(params: {
  databases: ConsoleDatabaseItem[];
  selection: ActiveSelection;
  currentUserId: string;
  referenceNowMs: number;
  ownTemplatesByDbId: Map<string, DatabaseTemplateInfo>;
  folderById: Map<string, DatabaseFolder>;
  sort?: DatabaseSortKey;
  activeFilters?: readonly DatabaseFilterKey[];
}): ConsoleDatabaseItem[] {
  const {
    databases,
    selection,
    currentUserId,
    referenceNowMs,
    ownTemplatesByDbId,
    folderById,
    sort = DEFAULT_DATABASE_SORT,
    activeFilters = [],
  } = params;

  if (selection.kind === "folder") {
    const folderDbs = databases.filter((db) => db.folderId === selection.folderId);
    const effectiveFilters = activeFilters.filter((f) => f !== "unfiled");
    const narrowed = filterDatabasesByChips(folderDbs, effectiveFilters, {
      currentUserId,
      referenceNowMs,
      folderById,
    });
    return sortDatabases(narrowed, sort);
  }
  switch (selection.view) {
    case "inbox":
      return [];
    case "databases": {
      const narrowed = filterDatabasesByChips(databases, activeFilters, {
        currentUserId,
        referenceNowMs,
        folderById,
      });
      return sortDatabases(narrowed, sort);
    }
    case "starred":
      return [...databases.filter((db) => db.starred)].sort(
        (a, b) =>
          (b.starredAt ?? "").localeCompare(a.starredAt ?? "") || a.name.localeCompare(b.name),
      );
    case "templates":
      return databases.filter((db) => ownTemplatesByDbId.has(db.id));
  }
}

export function filterFeaturedTemplates(
  selection: ActiveSelection,
  featuredTemplates: DatabaseTemplateInfo[],
  filter: string,
): DatabaseTemplateInfo[] {
  if (!(selection.kind === "magic" && selection.view === "templates")) return [];
  const q = filter.trim().toLowerCase();
  if (!q) return featuredTemplates;
  return featuredTemplates.filter(
    (t) =>
      t.title.toLowerCase().includes(q) ||
      t.description.toLowerCase().includes(q) ||
      templateId(t).toLowerCase().includes(q),
  );
}

export function filterDatabasesByQuery(
  databases: ConsoleDatabaseItem[],
  filter: string,
): ConsoleDatabaseItem[] {
  const q = filter.trim().toLowerCase();
  if (!q) return databases;
  return databases.filter(
    (db) =>
      db.name.toLowerCase().includes(q) ||
      db.id.toLowerCase().includes(q) ||
      Boolean(db.slug?.toLowerCase().includes(q)),
  );
}

export function countMatchingDatabases(databases: ConsoleDatabaseItem[], filter: string): number {
  const q = filter.trim().toLowerCase();
  if (!q) return databases.length;
  return databases.filter(
    (db) =>
      db.name.toLowerCase().includes(q) ||
      db.id.toLowerCase().includes(q) ||
      Boolean(db.slug?.toLowerCase().includes(q)),
  ).length;
}

export function getViewHeader(params: {
  selection: ActiveSelection;
  activeFolder: DatabaseFolder | null;
  viewDatabaseCount: number;
  scopeDatabaseCount: number;
  totalDatabaseCount: number;
  orgName: string;
  unreadInboxCount: number;
  featuredTemplateCount: number;
  sort?: DatabaseSortKey;
  activeFilters?: readonly DatabaseFilterKey[];
}): ViewHeader {
  const {
    selection,
    activeFolder,
    viewDatabaseCount,
    scopeDatabaseCount,
    totalDatabaseCount,
    orgName,
    unreadInboxCount,
    featuredTemplateCount,
    sort = DEFAULT_DATABASE_SORT,
    activeFilters = [],
  } = params;

  const sortPhrase = `sorted by ${DATABASE_SORT_LABELS[sort].toLowerCase()}`;

  if (selection.kind === "folder") {
    const name = activeFolder?.name ?? "Folder";
    const effectiveFilters = activeFilters.filter((f) => f !== "unfiled");
    if (scopeDatabaseCount === 0) {
      return {
        title: name,
        subtitle: `No databases in ${name} yet.`,
      };
    }
    const filterPart =
      effectiveFilters.length > 0
        ? ` · ${effectiveFilters.map((f) => DATABASE_FILTER_LABELS[f]).join(" + ")}`
        : "";
    const countPart =
      effectiveFilters.length > 0
        ? `${viewDatabaseCount} of ${scopeDatabaseCount}`
        : `${scopeDatabaseCount}`;
    const noun = scopeDatabaseCount === 1 && effectiveFilters.length === 0 ? "database" : "databases";
    return {
      title: name,
      subtitle: `${countPart} ${noun} in ${name}${filterPart} · ${sortPhrase}`,
    };
  }
  switch (selection.view) {
    case "inbox":
      return {
        title: "Inbox",
        subtitle:
          unreadInboxCount > 0
            ? `${unreadInboxCount} unread ${unreadInboxCount === 1 ? "update" : "updates"} across ${orgName}`
            : `Live activity and notifications for you in ${orgName}`,
      };
    case "databases": {
      if (totalDatabaseCount === 0) {
        return {
          title: "Databases",
          subtitle: `No databases in ${orgName} yet.`,
        };
      }
      const filterPart =
        activeFilters.length > 0
          ? ` · ${activeFilters.map((f) => DATABASE_FILTER_LABELS[f]).join(" + ")}`
          : "";
      const countPart =
        activeFilters.length > 0
          ? `${viewDatabaseCount} of ${totalDatabaseCount} databases`
          : `${totalDatabaseCount} ${totalDatabaseCount === 1 ? "database" : "databases"}`;
      return {
        title: "Databases",
        subtitle: `${countPart}${filterPart} · ${sortPhrase}`,
      };
    }
    case "starred":
      return {
        title: "Starred",
        subtitle:
          viewDatabaseCount === 0
            ? "Star databases you return to often for quick access from the sidebar."
            : `${viewDatabaseCount} starred ${viewDatabaseCount === 1 ? "database" : "databases"}`,
      };
    case "templates": {
      const total = viewDatabaseCount + featuredTemplateCount;
      return {
        title: "Templates",
        subtitle: `${total} reusable ${total === 1 ? "template" : "templates"} available in ${orgName}`,
      };
    }
  }
}
