import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowRight, Pencil, Plus, Trash2 } from "lucide-react";
import type { DatabaseFolder } from "@flamingo/protocol";
import type { ConsoleDatabaseItem, ConsoleOverview } from "@/server/console-fns.ts";
import type { FlamingoImpersonation } from "@/bouncer.ts";
import { ConsoleHeader } from "@/components/console-header";
import { WORKSPACE_VIEW_PATHS } from "@/components/console-ux-helpers.ts";
import { DatabaseList } from "@/components/home/database-list";
import {
  CloneDatabaseDialog,
  CreateDatabaseDialog,
  DeleteDatabaseDialog,
  DeleteFolderDialog,
  FolderDialog,
  RenameDatabaseDialog,
} from "@/components/home/home-dialogs";
import {
  buildFilterSearch,
  computeHomeCounts,
  countMatchingDatabases,
  filterDatabasesByQuery,
  filterFeaturedTemplates,
  getStarredSidebarItems,
  getViewHeader,
  HOME_MAGIC_VIEWS,
  selectViewDatabases,
  sortFolders,
  toConsoleItem,
  type ActiveSelection,
  type HomeSearch,
  type MagicView,
} from "@/components/home/home-helpers";
import {
  buildMagicNavItems,
  HomeMobileNav,
  HomeSidebar,
} from "@/components/home/home-sidebar";
import { useDatabaseActions } from "@/components/home/use-database-actions";
import { useHomeDialogs } from "@/components/home/use-home-dialogs";
import { useInboxWatcher } from "@/components/home/use-inbox-watcher";
import { InboxView } from "@/components/inbox-view";
import { Button } from "@/components/ui/button";

export { HOME_MAGIC_VIEWS };
export type { ActiveSelection, HomeSearch, MagicView };

interface ConsoleHomeProps {
  initialOverview: ConsoleOverview;
  currentUserId: string;
  sessionId?: string | null;
  impersonating?: FlamingoImpersonation | null;
  selection: ActiveSelection;
  searchQuery?: string;
}

