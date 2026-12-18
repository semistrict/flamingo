import type {
  DatabaseFolder,
  DatabaseMeta,
  DatabaseTemplateInfo,
} from "@flamingo/protocol";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
import type { WorkspaceSearch } from "@/components/console-ux-helpers.ts";

export const HOME_MAGIC_VIEWS = [
  "inbox",
  "sites",
  "starred",
  "opened",
  "edited",
  "all",
  "mine",
  "recent",
  "templates",
  "unfiled",
] as const;
export type MagicView = (typeof HOME_MAGIC_VIEWS)[number];

export type HomeSearch = WorkspaceSearch;

export type ActiveSelection =
  | { kind: "magic"; view: MagicView }
  | { kind: "folder"; folderId: string };

export interface HomeCounts {
  inbox: number;
  sites: number;
  starred: number;
  opened: number;
  edited: number;
  editedMine: number;
  all: number;
  mine: number;
  recent: number;
  templates: number;
  unfiled: number;
  byFolder: Map<string, number>;
}

export interface ViewHeader {
  title: string;
  subtitle: string;
}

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
  const normalized =
    !siteRoute || siteRoute === "/"
      ? "/"
      : siteRoute.startsWith("/")
        ? siteRoute
        : `/${siteRoute}`;
  return `${base}${normalized}`;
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

