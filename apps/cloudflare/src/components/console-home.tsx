import { useCallback, useEffect, useMemo, useState, type DragEvent, type FormEvent } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowRight,
  Bot,
  Clock,
  Copy,
  CopyPlus,
  Database,
  ExternalLink,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  History,
  Inbox,
  LayoutTemplate,
  Loader2,
  Pencil,
  PenLine,
  Plus,
  ScrollText,
  Search,
  Sparkles,
  Star,
  Trash2,
  User,
} from "lucide-react";
import {
  defaultCloneName,
  type ClonedDatabase,
  type DatabaseFolder,
  type DatabaseMeta,
  type DatabaseTemplateInfo,
  type InboxWatchResponse,
} from "@flamingo/protocol";
import type { ConsoleDatabaseItem, ConsoleOverview } from "@/server/console-fns.ts";
import type { FlamingoImpersonation } from "@/bouncer.ts";
import { formatActorLabel, formatRelativeTime } from "@/lib/relative-time.ts";
import { ConsoleHeader } from "@/components/console-header";
import { CopyableId } from "@/components/copyable-id";
import { InboxView } from "@/components/inbox-view";
import { SitePreviewThumbnail } from "@/components/site-preview-thumbnail";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toastManager } from "@/components/ui/toast";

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

export interface HomeSearch {
  view?: MagicView;
  folder?: string;
  q?: string;
}

interface ConsoleHomeProps {
  initialOverview: ConsoleOverview;
  currentUserId: string;
  sessionId?: string | null;
  impersonating?: FlamingoImpersonation | null;
  search?: HomeSearch;
}

type ActiveSelection = { kind: "magic"; view: MagicView } | { kind: "folder"; folderId: string };

const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

function templateId(t: DatabaseTemplateInfo): string {
  return `${t.orgId}/${t.databaseId}`;
}