export function ConsoleHome({
  initialOverview,
  currentUserId,
  sessionId,
  impersonating,
  selection: routeSelection,
  searchQuery = "",
}: ConsoleHomeProps) {
  const navigate = useNavigate();
  const [databases, setDatabases] = useState<ConsoleDatabaseItem[]>(initialOverview.databases);
  const [folders, setFolders] = useState<DatabaseFolder[]>(() =>
    sortFolders(initialOverview.folders),
  );
  const [referenceNowMs, setReferenceNowMs] = useState(initialOverview.loadedAt);
  const [newDbIds, setNewDbIds] = useState<Set<string>>(() => new Set());
  const [editedScope, setEditedScope] = useState<"all" | "mine">("all");
  const [filter, setFilter] = useState(searchQuery);

  useEffect(() => {
    setFilter(searchQuery);
  }, [searchQuery]);

  const handleInboxEvents = useCallback(() => {
    setReferenceNowMs(Date.now());
  }, []);

  const { unreadInboxCount, setUnreadInboxCount, inboxLiveConnected, inboxLiveVersion } =
    useInboxWatcher({
      initialUnreadCount: initialOverview.unreadInboxCount,
      initialLastSeq: initialOverview.inboxLastSeq,
      onEventsReceived: handleInboxEvents,
    });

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

  const folderById = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);

  const selection: ActiveSelection = useMemo(() => {
    if (routeSelection.kind === "folder") {
      return folderById.has(routeSelection.folderId)
        ? routeSelection
        : { kind: "magic", view: "sites" };
    }
    return routeSelection;
  }, [routeSelection, folderById]);

  const filterSearch = useMemo(() => buildFilterSearch(filter), [filter]);

  function navigateToSelection(
    next: ActiveSelection,
    opts?: { replace?: boolean; nextFilter?: string },
  ) {
    const search = buildFilterSearch(opts?.nextFilter ?? filter);
    const replace = opts?.replace ?? false;
    if (next.kind === "folder") {
      void navigate({
        to: "/folders/$folderId",
        params: { folderId: next.folderId },
        search,
        replace,
      });
      return;
    }
    void navigate({
      to: WORKSPACE_VIEW_PATHS[next.view],
      search,
      replace,
    });
  }

  function setSelection(next: ActiveSelection, opts?: { replace?: boolean }) {
    navigateToSelection(next, opts);
  }

  function handleFilterChange(nextFilter: string) {
    setFilter(nextFilter);
    navigateToSelection(selection, { replace: true, nextFilter });
  }

  const activeFolder =
    selection.kind === "folder" ? (folderById.get(selection.folderId) ?? null) : null;

  const counts = useMemo(
    () =>
      computeHomeCounts({
        databases,
        currentUserId,
        referenceNowMs,
        ownTemplatesByDbId,
        featuredTemplateCount: featuredTemplates.length,
        folderById,
        unreadInboxCount,
      }),
    [
      databases,
      currentUserId,
      referenceNowMs,
      ownTemplatesByDbId,
      featuredTemplates.length,
      folderById,
      unreadInboxCount,
    ],
  );

  const starredSidebarItems = useMemo(() => getStarredSidebarItems(databases), [databases]);

  const viewDatabases = useMemo(
    () =>
      selectViewDatabases({
        databases,
        selection,
        currentUserId,
        referenceNowMs,
        ownTemplatesByDbId,
        folderById,
        editedScope,
      }),
    [databases, selection, currentUserId, referenceNowMs, ownTemplatesByDbId, folderById, editedScope],
  );

  const filteredFeaturedTemplates = useMemo(
    () => filterFeaturedTemplates(selection, featuredTemplates, filter),
    [selection, featuredTemplates, filter],
  );

  const filteredDatabases = useMemo(
    () => filterDatabasesByQuery(viewDatabases, filter),
    [viewDatabases, filter],
  );

  const totalMatchesAcrossAll = useMemo(
    () => countMatchingDatabases(databases, filter),
    [databases, filter],
  );

  const magicItems = useMemo(
    () => buildMagicNavItems(counts, folders.length, selection),
    [counts, folders.length, selection],
  );

  const viewHeader = useMemo(
    () =>
      getViewHeader({
        selection,
        activeFolder,
        viewDatabaseCount: viewDatabases.length,
        totalDatabaseCount: databases.length,
        orgName: initialOverview.name,
        unreadInboxCount,
        editedScope,
        featuredTemplateCount: featuredTemplates.length,
      }),
    [
      selection,
      activeFolder,
      viewDatabases.length,
      databases.length,
      initialOverview.name,
      unreadInboxCount,
      editedScope,
      featuredTemplates.length,
    ],
  );

  const actions = useDatabaseActions({
    databases,
    setDatabases,
    folderById,
    sessionId,
    setReferenceNowMs,
  });

  const dialogs = useHomeDialogs({
    templates,
    selection,
    activeFolder,
    sessionId,
    setDatabases,
    setFolders,
    setNewDbIds,
    setReferenceNowMs,
    onSelect: setSelection,
  });

  const isSelectedMagic = (view: MagicView) => selection.kind === "magic" && selection.view === view;

  // `/templates` is rendered directly by the `_console.templates.tsx` child route (`StarterGallery`).
  if (isSelectedMagic("templates")) {
    return null;
  }

  return (
    <div className="flex min-h-screen flex-col">
      {dialogs.isBusy && (
        <div className="animate-flamingo-progress fixed inset-x-0 top-0 z-50 h-0.5" />
      )}

      <ConsoleHeader
        orgName={initialOverview.name}
        orgId={initialOverview.orgId}
        active={isSelectedMagic("inbox") ? "inbox" : "databases"}
        unreadInboxCount={unreadInboxCount}
        impersonating={impersonating}
        databases={databases}
        onCreateDatabase={() => dialogs.openCreateModal()}
      />

      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col px-4 pt-6 pb-16 sm:px-5 sm:pt-8">
        <HomeMobileNav
          selection={selection}
          magicItems={magicItems}
          folders={folders}
          counts={counts}
          unreadInboxCount={unreadInboxCount}
          filterSearch={filterSearch}
          onCreateFolder={dialogs.openCreateFolderModal}
        />

        <div className="grid flex-1 gap-8 md:grid-cols-[224px_minmax(0,1fr)]">
          <HomeSidebar
            orgId={initialOverview.orgId}
            selection={selection}
            magicItems={magicItems}
            starredSidebarItems={starredSidebarItems}
            folders={folders}
            counts={counts}
            unreadInboxCount={unreadInboxCount}
            filterSearch={filterSearch}
            dropTarget={actions.dropTarget}
            onClearDropTarget={() => actions.setDropTarget(null)}
            onTargetDragOver={actions.handleTargetDragOver}
            onTargetDrop={actions.handleTargetDrop}
            onRecordSiteOpen={actions.handleRecordSiteOpen}
            onCreateFolder={dialogs.openCreateFolderModal}
            onRenameFolder={dialogs.openRenameFolderModal}
            onDeleteFolder={dialogs.setDeletingFolder}
          />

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
                        onClick={() => dialogs.openRenameFolderModal(activeFolder)}
                        title="Rename folder"
                        aria-label={`Rename folder ${activeFolder.name}`}
                        className="size-7 px-0 text-muted-foreground hover:text-foreground"
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => dialogs.setDeletingFolder(activeFolder)}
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
              <Button onClick={() => dialogs.openCreateModal()}>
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
                onToggleMute={actions.handleToggleMute}
              />
            ) : (
              <DatabaseList
                orgId={initialOverview.orgId}
                currentUserId={currentUserId}
                isOrgAdmin={initialOverview.isOrgAdmin}
                isGuest={initialOverview.isGuest}
                sessionId={sessionId}
                referenceNowMs={referenceNowMs}
                selection={selection}
                activeFolder={activeFolder}
                viewHeader={viewHeader}
                counts={counts}
                databases={databases}
                viewDatabases={viewDatabases}
                filteredDatabases={filteredDatabases}
                filteredFeaturedTemplates={filteredFeaturedTemplates}
                totalMatchesAcrossAll={totalMatchesAcrossAll}
                folders={folders}
                folderById={folderById}
                ownTemplatesByDbId={ownTemplatesByDbId}
                editedScope={editedScope}
                filter={filter}
                filterSearch={filterSearch}
                newDbIds={newDbIds}
                movingDbIds={actions.movingDbIds}
                starringDbIds={actions.starringDbIds}
                draggedDbId={actions.draggedDbId}
                onEditedScopeChange={setEditedScope}
                onFilterChange={handleFilterChange}
                onSelect={setSelection}
                onCreateDatabase={dialogs.openCreateModal}
                onStarterInstalled={(created) => {
                  setReferenceNowMs(Date.now());
                  setDatabases((prev) => [toConsoleItem(created), ...prev]);
                  setNewDbIds((prev) => new Set(prev).add(created.id));
                }}
                onDragStart={actions.handleCardDragStart}
                onDragEnd={actions.handleCardDragEnd}
                onOpenSite={actions.handleRecordSiteOpen}
                onRename={dialogs.openRenameDbModal}
                onToggleStar={(target) => void actions.handleToggleStar(target)}
                onClone={dialogs.openCloneDbModal}
                onDelete={dialogs.openDeleteDbDialog}
                onMoveFolder={(target, folderId) => void actions.handleMoveDatabase(target, folderId)}
              />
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

      <CreateDatabaseDialog
        orgName={initialOverview.name}
        folders={folders}
        templates={templates}
        {...dialogs.createDialog}
      />

      <FolderDialog orgName={initialOverview.name} {...dialogs.folderDialog} />

      <RenameDatabaseDialog {...dialogs.renameDialog} />

      <CloneDatabaseDialog {...dialogs.cloneDialog} />

      <DeleteFolderDialog
        databaseCount={
          dialogs.deleteFolderDialog.deletingFolder
            ? (counts.byFolder.get(dialogs.deleteFolderDialog.deletingFolder.id) ?? 0)
            : 0
        }
        {...dialogs.deleteFolderDialog}
      />

      <DeleteDatabaseDialog {...dialogs.deleteDbDialog} />
    </div>
  );
}