export function buildSessionHeaders(sessionId?: string | null): Record<string, string> {
  return sessionId ? { "X-Flamingo-Session-Id": sessionId } : {};
}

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
  currentUserId: string;
  referenceNowMs: number;
  ownTemplatesByDbId: Map<string, DatabaseTemplateInfo>;
  featuredTemplateCount: number;
  folderById: Map<string, DatabaseFolder>;
  unreadInboxCount: number;
}): HomeCounts {
  const {
    databases,
    currentUserId,
    referenceNowMs,
    ownTemplatesByDbId,
    featuredTemplateCount,
    folderById,
    unreadInboxCount,
  } = params;
  const byFolder = new Map<string, number>();
  let sites = 0;
  let starred = 0;
  let opened = 0;
  let edited = 0;
  let editedMine = 0;
  let mine = 0;
  let recent = 0;
  let ownTemplates = 0;
  let unfiled = 0;

  for (const db of databases) {
    if (db.hasSite) sites++;
    if (db.starred) starred++;
    if (db.lastOpenedAt) opened++;
    if (db.updatedAt || db.siteUpdatedAt || db.createdAt) edited++;
    if (db.lastEditedByMeAt) editedMine++;
    if (db.ownerId === currentUserId) mine++;
    if (isCreatedWithin24h(db.createdAt, referenceNowMs)) recent++;
    if (ownTemplatesByDbId.has(db.id)) ownTemplates++;
    if (db.folderId && folderById.has(db.folderId)) {
      byFolder.set(db.folderId, (byFolder.get(db.folderId) ?? 0) + 1);
    } else {
      unfiled++;
    }
  }

  return {
    inbox: unreadInboxCount,
    sites,
    starred,
    opened,
    edited,
    editedMine,
    all: databases.length,
    mine,
    recent,
    templates: ownTemplates + featuredTemplateCount,
    unfiled,
    byFolder,
  };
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

export function selectViewDatabases(params: {
  databases: ConsoleDatabaseItem[];
  selection: ActiveSelection;
  currentUserId: string;
  referenceNowMs: number;
  ownTemplatesByDbId: Map<string, DatabaseTemplateInfo>;
  folderById: Map<string, DatabaseFolder>;
  editedScope: "all" | "mine";
}): ConsoleDatabaseItem[] {
  const {
    databases,
    selection,
    currentUserId,
    referenceNowMs,
    ownTemplatesByDbId,
    folderById,
    editedScope,
  } = params;

  if (selection.kind === "folder") {
    return databases.filter((db) => db.folderId === selection.folderId);
  }
  switch (selection.view) {
    case "inbox":
      return [];
    case "sites":
      return databases.filter((db) => db.hasSite);
    case "starred":
      return [...databases.filter((db) => db.starred)].sort(
        (a, b) =>
          (b.starredAt ?? "").localeCompare(a.starredAt ?? "") || a.name.localeCompare(b.name),
      );
    case "opened":
      return [...databases.filter((db) => Boolean(db.lastOpenedAt))].sort((a, b) =>
        (b.lastOpenedAt ?? "").localeCompare(a.lastOpenedAt ?? ""),
      );
    case "edited": {
      const list =
        editedScope === "mine"
          ? databases.filter((db) => Boolean(db.lastEditedByMeAt))
          : [...databases];
      return list.sort((a, b) => {
        const aTs =
          editedScope === "mine"
            ? (a.lastEditedByMeAt ?? "")
            : (a.updatedAt ?? a.siteUpdatedAt ?? a.createdAt);
        const bTs =
          editedScope === "mine"
            ? (b.lastEditedByMeAt ?? "")
            : (b.updatedAt ?? b.siteUpdatedAt ?? b.createdAt);
        return bTs.localeCompare(aTs);
      });
    }
    case "all":
      return databases;
    case "mine":
      return databases.filter((db) => db.ownerId === currentUserId);
    case "recent":
      return databases.filter((db) => isCreatedWithin24h(db.createdAt, referenceNowMs));
    case "templates":
      return databases.filter((db) => ownTemplatesByDbId.has(db.id));
    case "unfiled":
      return databases.filter((db) => !db.folderId || !folderById.has(db.folderId));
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
  totalDatabaseCount: number;
  orgName: string;
  unreadInboxCount: number;
  editedScope: "all" | "mine";
  featuredTemplateCount: number;
}): ViewHeader {
  const {
    selection,
    activeFolder,
    viewDatabaseCount,
    totalDatabaseCount,
    orgName,
    unreadInboxCount,
    editedScope,
    featuredTemplateCount,
  } = params;

  if (selection.kind === "folder") {
    const name = activeFolder?.name ?? "Folder";
    return {
      title: name,
      subtitle:
        viewDatabaseCount === 0
          ? `No databases in ${name} yet.`
          : `${viewDatabaseCount} ${viewDatabaseCount === 1 ? "database" : "databases"} in ${name}`,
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
    case "sites":
      return {
        title: "Sites",
        subtitle:
          viewDatabaseCount === 0
            ? "No databases with a hosted site yet."
            : `${viewDatabaseCount} ${viewDatabaseCount === 1 ? "database" : "databases"} with a hosted site in ${orgName}`,
      };
    case "starred":
      return {
        title: "Starred",
        subtitle:
          viewDatabaseCount === 0
            ? "Star databases you return to often for quick access from the sidebar."
            : `${viewDatabaseCount} starred ${viewDatabaseCount === 1 ? "database" : "databases"}`,
      };
    case "opened":
      return {
        title: "Recently opened",
        subtitle:
          viewDatabaseCount === 0
            ? "Databases and hosted sites you open will appear here in order."
            : `${viewDatabaseCount} ${viewDatabaseCount === 1 ? "database" : "databases"} opened by you`,
      };
    case "edited":
      return {
        title: "Recently edited",
        subtitle:
          editedScope === "mine"
            ? viewDatabaseCount === 0
              ? "Databases you edit will appear here."
              : `${viewDatabaseCount} ${viewDatabaseCount === 1 ? "database" : "databases"} edited by you, newest first`
            : viewDatabaseCount === 0
              ? "No databases in this organization yet."
              : `${viewDatabaseCount} ${viewDatabaseCount === 1 ? "database" : "databases"} sorted by latest edit`,
      };
    case "all":
      return {
        title: "Databases",
        subtitle:
          totalDatabaseCount === 0
            ? `No databases in ${orgName} yet.`
            : `${totalDatabaseCount} ${totalDatabaseCount === 1 ? "database" : "databases"} in ${orgName}`,
      };
    case "mine":
      return {
        title: "Created by me",
        subtitle:
          viewDatabaseCount === 0
            ? "You haven't created any databases in this organization yet."
            : `${viewDatabaseCount} ${viewDatabaseCount === 1 ? "database" : "databases"} created by you`,
      };
    case "recent":
      return {
        title: "New in last 24 hours",
        subtitle:
          viewDatabaseCount === 0
            ? "No databases created in the last 24 hours."
            : `${viewDatabaseCount} ${viewDatabaseCount === 1 ? "database" : "databases"} created in the last 24 hours`,
      };
    case "templates": {
      const total = viewDatabaseCount + featuredTemplateCount;
      return {
        title: "Templates",
        subtitle: `${total} reusable ${total === 1 ? "template" : "templates"} available in ${orgName}`,
      };
    }
    case "unfiled":
      return {
        title: "Unfiled",
        subtitle:
          viewDatabaseCount === 0
            ? "Every database is organized into a folder."
            : `${viewDatabaseCount} ${viewDatabaseCount === 1 ? "database" : "databases"} not in any folder`,
      };
  }
}