function sortFolders(list: DatabaseFolder[]): DatabaseFolder[] {
  return [...list].sort(
    (a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
      a.createdAt.localeCompare(b.createdAt),
  );
}

function isCreatedWithin24h(createdAt: string, referenceNowMs: number): boolean {
  const ts = Date.parse(createdAt);
  if (Number.isNaN(ts)) return false;
  return referenceNowMs - ts <= RECENT_WINDOW_MS;
}

function databaseSitePath(orgId: string, databaseId: string, siteRoute?: string | null): string {
  const base = `/sites/${encodeURIComponent(orgId)}/${encodeURIComponent(databaseId)}`;
  const normalized =
    !siteRoute || siteRoute === "/"
      ? "/"
      : siteRoute.startsWith("/")
        ? siteRoute
        : `/${siteRoute}`;
  return `${base}${normalized}`;
}

function formatApiError(data: unknown, status: number): string {
  if (data && typeof data === "object" && "error" in data) {
    const err = (data as { error?: { message?: string; hint?: string } }).error;
    if (err?.message) {
      return err.hint ? `${err.message} (${err.hint})` : err.message;
    }
  }
  return `Request failed (HTTP ${status})`;
}

/** A database the API just created (`DatabaseMeta`) as a console list item. */
function toConsoleItem(meta: DatabaseMeta): ConsoleDatabaseItem {
  return {
    id: meta.id,
    name: meta.name,
    ownerId: meta.ownerId,
    folderId: meta.folderId ?? null,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt ?? meta.siteUpdatedAt ?? meta.createdAt,
    lastEditedBy: meta.lastEditedBy ?? null,
    lastEditSummary: meta.lastEditSummary ?? null,
    hasSite: Boolean(meta.hasSite),
    siteRoute: meta.siteRoute ?? null,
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

export function ConsoleHome({
  initialOverview,
  currentUserId,
  sessionId,
  impersonating,
  search = {},
}: ConsoleHomeProps) {
  const sessionHeaders: Record<string, string> = sessionId
    ? { "X-Flamingo-Session-Id": sessionId }
    : {};
  const navigate = useNavigate();
  const [databases, setDatabases] = useState<ConsoleDatabaseItem[]>(initialOverview.databases);
  const [folders, setFolders] = useState<DatabaseFolder[]>(() => sortFolders(initialOverview.folders));
  const [referenceNowMs, setReferenceNowMs] = useState(initialOverview.loadedAt);
  const [newDbIds, setNewDbIds] = useState<Set<string>>(() => new Set());
  const [movingDbIds, setMovingDbIds] = useState<Set<string>>(() => new Set());
  const [starringDbIds, setStarringDbIds] = useState<Set<string>>(() => new Set());
  const [unreadInboxCount, setUnreadInboxCount] = useState(initialOverview.unreadInboxCount);
  const [inboxLiveConnected, setInboxLiveConnected] = useState(false);
  const [inboxLiveVersion, setInboxLiveVersion] = useState(0);
  const [editedScope, setEditedScope] = useState<"all" | "mine">("all");
  const [filter, setFilter] = useState(search.q ?? "");

  useEffect(() => {
    setFilter(search.q ?? "");
  }, [search.q]);

  // Background live watcher for the current user's inbox stream.
  useEffect(() => {
    const controller = new AbortController();
    const waitRetry = () =>
      new Promise<void>((resolve) => {
        if (controller.signal.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 5_000);
        controller.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });

    setInboxLiveConnected(false);
    void (async () => {
      let afterSeq = initialOverview.inboxLastSeq;
      let connected = false;
      while (!controller.signal.aborted) {
        try {
          const timeoutMs = connected ? 25000 : 0;
          const res = await fetch(
            `/api/console/inbox/watch?afterSeq=${afterSeq}&timeoutMs=${timeoutMs}`,
            { signal: controller.signal, headers: { Accept: "application/json" } },
          );
          if (!res.ok) {
            connected = false;
            setInboxLiveConnected(false);
            await waitRetry();
            continue;
          }
          const data = (await res.json()) as InboxWatchResponse;
          if (controller.signal.aborted) return;
          if (!connected) {
            connected = true;
            setInboxLiveConnected(true);
          }
          afterSeq = data.lastSeq;
          setUnreadInboxCount(data.unreadCount);
          if (data.events.length > 0) {
            setReferenceNowMs(Date.now());
            setInboxLiveVersion((v) => v + 1);
          }
        } catch {
          if (controller.signal.aborted) return;
          connected = false;
          setInboxLiveConnected(false);
          await waitRetry();
        }
      }
    })();
    return () => controller.abort();
  }, [initialOverview.inboxLastSeq]);

  // Drag-and-drop state for moving databases onto folders / Unfiled
  const [draggedDbId, setDraggedDbId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  // Create Database modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [dbName, setDbName] = useState("");
  const [dbTemplate, setDbTemplate] = useState("");
  const [dbFolderId, setDbFolderId] = useState("");
  const [creatingDb, setCreatingDb] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Create / Rename Folder modal state
  const [folderDialogMode, setFolderDialogMode] = useState<"create" | "rename" | null>(null);
  const [editingFolder, setEditingFolder] = useState<DatabaseFolder | null>(null);
  const [folderNameInput, setFolderNameInput] = useState("");
  const [savingFolder, setSavingFolder] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);

  // Delete Folder confirmation state
  const [deletingFolder, setDeletingFolder] = useState<DatabaseFolder | null>(null);
  const [confirmingDeleteFolder, setConfirmingDeleteFolder] = useState(false);

  // Rename Database modal state
  const [renamingDb, setRenamingDb] = useState<ConsoleDatabaseItem | null>(null);
  const [renameDbInput, setRenameDbInput] = useState("");
  const [savingDbRename, setSavingDbRename] = useState(false);
  const [renameDbError, setRenameDbError] = useState<string | null>(null);

  // Clone Database modal state
  const [cloningDb, setCloningDb] = useState<ConsoleDatabaseItem | null>(null);
  const [cloneDbInput, setCloneDbInput] = useState("");
  const [savingDbClone, setSavingDbClone] = useState(false);
  const [cloneDbError, setCloneDbError] = useState<string | null>(null);

  const templates = initialOverview.templates;
  const ownTemplatesByDbId = useMemo(
    () =>
      new Map(
        templates
          .filter((t) => t.orgId === initialOverview.orgId)
          .map((t) => [t.databaseId, t]),
      ),
    [templates, initialOverview.orgId],
  );
  const featuredTemplates = useMemo(
    () => templates.filter((t) => t.orgId !== initialOverview.orgId),
    [templates, initialOverview.orgId],
  );
  const selectedTemplate = templates.find((t) => templateId(t) === dbTemplate) ?? null;

  const folderById = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);

  const selection: ActiveSelection = useMemo(() => {
    if (search.folder && folderById.has(search.folder)) {
      return { kind: "folder", folderId: search.folder };
    }
    return { kind: "magic", view: search.view ?? "sites" };
  }, [search.folder, search.view, folderById]);

  function buildSelectionSearch(next: ActiveSelection, nextFilter = filter): HomeSearch {
    const out: HomeSearch = {};
    if (next.kind === "folder") {
      out.folder = next.folderId;
    } else if (next.view !== "sites") {
      out.view = next.view;
    }
    if (nextFilter.trim()) {
      out.q = nextFilter;
    }
    return out;
  }

  function setSelection(next: ActiveSelection, opts?: { replace?: boolean }) {
    void navigate({
      to: "/",
      search: buildSelectionSearch(next),
      replace: opts?.replace ?? false,
    });
  }

  function handleFilterChange(nextFilter: string) {
    setFilter(nextFilter);
    void navigate({
      to: "/",
      search: buildSelectionSearch(selection, nextFilter),
      replace: true,
    });
  }

  const counts = useMemo(() => {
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
      templates: ownTemplates + featuredTemplates.length,
      unfiled,
      byFolder,
    };
  }, [
    databases,
    currentUserId,
    referenceNowMs,
    ownTemplatesByDbId,
    featuredTemplates.length,
    folderById,
    unreadInboxCount,
  ]);

  const starredSidebarItems = useMemo(
    () =>
      databases
        .filter((db) => db.starred)
        .sort((a, b) => (b.starredAt ?? "").localeCompare(a.starredAt ?? "") || a.name.localeCompare(b.name))
        .slice(0, 8),
    [databases],
  );

  const activeFolder =
    selection.kind === "folder" ? (folderById.get(selection.folderId) ?? null) : null;

  const viewDatabases = useMemo(() => {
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
            (b.starredAt ?? "").localeCompare(a.starredAt ?? "") ||
            a.name.localeCompare(b.name),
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
  }, [databases, selection, currentUserId, referenceNowMs, ownTemplatesByDbId, folderById, editedScope]);

  const filteredFeaturedTemplates = useMemo(() => {
    if (!(selection.kind === "magic" && selection.view === "templates")) return [];
    const q = filter.trim().toLowerCase();
    if (!q) return featuredTemplates;
    return featuredTemplates.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        templateId(t).toLowerCase().includes(q),
    );
  }, [selection, featuredTemplates, filter]);

  const filteredDatabases = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return viewDatabases;
    return viewDatabases.filter(
      (db) => db.name.toLowerCase().includes(q) || db.id.toLowerCase().includes(q),
    );
  }, [viewDatabases, filter]);

  const totalMatchesAcrossAll = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return databases.length;
    return databases.filter(
      (db) => db.name.toLowerCase().includes(q) || db.id.toLowerCase().includes(q),
    ).length;
  }, [databases, filter]);

  const magicItems = useMemo(() => {
    const items: Array<{
      view: MagicView;
      label: string;
      shortLabel: string;
      count: number;
      icon: typeof Database;
    }> = [
      { view: "sites", label: "Sites", shortLabel: "Sites", count: counts.sites, icon: Globe },
      { view: "starred", label: "Starred", shortLabel: "Starred", count: counts.starred, icon: Star },
      { view: "opened", label: "Recently opened", shortLabel: "Opened", count: counts.opened, icon: History },
      { view: "edited", label: "Recently edited", shortLabel: "Edited", count: counts.edited, icon: PenLine },
      { view: "all", label: "All databases", shortLabel: "All", count: counts.all, icon: Database },
      { view: "mine", label: "Created by me", shortLabel: "Mine", count: counts.mine, icon: User },
      { view: "recent", label: "New (24h)", shortLabel: "24h", count: counts.recent, icon: Clock },
    ];
    if (counts.templates > 0 || (selection.kind === "magic" && selection.view === "templates")) {
      items.push({
        view: "templates",
        label: "Templates",
        shortLabel: "Templates",
        count: counts.templates,
        icon: LayoutTemplate,
      });
    }
    if (folders.length > 0 || (selection.kind === "magic" && selection.view === "unfiled")) {
      items.push({
        view: "unfiled",
        label: "Unfiled",
        shortLabel: "Unfiled",
        count: counts.unfiled,
        icon: Folder,
      });
    }
    return items;
  }, [counts, folders.length, selection]);

  const viewHeader = useMemo(() => {
    if (selection.kind === "folder") {
      const name = activeFolder?.name ?? "Folder";
      return {
        title: name,
        subtitle:
          viewDatabases.length === 0
            ? `No databases in ${name} yet.`
            : `${viewDatabases.length} ${viewDatabases.length === 1 ? "database" : "databases"} in ${name}`,
      };
    }
    switch (selection.view) {
      case "inbox":
        return {
          title: "Inbox",
          subtitle:
            unreadInboxCount > 0
              ? `${unreadInboxCount} unread ${unreadInboxCount === 1 ? "update" : "updates"} across ${initialOverview.name}`
              : `Live activity and notifications for you in ${initialOverview.name}`,
        };
      case "sites":
        return {
          title: "Sites",
          subtitle:
            viewDatabases.length === 0
              ? "No databases with a hosted site yet."
              : `${viewDatabases.length} ${viewDatabases.length === 1 ? "database" : "databases"} with a hosted site in ${initialOverview.name}`,
        };
      case "starred":
        return {
          title: "Starred",
          subtitle:
            viewDatabases.length === 0
              ? "Star databases you return to often for quick access from the sidebar."
              : `${viewDatabases.length} starred ${viewDatabases.length === 1 ? "database" : "databases"}`,
        };
      case "opened":
        return {
          title: "Recently opened",
          subtitle:
            viewDatabases.length === 0
              ? "Databases and hosted sites you open will appear here in order."
              : `${viewDatabases.length} ${viewDatabases.length === 1 ? "database" : "databases"} opened by you`,
        };
      case "edited":
        return {
          title: "Recently edited",
          subtitle:
            editedScope === "mine"
              ? viewDatabases.length === 0
                ? "Databases you edit will appear here."
                : `${viewDatabases.length} ${viewDatabases.length === 1 ? "database" : "databases"} edited by you, newest first`
              : viewDatabases.length === 0
                ? "No databases in this organization yet."
                : `${viewDatabases.length} ${viewDatabases.length === 1 ? "database" : "databases"} sorted by latest edit`,
        };
      case "all":
        return {
          title: "Databases",
          subtitle:
            databases.length === 0
              ? `No databases in ${initialOverview.name} yet.`
              : `${databases.length} ${databases.length === 1 ? "database" : "databases"} in ${initialOverview.name}`,
        };
      case "mine":
        return {
          title: "Created by me",
          subtitle:
            viewDatabases.length === 0
              ? "You haven't created any databases in this organization yet."
              : `${viewDatabases.length} ${viewDatabases.length === 1 ? "database" : "databases"} created by you`,
        };
      case "recent":
        return {
          title: "New in last 24 hours",
          subtitle:
            viewDatabases.length === 0
              ? "No databases created in the last 24 hours."
              : `${viewDatabases.length} ${viewDatabases.length === 1 ? "database" : "databases"} created in the last 24 hours`,
        };
      case "templates": {
        const total = viewDatabases.length + featuredTemplates.length;
        return {
          title: "Templates",
          subtitle: `${total} reusable ${total === 1 ? "template" : "templates"} available in ${initialOverview.name}`,
        };
      }
      case "unfiled":
        return {
          title: "Unfiled",
          subtitle:
            viewDatabases.length === 0
              ? "Every database is organized into a folder."
              : `${viewDatabases.length} ${viewDatabases.length === 1 ? "database" : "databases"} not in any folder`,
        };
    }
  }, [
    selection,
    activeFolder,
    viewDatabases.length,
    databases.length,
    initialOverview.name,
    unreadInboxCount,
    editedScope,
    featuredTemplates.length,
  ]);

  function openCreateModal(presetTemplate = "") {
    setDbName("");
    setDbTemplate(presetTemplate);
    setDbFolderId(selection.kind === "folder" && activeFolder ? activeFolder.id : "");
    setCreateError(null);
    setCreateOpen(true);
  }

  function openCreateFolderModal() {
    setEditingFolder(null);
    setFolderNameInput("");
    setFolderError(null);
    setFolderDialogMode("create");
  }

  function openRenameFolderModal(folder: DatabaseFolder) {
    setEditingFolder(folder);
    setFolderNameInput(folder.name);
    setFolderError(null);
    setFolderDialogMode("rename");
  }

  function openRenameDbModal(db: ConsoleDatabaseItem) {
    setRenamingDb(db);
    setRenameDbInput(db.name);
    setRenameDbError(null);
  }

  async function handleSaveDbRename(e: FormEvent) {
    e.preventDefault();
    const trimmed = renameDbInput.trim();
    if (!renamingDb || !trimmed || savingDbRename) return;
    if (trimmed === renamingDb.name) {
      setRenamingDb(null);
      return;
    }

    setSavingDbRename(true);
    setRenameDbError(null);
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(renamingDb.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...sessionHeaders },
        body: JSON.stringify({ name: trimmed }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setRenameDbError(formatApiError(data, res.status));
        return;
      }
      const updated = data as { id: string; name: string };
      setDatabases((prev) =>
        prev.map((d) => (d.id === updated.id ? { ...d, name: updated.name } : d)),
      );
      setRenamingDb(null);
      toastManager.add({ title: `Renamed database to "${updated.name}"`, type: "success" });
    } catch (err) {
      setRenameDbError(err instanceof Error ? err.message : "Network error");
    } finally {
      setSavingDbRename(false);
    }
  }

  function openCloneDbModal(db: ConsoleDatabaseItem) {
    setCloningDb(db);
    setCloneDbInput(defaultCloneName(db.name));
    setCloneDbError(null);
  }

  async function handleCloneDatabase(e: FormEvent) {
    e.preventDefault();
    const trimmed = cloneDbInput.trim();
    if (!cloningDb || !trimmed || savingDbClone) return;

    setSavingDbClone(true);
    setCloneDbError(null);
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(cloningDb.id)}/clone`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...sessionHeaders },
        body: JSON.stringify({ name: trimmed }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setCloneDbError(formatApiError(data, res.status));
        return;
      }
      const { database, copied } = data as ClonedDatabase;
      setReferenceNowMs(Date.now());
      setDatabases((prev) => [toConsoleItem(database), ...prev]);
      setNewDbIds((prev) => new Set(prev).add(database.id));
      setCloningDb(null);
      toastManager.add({
        title: `Cloned "${cloningDb.name}" into "${database.name}"`,
        description: copied
          ? [
              `${copied.records} ${copied.records === 1 ? "document" : "documents"}, ${copied.assets} ${copied.assets === 1 ? "file" : "files"}`,
              copied.clearedIdentities > 0
                ? `${copied.clearedIdentities} signed $identity ${copied.clearedIdentities === 1 ? "value" : "values"} left out`
                : null,
            ]
              .filter(Boolean)
              .join(" · ")
          : database.id,
        type: "success",
      });
    } catch (err) {
      setCloneDbError(err instanceof Error ? err.message : "Network error");
    } finally {
      setSavingDbClone(false);
    }
  }

  async function handleCreateDatabase(e: FormEvent) {
    e.preventDefault();
    const template = templates.find((t) => templateId(t) === dbTemplate) ?? null;
    const trimmed = dbName.trim() || template?.title || "";
    if (!trimmed || creatingDb) return;

    setCreatingDb(true);
    setCreateError(null);
    try {
      const res = await fetch("/api/console/databases", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...sessionHeaders },
        body: JSON.stringify({
          name: trimmed,
          ...(template ? { template: templateId(template) } : {}),
          ...(dbFolderId ? { folderId: dbFolderId } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = formatApiError(data, res.status);
        setCreateError(msg);
        toastManager.add({ title: "Database creation failed", description: msg, type: "error" });
        return;
      }
      const created = data as DatabaseMeta;
      setReferenceNowMs(Date.now());
      setDatabases((prev) => [toConsoleItem(created), ...prev]);
      setNewDbIds((prev) => new Set(prev).add(created.id));
      if (selection.kind === "magic") {
        if (selection.view === "templates") {
          setSelection({ kind: "magic", view: created.hasSite ? "sites" : "all" });
        } else if (!created.hasSite && selection.view === "sites") {
          setSelection({ kind: "magic", view: "all" });
        }
      }
      setCreateOpen(false);
      toastManager.add({
        title: `Created "${created.name}"`,
        description: created.id,
        type: "success",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error";
      setCreateError(msg);
      toastManager.add({ title: "Network error", description: msg, type: "error" });
    } finally {
      setCreatingDb(false);
    }
  }

  async function handleSaveFolder(e: FormEvent) {
    e.preventDefault();
    const trimmed = folderNameInput.trim();
    if (!trimmed || savingFolder || !folderDialogMode) return;

    setSavingFolder(true);
    setFolderError(null);
    try {
      const isRename = folderDialogMode === "rename" && editingFolder;
      const url = isRename
        ? `/api/console/folders/${encodeURIComponent(editingFolder.id)}`
        : "/api/console/folders";
      const res = await fetch(url, {
        method: isRename ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: trimmed }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = formatApiError(data, res.status);
        setFolderError(msg);
        return;
      }
      const saved = data as DatabaseFolder;
      setFolders((prev) =>
        sortFolders(isRename ? prev.map((f) => (f.id === saved.id ? saved : f)) : [...prev, saved]),
      );
      setFolderDialogMode(null);
      setEditingFolder(null);
      toastManager.add({
        title: isRename ? `Renamed folder to "${saved.name}"` : `Created folder "${saved.name}"`,
        type: "success",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error";
      setFolderError(msg);
    } finally {
      setSavingFolder(false);
    }
  }

  async function handleConfirmDeleteFolder() {
    if (!deletingFolder || confirmingDeleteFolder) return;
    const target = deletingFolder;
    setConfirmingDeleteFolder(true);
    try {
      const res = await fetch(`/api/console/folders/${encodeURIComponent(target.id)}`, {
        method: "DELETE",
        headers: sessionHeaders,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toastManager.add({
          title: "Could not delete folder",
          description: formatApiError(data, res.status),
          type: "error",
        });
        return;
      }
      setFolders((prev) => prev.filter((f) => f.id !== target.id));
      setDatabases((prev) =>
        prev.map((db) => (db.folderId === target.id ? { ...db, folderId: null } : db)),
      );
      if (selection.kind === "folder" && selection.folderId === target.id) {
        setSelection({ kind: "magic", view: "all" });
      }
      setDeletingFolder(null);
      toastManager.add({
        title: `Deleted folder "${target.name}"`,
        description: "Databases inside were moved to Unfiled.",
        type: "success",
      });
    } catch (err) {
      toastManager.add({
        title: "Network error",
        description: err instanceof Error ? err.message : "Network error",
        type: "error",
      });
    } finally {
      setConfirmingDeleteFolder(false);
    }
  }

  async function handleMoveDatabase(db: ConsoleDatabaseItem, nextFolderId: string | null) {
    const normalized = nextFolderId || null;
    if ((db.folderId ?? null) === normalized || movingDbIds.has(db.id)) return;

    const previousFolderId = db.folderId;
    setMovingDbIds((prev) => new Set(prev).add(db.id));
    setDatabases((prev) =>
      prev.map((item) => (item.id === db.id ? { ...item, folderId: normalized } : item)),
    );

    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(db.id)}/folder`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...sessionHeaders },
        body: JSON.stringify({ folderId: normalized }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setDatabases((prev) =>
          prev.map((item) => (item.id === db.id ? { ...item, folderId: previousFolderId } : item)),
        );
        toastManager.add({
          title: "Could not move database",
          description: formatApiError(data, res.status),
          type: "error",
        });
        return;
      }
      const destName = normalized ? (folderById.get(normalized)?.name ?? "folder") : "Unfiled";
      toastManager.add({
        title: `Moved "${db.name}" to ${destName}`,
        type: "success",
      });
    } catch (err) {
      setDatabases((prev) =>
        prev.map((item) => (item.id === db.id ? { ...item, folderId: previousFolderId } : item)),
      );
      toastManager.add({
        title: "Network error",
        description: err instanceof Error ? err.message : "Network error",
        type: "error",
      });
    } finally {
      setMovingDbIds((prev) => {
        const next = new Set(prev);
        next.delete(db.id);
        return next;
      });
    }
  }

  async function handleToggleStar(db: ConsoleDatabaseItem) {
    if (starringDbIds.has(db.id)) return;
    const nextStarred = !db.starred;
    const nowIso = new Date().toISOString();
    const prevStarred = db.starred;
    const prevStarredAt = db.starredAt;

    setStarringDbIds((prev) => new Set(prev).add(db.id));
    setDatabases((prev) =>
      prev.map((item) =>
        item.id === db.id
          ? { ...item, starred: nextStarred, starredAt: nextStarred ? nowIso : null }
          : item,
      ),
    );
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(db.id)}/star`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...sessionHeaders },
        body: JSON.stringify({ starred: nextStarred }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setDatabases((prev) =>
          prev.map((item) =>
            item.id === db.id
              ? { ...item, starred: prevStarred, starredAt: prevStarredAt }
              : item,
          ),
        );
        toastManager.add({
          title: "Could not update star",
          description: formatApiError(data, res.status),
          type: "error",
        });
      }
    } catch (err) {
      setDatabases((prev) =>
        prev.map((item) =>
          item.id === db.id
            ? { ...item, starred: prevStarred, starredAt: prevStarredAt }
            : item,
        ),
      );
      toastManager.add({
        title: "Network error",
        description: err instanceof Error ? err.message : "Network error",
        type: "error",
      });
    } finally {
      setStarringDbIds((prev) => {
        const next = new Set(prev);
        next.delete(db.id);
        return next;
      });
    }
  }

  const handleToggleMute = useCallback(
    async (databaseId: string, muted: boolean) => {
      const target = databases.find((item) => item.id === databaseId);
      const prevMuted = target?.muted ?? false;
      setDatabases((prev) =>
        prev.map((item) => (item.id === databaseId ? { ...item, muted } : item)),
      );
      try {
        const res = await fetch(`/api/console/databases/${encodeURIComponent(databaseId)}/mute`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...sessionHeaders },
          body: JSON.stringify({ muted }),
        });
        if (!res.ok) {
          setDatabases((prev) =>
            prev.map((item) => (item.id === databaseId ? { ...item, muted: prevMuted } : item)),
          );
          toastManager.add({ title: "Could not update mute setting", type: "error" });
          return;
        }
        toastManager.add({
          title: muted
            ? `Muted inbox alerts for "${target?.name ?? databaseId}"`
            : `Unmuted inbox alerts for "${target?.name ?? databaseId}"`,
          type: "success",
        });
      } catch {
        setDatabases((prev) =>
          prev.map((item) => (item.id === databaseId ? { ...item, muted: prevMuted } : item)),
        );
      }
    },
    [databases, sessionId],
  );

  function handleRecordSiteOpen(db: ConsoleDatabaseItem) {
    const nowIso = new Date().toISOString();
    setReferenceNowMs(Date.now());
    setDatabases((prev) =>
      prev.map((item) =>
        item.id === db.id
          ? {
              ...item,
              lastOpenedAt: nowIso,
              lastOpenedSurface: "site",
              openCount: item.openCount + 1,
            }
          : item,
      ),
    );
    void fetch(`/api/console/databases/${encodeURIComponent(db.id)}/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...sessionHeaders },
      body: JSON.stringify({ surface: "site" }),
      keepalive: true,
    }).catch(() => {});
  }

  function handleCardDragStart(e: DragEvent, dbId: string) {
    e.dataTransfer.setData("text/plain", dbId);
    e.dataTransfer.effectAllowed = "move";
    setDraggedDbId(dbId);
  }

  function handleCardDragEnd() {
    setDraggedDbId(null);
    setDropTarget(null);
  }

  function handleTargetDragOver(e: DragEvent, targetKey: string) {
    if (!draggedDbId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (dropTarget !== targetKey) setDropTarget(targetKey);
  }

  function handleTargetDrop(e: DragEvent, targetFolderId: string | null) {
    e.preventDefault();
    const dbId = draggedDbId ?? e.dataTransfer.getData("text/plain");
    setDraggedDbId(null);
    setDropTarget(null);
    if (!dbId) return;
    const db = databases.find((item) => item.id === dbId);
    if (db) {
      void handleMoveDatabase(db, targetFolderId);
    }
  }

  const isSelectedMagic = (view: MagicView) => selection.kind === "magic" && selection.view === view;
  const isSelectedFolder = (folderId: string) =>
    selection.kind === "folder" && selection.folderId === folderId;

  return (
    <div className="flex min-h-screen flex-col">
      {(creatingDb || savingFolder || confirmingDeleteFolder || savingDbRename) && (
        <div className="animate-flamingo-progress fixed inset-x-0 top-0 z-50 h-0.5" />
      )}

      <ConsoleHeader
        orgName={initialOverview.name}
        active={isSelectedMagic("inbox") ? "inbox" : "databases"}
        unreadInboxCount={unreadInboxCount}
        impersonating={impersonating}
      />

      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col px-4 pt-6 pb-16 sm:px-5 sm:pt-8">
        {/* Mobile views & folders bar */}
        <div className="mb-5 flex items-center gap-1.5 overflow-x-auto pb-1 md:hidden">
          <Link
            to="/"
            search={buildSelectionSearch({ kind: "magic", view: "inbox" })}
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
              isSelectedMagic("inbox")
                ? "border-primary/50 bg-primary/15 text-foreground"
                : "border-border/70 bg-card/60 text-muted-foreground hover:text-foreground"
            }`}
          >
            <Inbox className="size-3.5" />
            <span>Inbox</span>
            {unreadInboxCount > 0 && (
              <span className="rounded-full bg-primary px-1.5 py-0.5 font-mono text-[10px] leading-none font-semibold text-primary-foreground">
                {unreadInboxCount}
              </span>
            )}
          </Link>
          {magicItems.map((item) => {
            const Icon = item.icon;
            const active = isSelectedMagic(item.view);
            return (
              <Link
                key={item.view}
                to="/"
                search={buildSelectionSearch({ kind: "magic", view: item.view })}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  active
                    ? "border-primary/50 bg-primary/15 text-foreground"
                    : "border-border/70 bg-card/60 text-muted-foreground hover:text-foreground"
                }`}
              >
                <Icon className="size-3.5" />
                <span>{item.shortLabel}</span>
                <span className="font-mono text-[11px] opacity-75">{item.count}</span>
              </Link>
            );
          })}
          {folders.map((folder) => {
            const active = isSelectedFolder(folder.id);
            const count = counts.byFolder.get(folder.id) ?? 0;
            return (
              <Link
                key={folder.id}
                to="/"
                search={buildSelectionSearch({ kind: "folder", folderId: folder.id })}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  active
                    ? "border-primary/50 bg-primary/15 text-foreground"
                    : "border-border/70 bg-card/60 text-muted-foreground hover:text-foreground"
                }`}
              >
                {active ? <FolderOpen className="size-3.5" /> : <Folder className="size-3.5" />}
                <span className="max-w-[120px] truncate">{folder.name}</span>
                <span className="font-mono text-[11px] opacity-75">{count}</span>
              </Link>
            );
          })}
          <button
            type="button"
            onClick={openCreateFolderModal}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-dashed border-border px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
          >
            <FolderPlus className="size-3.5" />
            <span>Folder</span>
          </button>
        </div>

        <div className="grid flex-1 gap-8 md:grid-cols-[224px_minmax(0,1fr)]">
          {/* Desktop Sidebar */}
          <aside className="hidden md:block">
            <nav aria-label="Database organization" className="sticky top-20 space-y-6">
              {/* Inbox */}
              <div className="space-y-1">
                <Link
                  to="/"
                  search={buildSelectionSearch({ kind: "magic", view: "inbox" })}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-sm transition-colors ${
                    isSelectedMagic("inbox")
                      ? "bg-accent font-medium text-foreground"
                      : "text-muted-foreground hover:bg-card/80 hover:text-foreground"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Inbox
                      className={`size-4 shrink-0 ${
                        isSelectedMagic("inbox") || unreadInboxCount > 0
                          ? "text-primary"
                          : "text-muted-foreground"
                      }`}
                    />
                    <span className="truncate">Inbox</span>
                  </span>
                  {unreadInboxCount > 0 && (
                    <span className="shrink-0 rounded-full bg-primary px-1.5 py-0.5 font-mono text-[10px] leading-none font-semibold text-primary-foreground">
                      {unreadInboxCount > 99 ? "99+" : unreadInboxCount}
                    </span>
                  )}
                </Link>
              </div>

              {/* Smart / Magic Views */}
              <div className="space-y-1 border-t border-border/60 pt-5">
                <p className="px-2.5 pb-1 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                  Views
                </p>
                {magicItems.map((item) => {
                  const Icon = item.icon;
                  const active = isSelectedMagic(item.view);
                  const isUnfiledDrop = item.view === "unfiled";
                  const highlighted = isUnfiledDrop && dropTarget === "__unfiled__";
                  return (
                    <Link
                      key={item.view}
                      to="/"
                      search={buildSelectionSearch({ kind: "magic", view: item.view })}
                      onDragOver={
                        isUnfiledDrop ? (e) => handleTargetDragOver(e, "__unfiled__") : undefined
                      }
                      onDragLeave={
                        isUnfiledDrop
                          ? () => {
                              if (dropTarget === "__unfiled__") setDropTarget(null);
                            }
                          : undefined
                      }
                      onDrop={isUnfiledDrop ? (e) => handleTargetDrop(e, null) : undefined}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-sm transition-colors ${
                        highlighted
                          ? "bg-primary/20 text-foreground ring-1 ring-primary"
                          : active
                            ? "bg-accent font-medium text-foreground"
                            : "text-muted-foreground hover:bg-card/80 hover:text-foreground"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Icon
                          className={`size-4 shrink-0 ${
                            active
                              ? "text-primary"
                              : item.view === "starred" && item.count > 0
                                ? "text-amber-400"
                                : "text-muted-foreground"
                          }`}
                        />
                        <span className="truncate">{item.label}</span>
                      </span>
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        {item.count}
                      </span>
                    </Link>
                  );
                })}
              </div>

              {/* Starred Quick-Jump (Favorites) */}
              {starredSidebarItems.length > 0 && (
                <div className="space-y-1 border-t border-border/60 pt-5">
                  <p className="px-2.5 pb-1 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                    Starred
                  </p>
                  <div className="space-y-0.5">
                    {starredSidebarItems.map((db) => {
                      const siteHref = db.hasSite
                        ? databaseSitePath(initialOverview.orgId, db.id, db.siteRoute)
                        : null;
                      return (
                        <div
                          key={db.id}
                          className="group flex items-center rounded-lg text-muted-foreground transition-colors hover:bg-card/80 hover:text-foreground"
                        >
                          <Link
                            to="/databases/$databaseId"
                            params={{ databaseId: db.id }}
                            className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-sm"
                          >
                            <Star className="size-3.5 shrink-0 fill-amber-400 text-amber-400" />
                            <span className="truncate">{db.name}</span>
                          </Link>
                          {siteHref && (
                            <a
                              href={siteHref}
                              target="_blank"
                              rel="noreferrer"
                              onClick={() => handleRecordSiteOpen(db)}
                              title={`Open ${db.name} live site`}
                              aria-label={`Open ${db.name} live site`}
                              className="mr-1.5 hidden size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-background/70 hover:text-primary group-focus-within:inline-flex group-hover:inline-flex"
                            >
                              <ExternalLink className="size-3" />
                            </a>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Shared Custom Folders */}
              <div className="space-y-1 border-t border-border/60 pt-5">
                <div className="flex items-center justify-between px-2.5 pb-1">
                  <p className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                    Folders
                  </p>
                  <button
                    type="button"
                    onClick={openCreateFolderModal}
                    title="New folder"
                    aria-label="New folder"
                    className="inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <Plus className="size-3.5" />
                  </button>
                </div>

                {folders.length === 0 ? (
                  <button
                    type="button"
                    onClick={openCreateFolderModal}
                    className="flex w-full items-center gap-2 rounded-lg border border-dashed border-border/80 px-2.5 py-2 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:bg-card/60 hover:text-foreground"
                  >
                    <FolderPlus className="size-3.5 shrink-0" />
                    <span>New shared folder</span>
                  </button>
                ) : (
                  <div className="space-y-0.5">
                    {folders.map((folder) => {
                      const active = isSelectedFolder(folder.id);
                      const count = counts.byFolder.get(folder.id) ?? 0;
                      const highlighted = dropTarget === folder.id;
                      return (
                        <div
                          key={folder.id}
                          onDragOver={(e) => handleTargetDragOver(e, folder.id)}
                          onDragLeave={() => {
                            if (dropTarget === folder.id) setDropTarget(null);
                          }}
                          onDrop={(e) => handleTargetDrop(e, folder.id)}
                          className={`group flex items-center rounded-lg transition-colors ${
                            highlighted
                              ? "bg-primary/20 text-foreground ring-1 ring-primary"
                              : active
                                ? "bg-accent text-foreground"
                                : "text-muted-foreground hover:bg-card/80 hover:text-foreground"
                          }`}
                        >
                          <Link
                            to="/"
                            search={buildSelectionSearch({ kind: "folder", folderId: folder.id })}
                            className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-left text-sm"
                          >
                            {active ? (
                              <FolderOpen className="size-4 shrink-0 text-primary" />
                            ) : (
                              <Folder className="size-4 shrink-0 text-muted-foreground" />
                            )}
                            <span className={`truncate ${active ? "font-medium" : ""}`}>
                              {folder.name}
                            </span>
                          </Link>

                          <div className="flex shrink-0 items-center pr-1.5">
                            <span className="px-1 font-mono text-[11px] text-muted-foreground group-focus-within:hidden group-hover:hidden">
                              {count}
                            </span>
                            <div className="hidden items-center gap-0.5 group-focus-within:flex group-hover:flex">
                              <button
                                type="button"
                                onClick={() => openRenameFolderModal(folder)}
                                title={`Rename ${folder.name}`}
                                aria-label={`Rename folder ${folder.name}`}
                                className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-background/70 hover:text-foreground"
                              >
                                <Pencil className="size-3" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setDeletingFolder(folder)}
                                title={`Delete ${folder.name}`}
                                aria-label={`Delete folder ${folder.name}`}
                                className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                              >
                                <Trash2 className="size-3" />
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Activity / Audit Log Link */}
              <div className="border-t border-border/60 pt-4">
                <Link
                  to="/settings"
                  search={{ tab: "audit" }}
                  className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-card/80 hover:text-foreground"
                >
                  <ScrollText className="size-4 shrink-0" />
                  <span>Audit log</span>
                </Link>
              </div>
            </nav>
          </aside>

          {/* Main Content Pane */}
          <div className="flex min-w-0 flex-col">
            {/* Page Heading */}
            <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <h1 className="truncate text-2xl font-semibold tracking-tight text-foreground">
                    {viewHeader.title}
                  </h1>
                  {activeFolder && (
                    <div className="flex items-center gap-1">
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => openRenameFolderModal(activeFolder)}
                        title="Rename folder"
                        aria-label={`Rename folder ${activeFolder.name}`}
                        className="size-7 px-0 text-muted-foreground hover:text-foreground"
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setDeletingFolder(activeFolder)}
                        title="Delete folder"
                        aria-label={`Delete folder ${activeFolder.name}`}
                        className="size-7 px-0 text-muted-foreground hover:text-destructive"
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  )}
                </div>
                <p className="text-sm text-muted-foreground">{viewHeader.subtitle}</p>
              </div>
              <Button onClick={() => openCreateModal()}>
                <Plus className="size-4" />
                <span>New database</span>
              </Button>
            </div>

            {/* Inbox Event Stream or Database Views */}
            {isSelectedMagic("inbox") ? (
              <InboxView
                currentUserId={currentUserId}
                databases={databases}
                referenceNowMs={referenceNowMs}
                unreadCount={unreadInboxCount}
                liveConnected={inboxLiveConnected}
                liveVersion={inboxLiveVersion}
                onUnreadCountChange={setUnreadInboxCount}
                onToggleMute={handleToggleMute}
              />
            ) : (
              <>
                {/* Scope toggle for Recently Edited */}
                {isSelectedMagic("edited") && (
                  <div className="mb-4 flex items-center gap-1.5">
                    {(
                      [
                        { id: "all", label: "All edits", count: counts.edited },
                        { id: "mine", label: "Edited by me", count: counts.editedMine },
                      ] as const
                    ).map((opt) => {
                      const active = editedScope === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setEditedScope(opt.id)}
                          className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                            active
                              ? "border-primary/50 bg-primary/15 text-foreground"
                              : "border-border/75 bg-card/60 text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          <span>{opt.label}</span>
                          <span className="font-mono text-[11px] opacity-75">{opt.count}</span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {/* Search (shown when helpful) */}
                {(databases.length > 5 || filter.length > 0) && (
                  <div className="relative mb-5 max-w-sm">
                    <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
                    <Input
                      value={filter}
                      onChange={(e) => handleFilterChange(e.target.value)}
                      placeholder={
                        selection.kind === "folder" && activeFolder
                          ? `Filter in ${activeFolder.name}…`
                          : "Filter databases…"
                      }
                      aria-label="Filter databases"
                      className="pl-9"
                    />
                  </div>
                )}

                {/* Database Cards or Empty States */}
                {databases.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-card/40 px-6 py-14 text-center">
                <div className="mb-3 flex size-11 items-center justify-center rounded-xl border border-border bg-card text-primary">
                  <Database className="size-5" />
                </div>
                <h2 className="text-base font-semibold text-foreground">
                  Create your first database
                </h2>
                <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                  Each database gets isolated storage, Security Rules, realtime LiveQuery, and a live
                  hosted site.
                </p>
                <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                  <Button onClick={() => openCreateModal()}>
                    <Plus className="size-4" />
                    <span>New database</span>
                  </Button>
                  {templates.slice(0, 2).map((t) => (
                    <Button
                      key={templateId(t)}
                      variant="outline"
                      onClick={() => openCreateModal(templateId(t))}
                    >
                      <LayoutTemplate className="size-4" />
                      <span>Start from {t.title}</span>
                    </Button>
                  ))}
                </div>
              </div>
            ) : viewDatabases.length === 0 && filteredFeaturedTemplates.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-card/40 px-6 py-12 text-center">
                <p className="text-sm font-medium text-foreground">{viewHeader.subtitle}</p>
                {selection.kind === "folder" && activeFolder ? (
                  <>
                    <p className="mt-1 max-w-sm text-xs text-muted-foreground">
                      Create a database here, or move an existing one from All databases into{" "}
                      {activeFolder.name}.
                    </p>
                    <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                      <Button size="sm" onClick={() => openCreateModal()}>
                        <Plus className="size-3.5" />
                        <span>New database in {activeFolder.name}</span>
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setSelection({ kind: "magic", view: "all" })}
                      >
                        Browse all databases
                      </Button>
                    </div>
                  </>
                ) : (
                  <Button
                    size="sm"
                    variant="outline"
                    className="mt-4"
                    onClick={() => setSelection({ kind: "magic", view: "all" })}
                  >
                    View all databases
                  </Button>
                )}
              </div>
            ) : filteredDatabases.length === 0 && filteredFeaturedTemplates.length === 0 ? (
              <div className="rounded-xl border border-border bg-card/50 px-5 py-10 text-center text-sm text-muted-foreground">
                <p>
                  No databases in <strong className="text-foreground">{viewHeader.title}</strong>{" "}
                  match &ldquo;{filter}&rdquo;.
                </p>
                {!(selection.kind === "magic" && selection.view === "all") &&
                  totalMatchesAcrossAll > 0 && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="mt-3"
                      onClick={() => setSelection({ kind: "magic", view: "all" })}
                    >
                      Show {totalMatchesAcrossAll}{" "}
                      {totalMatchesAcrossAll === 1 ? "match" : "matches"} in All databases
                    </Button>
                  )}
              </div>
            ) : (
              <div className="space-y-8">
                {filteredDatabases.length > 0 && (
                  <div className="grid items-start gap-4 lg:grid-cols-2">
                    {filteredDatabases.map((db) => {
                      const isNew = newDbIds.has(db.id);
                      const isMoving = movingDbIds.has(db.id);
                      const isStarring = starringDbIds.has(db.id);
                      const dbFolder = db.folderId ? (folderById.get(db.folderId) ?? null) : null;
                      const ownTemplate = ownTemplatesByDbId.get(db.id) ?? null;
                      const inTemplatesView = isSelectedMagic("templates");
                      const inOpenedView = isSelectedMagic("opened");
                      const inEditedView = isSelectedMagic("edited");
                      const siteHref = db.hasSite
                        ? databaseSitePath(initialOverview.orgId, db.id, db.siteRoute)
                        : null;
                      const editActor = formatActorLabel(db.lastEditedBy, currentUserId);
                      const editedTime = formatRelativeTime(
                        inEditedView && editedScope === "mine"
                          ? db.lastEditedByMeAt
                          : (db.updatedAt ?? db.siteUpdatedAt ?? db.createdAt),
                        referenceNowMs,
                      );
                      const openedTime = formatRelativeTime(db.lastOpenedAt, referenceNowMs);
                      return (
                        <div
                          key={db.id}
                          draggable={folders.length > 0}
                          onDragStart={(e) => handleCardDragStart(e, db.id)}
                          onDragEnd={handleCardDragEnd}
                          className={`group flex min-w-0 flex-col overflow-hidden rounded-xl border transition-colors ${
                            draggedDbId === db.id
                              ? "border-primary/60 opacity-60"
                              : isNew
                                ? "border-emerald-500/45 bg-emerald-500/5"
                                : "border-border/85 bg-card/80 hover:border-primary/40 hover:bg-card"
                          }`}
                        >
                          {siteHref && (
                            <SitePreviewThumbnail
                              databaseId={db.id}
                              databaseName={db.name}
                              siteHref={siteHref}
                              siteRoute={db.siteRoute}
                              previewVersion={db.sitePreviewVersion}
                              previewCached={db.sitePreviewCached}
                              onOpen={() => handleRecordSiteOpen(db)}
                            />
                          )}

                          <div className="flex min-w-0 flex-1 flex-col justify-between gap-4 p-4 sm:p-5">
                            <div className="min-w-0 space-y-1.5">
                              <div className="flex min-w-0 items-start justify-between gap-2">
                                <div className="flex min-w-0 flex-wrap items-center gap-2">
                                  <Link
                                    to="/databases/$databaseId"
                                    params={{ databaseId: db.id }}
                                    className="truncate text-base font-semibold text-foreground transition-colors hover:text-primary"
                                  >
                                    {db.name}
                                  </Link>
                                  <button
                                    type="button"
                                    onClick={() => openRenameDbModal(db)}
                                    title={`Rename ${db.name}`}
                                    aria-label={`Rename database ${db.name}`}
                                    className="inline-flex size-5 items-center justify-center rounded text-muted-foreground/70 opacity-0 transition-opacity hover:bg-accent hover:text-foreground group-focus-within:opacity-100 group-hover:opacity-100"
                                  >
                                    <Pencil className="size-3" />
                                  </button>
                                  {ownTemplate && (
                                    <Badge variant="secondary" className="text-[11px]">
                                      <LayoutTemplate className="size-3" />
                                      Template
                                    </Badge>
                                  )}
                                  {selection.kind === "magic" && dbFolder && (
                                    <Link
                                      to="/"
                                      search={buildSelectionSearch({
                                        kind: "folder",
                                        folderId: dbFolder.id,
                                      })}
                                      className="inline-flex max-w-[140px] items-center gap-1 rounded-md border border-border/80 bg-muted/60 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
                                    >
                                      <Folder className="size-3 shrink-0" />
                                      <span className="truncate">{dbFolder.name}</span>
                                    </Link>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  disabled={isStarring}
                                  onClick={() => void handleToggleStar(db)}
                                  title={db.starred ? `Unstar ${db.name}` : `Star ${db.name}`}
                                  aria-label={db.starred ? `Unstar database ${db.name}` : `Star database ${db.name}`}
                                  aria-pressed={db.starred}
                                  className={`inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-all hover:bg-accent ${
                                    db.starred
                                      ? "text-amber-400 opacity-100"
                                      : "text-muted-foreground/70 opacity-100 hover:text-amber-300 sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100"
                                  }`}
                                >
                                  <Star className={`size-4 ${db.starred ? "fill-amber-400" : ""}`} />
                                </button>
                              </div>

                              {inTemplatesView && ownTemplate?.description && (
                                <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                                  {ownTemplate.description}
                                </p>
                              )}

                              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                                <CopyableId value={db.id} label="database ID" />
                                {inOpenedView && openedTime ? (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="inline-flex items-center gap-1">
                                      <History className="size-3 shrink-0" />
                                      <span>
                                        Opened
                                        {db.lastOpenedSurface === "site"
                                          ? " in site"
                                          : db.lastOpenedSurface === "inspector"
                                            ? " in inspector"
                                            : ""}{" "}
                                        {openedTime}
                                      </span>
                                    </span>
                                  </>
                                ) : editedTime ? (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="inline-flex min-w-0 items-center gap-1">
                                      {editActor?.isAgent ? (
                                        <Bot className="size-3 shrink-0 text-primary/80" />
                                      ) : (
                                        <PenLine className="size-3 shrink-0" />
                                      )}
                                      <span className="truncate">
                                        {db.lastEditSummary
                                          ? `${db.lastEditSummary} · ${editedTime}`
                                          : `Edited ${editedTime}`}
                                        {inEditedView && editActor && editedScope === "all"
                                          ? ` by ${editActor.label}`
                                          : ""}
                                      </span>
                                    </span>
                                  </>
                                ) : null}
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
                              <div className="flex flex-wrap items-center gap-2">
                                {ownTemplate && (
                                  <Button
                                    size="sm"
                                    variant={inTemplatesView ? "default" : "outline"}
                                    onClick={() => openCreateModal(templateId(ownTemplate))}
                                  >
                                    <CopyPlus className="size-3.5" />
                                    <span>Use template</span>
                                  </Button>
                                )}
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  render={
                                    <Link
                                      to="/databases/$databaseId"
                                      params={{ databaseId: db.id }}
                                    />
                                  }
                                >
                                  <span>Open</span>
                                  <ArrowRight className="size-3.5" />
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => openCloneDbModal(db)}
                                  title={`Clone ${db.name}`}
                                  aria-label={`Clone database ${db.name}`}
                                >
                                  <Copy className="size-3.5" />
                                  <span>Clone</span>
                                </Button>
                                {folders.length > 0 && (
                                  <select
                                    aria-label={`Folder for ${db.name}`}
                                    value={dbFolder?.id ?? ""}
                                    disabled={isMoving}
                                    onChange={(e) =>
                                      void handleMoveDatabase(db, e.target.value || null)
                                    }
                                    className="h-7 max-w-[140px] rounded-md border border-border/75 bg-background/70 px-2 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
                                  >
                                    <option value="">Unfiled</option>
                                    {folders.map((f) => (
                                      <option key={f.id} value={f.id}>
                                        {f.name}
                                      </option>
                                    ))}
                                  </select>
                                )}
                              </div>
                              {siteHref && (
                                <a
                                  href={siteHref}
                                  target="_blank"
                                  rel="noreferrer"
                                  onClick={() => handleRecordSiteOpen(db)}
                                  className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-primary"
                                >
                                  <span>Live site</span>
                                  <ExternalLink className="size-3" />
                                </a>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {filteredFeaturedTemplates.length > 0 && (
                  <div className="space-y-3">
                    {filteredDatabases.length > 0 && (
                      <h2 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                        Featured templates
                      </h2>
                    )}
                    <div className="grid items-start gap-4 lg:grid-cols-2">
                      {filteredFeaturedTemplates.map((tmpl) => {
                        const ref = templateId(tmpl);
                        return (
                          <div
                            key={ref}
                            className="flex min-w-0 flex-col justify-between gap-4 rounded-xl border border-border/85 bg-card/80 p-4 transition-colors hover:border-primary/40 hover:bg-card sm:p-5"
                          >
                            <div className="min-w-0 space-y-1.5">
                              <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <span className="truncate text-base font-semibold text-foreground">
                                  {tmpl.title}
                                </span>
                                <Badge variant="secondary" className="text-[11px]">
                                  <Sparkles className="size-3" />
                                  Featured
                                </Badge>
                              </div>
                              {tmpl.description && (
                                <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                                  {tmpl.description}
                                </p>
                              )}
                              <div className="flex min-w-0 items-center">
                                <CopyableId value={ref} label="template ID" />
                              </div>
                            </div>

                            <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-3">
                              <Button
                                size="sm"
                                onClick={() => openCreateModal(ref)}
                              >
                                <CopyPlus className="size-3.5" />
                                <span>Use template</span>
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
              </>
            )}

            {/* Quiet pointer to Settings */}
            <footer className="mt-auto pt-12">
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-4 text-xs text-muted-foreground">
                <span>MCP, CLI setup, agents, API keys, and organization settings live in Settings.</span>
                <Link
                  to="/settings"
                  className="inline-flex items-center gap-1 font-medium text-foreground transition-colors hover:text-primary"
                >
                  <span>Open Settings</span>
                  <ArrowRight className="size-3" />
                </Link>
              </div>
            </footer>
          </div>
        </div>
      </main>

      {/* Create Database Dialog */}
      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          if (!open && !creatingDb) setCreateOpen(false);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New database</DialogTitle>
            <DialogDescription>
              Provision an isolated database in{" "}
              <strong className="text-foreground">{initialOverview.name}</strong>.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleCreateDatabase} className="space-y-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">Name</span>
              <Input
                value={dbName}
                onChange={(e) => setDbName(e.target.value)}
                placeholder={selectedTemplate?.title ?? "my-app"}
                required={!selectedTemplate}
                disabled={creatingDb}
                autoFocus
              />
            </label>

            {folders.length > 0 && (
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground">Folder</span>
                <select
                  value={dbFolderId}
                  onChange={(e) => setDbFolderId(e.target.value)}
                  disabled={creatingDb}
                  className="h-9 w-full rounded-lg border border-input bg-background/80 px-2.5 text-base text-foreground sm:text-sm"
                >
                  <option value="">Unfiled</option>
                  {folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {templates.length > 0 && (
              <div className="space-y-1.5">
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-muted-foreground">Start from</span>
                  <select
                    value={dbTemplate}
                    onChange={(e) => setDbTemplate(e.target.value)}
                    disabled={creatingDb}
                    className="h-9 w-full rounded-lg border border-input bg-background/80 px-2.5 text-base text-foreground sm:text-sm"
                  >
                    <option value="">Empty database</option>
                    {templates.map((t) => (
                      <option key={templateId(t)} value={templateId(t)}>
                        Template: {t.title}
                      </option>
                    ))}
                  </select>
                </label>
                {selectedTemplate?.description && (
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {selectedTemplate.description}
                  </p>
                )}
              </div>
            )}

            {createError && <Alert variant="destructive">{createError}</Alert>}

            <DialogFooter>
              <DialogClose render={<Button variant="outline" disabled={creatingDb} />}>
                Cancel
              </DialogClose>
              <Button type="submit" disabled={creatingDb}>
                {creatingDb ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    <span>Creating…</span>
                  </>
                ) : (
                  <>
                    <Plus className="size-4" />
                    <span>Create database</span>
                  </>
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Create / Rename Folder Dialog */}
      <Dialog
        open={folderDialogMode !== null}
        onOpenChange={(open) => {
          if (!open && !savingFolder) {
            setFolderDialogMode(null);
            setEditingFolder(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {folderDialogMode === "rename" ? "Rename folder" : "New folder"}
            </DialogTitle>
            <DialogDescription>
              {folderDialogMode === "rename"
                ? `Rename "${editingFolder?.name ?? ""}" across ${initialOverview.name}.`
                : `Shared folders are visible to everyone in ${initialOverview.name}.`}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSaveFolder} className="space-y-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">Folder name</span>
              <Input
                value={folderNameInput}
                onChange={(e) => setFolderNameInput(e.target.value)}
                placeholder="Production"
                maxLength={64}
                required
                disabled={savingFolder}
                autoFocus
              />
            </label>

            {folderError && <Alert variant="destructive">{folderError}</Alert>}

            <DialogFooter>
              <DialogClose render={<Button variant="outline" disabled={savingFolder} />}>
                Cancel
              </DialogClose>
              <Button type="submit" disabled={savingFolder || !folderNameInput.trim()}>
                {savingFolder ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    <span>Saving…</span>
                  </>
                ) : folderDialogMode === "rename" ? (
                  <span>Rename folder</span>
                ) : (
                  <>
                    <FolderPlus className="size-4" />
                    <span>Create folder</span>
                  </>
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Rename Database Dialog */}
      <Dialog
        open={renamingDb !== null}
        onOpenChange={(open) => {
          if (!open && !savingDbRename) setRenamingDb(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rename database</DialogTitle>
            <DialogDescription>
              Update the display name for{" "}
              <strong className="text-foreground">{renamingDb?.name}</strong>. Its ID (
              <code className="font-mono text-xs">{renamingDb?.id}</code>) stays the same.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSaveDbRename} className="space-y-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">Database name</span>
              <Input
                value={renameDbInput}
                onChange={(e) => setRenameDbInput(e.target.value)}
                maxLength={64}
                required
                disabled={savingDbRename}
                autoFocus
              />
            </label>

            {renameDbError && <Alert variant="destructive">{renameDbError}</Alert>}

            <DialogFooter>
              <DialogClose render={<Button variant="outline" disabled={savingDbRename} />}>
                Cancel
              </DialogClose>
              <Button type="submit" disabled={savingDbRename || !renameDbInput.trim()}>
                {savingDbRename ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    <span>Saving…</span>
                  </>
                ) : (
                  <span>Rename database</span>
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Clone Database Dialog */}
      <Dialog
        open={cloningDb !== null}
        onOpenChange={(open) => {
          if (!open && !savingDbClone) setCloningDb(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Clone database</DialogTitle>
            <DialogDescription>
              Copy <strong className="text-foreground">{cloningDb?.name}</strong>&rsquo;s rules, documents, files and
              extensions into a new database you own. Secrets and signed <code className="font-mono text-xs">$identity</code>{" "}
              values stay with the original.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleCloneDatabase} className="space-y-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">New database name</span>
              <Input
                value={cloneDbInput}
                onChange={(e) => setCloneDbInput(e.target.value)}
                maxLength={64}
                required
                disabled={savingDbClone}
                autoFocus
              />
            </label>

            {cloneDbError && <Alert variant="destructive">{cloneDbError}</Alert>}

            <DialogFooter>
              <DialogClose render={<Button variant="outline" disabled={savingDbClone} />}>
                Cancel
              </DialogClose>
              <Button type="submit" disabled={savingDbClone || !cloneDbInput.trim()}>
                {savingDbClone ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    <span>Cloning…</span>
                  </>
                ) : (
                  <span>Clone database</span>
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Folder Confirmation Dialog */}
      <Dialog
        open={deletingFolder !== null}
        onOpenChange={(open) => {
          if (!open && !confirmingDeleteFolder) setDeletingFolder(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete folder &ldquo;{deletingFolder?.name}&rdquo;?</DialogTitle>
            <DialogDescription>
              {(() => {
                const count = deletingFolder ? (counts.byFolder.get(deletingFolder.id) ?? 0) : 0;
                return count === 0
                  ? "This folder is empty and will be permanently removed."
                  : `The ${count} ${count === 1 ? "database" : "databases"} inside will not be deleted—they will be moved back to Unfiled.`;
              })()}
            </DialogDescription>
          </DialogHeader>

          <DialogFooter>
            <DialogClose render={<Button variant="outline" disabled={confirmingDeleteFolder} />}>
              Cancel
            </DialogClose>
            <Button
              variant="destructive"
              disabled={confirmingDeleteFolder}
              onClick={() => void handleConfirmDeleteFolder()}
            >
              {confirmingDeleteFolder ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Deleting…</span>
                </>
              ) : (
                <>
                  <Trash2 className="size-4" />
                  <span>Delete folder</span>
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
