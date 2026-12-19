import { useState, type DragEvent } from "react";
import { Link } from "@tanstack/react-router";
import {
  Database,
  ExternalLink,
  Folder,
  FolderOpen,
  FolderPlus,
  Inbox,
  LayoutTemplate,
  Pencil,
  Plus,
  ScrollText,
  Share2,
  Star,
  Trash2,
  Users,
} from "lucide-react";
import type { DatabaseFolder } from "@flamingo/protocol";
import type { ConsoleDatabaseItem } from "../../server/console-fns.ts";
import {
  buildWorkspaceSearch,
  parseDatabaseFilters,
  WORKSPACE_VIEW_PATHS,
  type WorkspaceSearch,
} from "../console-ux-helpers.ts";
import { FolderShareDialog } from "./folder-share-dialog";
import {
  databaseSitePath,
  type ActiveSelection,
  type HomeCounts,
  type MagicView,
} from "./home-helpers.ts";

export interface MagicNavItem {
  view: MagicView;
  label: string;
  shortLabel: string;
  count: number;
  icon: typeof Database;
}

export function buildMagicNavItems(counts: HomeCounts): MagicNavItem[] {
  return [
    {
      view: "databases",
      label: "Databases",
      shortLabel: "Databases",
      count: counts.all,
      icon: Database,
    },
    {
      view: "starred",
      label: "Starred",
      shortLabel: "Starred",
      count: counts.starred,
      icon: Star,
    },
    {
      view: "templates",
      label: "Templates",
      shortLabel: "Templates",
      count: counts.templates,
      icon: LayoutTemplate,
    },
  ];
}

function toFolderSearch(search: WorkspaceSearch): WorkspaceSearch {
  if (!search.filter) return search;
  const remaining = parseDatabaseFilters(search.filter).filter((f) => f !== "unfiled");
  return buildWorkspaceSearch({ q: search.q, sort: search.sort, filters: remaining });
}

export interface HomeMobileNavProps {
  selection: ActiveSelection;
  magicItems: MagicNavItem[];
  folders: DatabaseFolder[];
  counts: HomeCounts;
  unreadInboxCount: number;
  filterSearch: WorkspaceSearch;
  workspaceSearch: WorkspaceSearch;
  onCreateFolder: () => void;
}

export function HomeMobileNav({
  selection,
  magicItems,
  folders,
  counts,
  unreadInboxCount,
  filterSearch,
  workspaceSearch,
  onCreateFolder,
}: HomeMobileNavProps) {
  const isSelectedMagic = (view: MagicView) => selection.kind === "magic" && selection.view === view;
  const isSelectedFolder = (folderId: string) =>
    selection.kind === "folder" && selection.folderId === folderId;
  const folderSearch = toFolderSearch(workspaceSearch);

  return (
    <div className="mb-5 flex items-center gap-1.5 overflow-x-auto pb-1 md:hidden">
      <Link
        to="/inbox"
        search={filterSearch}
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
            to={WORKSPACE_VIEW_PATHS[item.view]}
            search={item.view === "databases" ? workspaceSearch : filterSearch}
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
            to="/folders/$folderId"
            params={{ folderId: folder.id }}
            search={folderSearch}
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
        onClick={onCreateFolder}
        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-dashed border-border px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
      >
        <FolderPlus className="size-3.5" />
        <span>Folder</span>
      </button>
    </div>
  );
}

export interface HomeSidebarProps {
  orgId: string;
  selection: ActiveSelection;
  magicItems: MagicNavItem[];
  starredSidebarItems: ConsoleDatabaseItem[];
  folders: DatabaseFolder[];
  counts: HomeCounts;
  unreadInboxCount: number;
  filterSearch: WorkspaceSearch;
  workspaceSearch: WorkspaceSearch;
  dropTarget: string | null;
  onClearDropTarget: () => void;
  onTargetDragOver: (e: DragEvent, targetKey: string) => void;
  onTargetDrop: (e: DragEvent, targetFolderId: string | null) => void;
  onRecordSiteOpen: (db: ConsoleDatabaseItem) => void;
  onCreateFolder: () => void;
  onRenameFolder: (folder: DatabaseFolder) => void;
  onDeleteFolder: (folder: DatabaseFolder) => void;
  isOrgAdmin?: boolean;
}

export function HomeSidebar({
  orgId,
  selection,
  magicItems,
  starredSidebarItems,
  folders,
  counts,
  unreadInboxCount,
  filterSearch,
  workspaceSearch,
  dropTarget,
  onClearDropTarget,
  onTargetDragOver,
  onTargetDrop,
  onRecordSiteOpen,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  isOrgAdmin,
}: HomeSidebarProps) {
  const [sharingFolder, setSharingFolder] = useState<DatabaseFolder | null>(null);
  const [roleCountOverrides, setRoleCountOverrides] = useState<Record<string, number>>({});
  const isSelectedMagic = (view: MagicView) => selection.kind === "magic" && selection.view === view;
  const isSelectedFolder = (folderId: string) =>
    selection.kind === "folder" && selection.folderId === folderId;
  const folderSearch = toFolderSearch(workspaceSearch);

  return (
    <aside className="hidden md:block">
      <nav aria-label="Database organization" className="sticky top-20 space-y-6">
        {/* Inbox */}
        <div className="space-y-1">
          <Link
            to="/inbox"
            search={filterSearch}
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
            return (
              <Link
                key={item.view}
                to={WORKSPACE_VIEW_PATHS[item.view]}
                search={item.view === "databases" ? workspaceSearch : filterSearch}
                className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-sm transition-colors ${
                  active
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
                          ? "text-amber-500 dark:text-amber-400"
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
                  ? databaseSitePath(orgId, db.id, db.siteRoute, db.siteUrl)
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
                      <Star className="size-3.5 shrink-0 fill-amber-500 text-amber-500 dark:fill-amber-400 dark:text-amber-400" />
                      <span className="truncate">{db.name}</span>
                    </Link>
                    {siteHref && (
                      <a
                        href={siteHref}
                        target="_blank"
                        rel="noreferrer"
                        onClick={() => onRecordSiteOpen(db)}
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
              onClick={onCreateFolder}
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
              onClick={onCreateFolder}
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
                const effectiveRoleCount = roleCountOverrides[folder.id] ?? folder.roleCount ?? 0;
                const highlighted = dropTarget === folder.id;
                return (
                  <div
                    key={folder.id}
                    onDragOver={(e) => onTargetDragOver(e, folder.id)}
                    onDragLeave={() => {
                      if (dropTarget === folder.id) onClearDropTarget();
                    }}
                    onDrop={(e) => onTargetDrop(e, folder.id)}
                    className={`group flex items-center rounded-lg transition-colors ${
                      highlighted
                        ? "bg-primary/20 text-foreground ring-1 ring-primary"
                        : active
                          ? "bg-accent text-foreground"
                          : "text-muted-foreground hover:bg-card/80 hover:text-foreground"
                    }`}
                  >
                    <Link
                      to="/folders/$folderId"
                      params={{ folderId: folder.id }}
                      search={folderSearch}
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
                      <div className="flex items-center gap-1 group-focus-within:hidden group-hover:hidden">
                        {effectiveRoleCount > 0 && (
                          <span
                            title={`${effectiveRoleCount} folder access ${effectiveRoleCount === 1 ? "grant" : "grants"}`}
                            className="inline-flex items-center gap-0.5 rounded bg-primary/10 px-1 py-0.5 font-mono text-[10px] leading-none text-primary"
                          >
                            <Users className="size-2.5" />
                            {effectiveRoleCount}
                          </span>
                        )}
                        <span className="px-1 font-mono text-[11px] text-muted-foreground">
                          {count}
                        </span>
                      </div>
                      <div className="hidden items-center gap-0.5 group-focus-within:flex group-hover:flex">
                        {isOrgAdmin !== false && (
                          <button
                            type="button"
                            onClick={() => setSharingFolder(folder)}
                            title={`Share ${folder.name}`}
                            aria-label={`Share folder ${folder.name}`}
                            className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-background/70 hover:text-primary"
                          >
                            <Share2 className="size-3" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onRenameFolder(folder)}
                          title={`Rename ${folder.name}`}
                          aria-label={`Rename folder ${folder.name}`}
                          className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-background/70 hover:text-foreground"
                        >
                          <Pencil className="size-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onDeleteFolder(folder)}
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
            to="/settings/$section"
            params={{ section: "audit" }}
            className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-card/80 hover:text-foreground"
          >
            <ScrollText className="size-4 shrink-0" />
            <span>Audit log</span>
          </Link>
        </div>
      </nav>

      <FolderShareDialog
        folder={sharingFolder}
        open={Boolean(sharingFolder)}
        onOpenChange={(open) => {
          if (!open) setSharingFolder(null);
        }}
        onGrantsCountChange={(folderId, count) =>
          setRoleCountOverrides((prev) => ({ ...prev, [folderId]: count }))
        }
      />
    </aside>
  );
}
